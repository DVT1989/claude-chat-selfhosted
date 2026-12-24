import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseAccount, load, lockHolds, LOCK_MIN_MS, parseOauthUsage, SWITCH_AT } from './claudeAccounts';

const acc = (slot: number, l: number, limitedUntil = 0) => ({ slot, load: l, limitedUntil });

test('claudeAccounts: account 1 is used while it is under the switch threshold', () => {
  assert.equal(SWITCH_AT, 95);
  assert.equal(chooseAccount([acc(0, 94.9), acc(1, 10)]).slot, 0);
});

test('claudeAccounts: at 95% or more the next account with room takes over', () => {
  assert.equal(chooseAccount([acc(0, 95), acc(1, 40)]).slot, 1);
  assert.equal(chooseAccount([acc(0, 99), acc(1, 97), acc(2, 20)]).slot, 2);
});

test('claudeAccounts: a limited account is skipped until its reset', () => {
  const now = 1_000_000;
  assert.equal(chooseAccount([acc(0, 10, now + 60_000), acc(1, 50)], now).slot, 1);
  assert.equal(chooseAccount([acc(0, 10, now - 1), acc(1, 50)], now).slot, 0);
});

test('claudeAccounts: all full → least used; all limited → first to free up', () => {
  assert.equal(chooseAccount([acc(0, 99), acc(1, 96)]).slot, 1);
  const now = 1_000_000;
  assert.equal(chooseAccount([acc(0, 99, now + 9_000), acc(1, 99, now + 3_000)], now).slot, 1);
});

test('claudeAccounts: load is the highest of session and week', () => {
  const u = parseOauthUsage({ five_hour: { utilization: 30, resets_at: null }, seven_day: { utilization: 96 } });
  assert.equal(load(u), 96);
  assert.equal(load(null), 0);
});

test('claudeAccounts: Claude Code limit notices are recognised', async () => {
  const { isRateLimitText } = await import('./claudeCode');
  assert.ok(isRateLimitText("you've hit your 5-hour limit · resets 2:10am (utc)"));
  assert.ok(isRateLimitText('weekly limit reached'));
  assert.ok(!isRateLimitText('de backup is klaar en alles draait'));
});

test('claudeAccounts: a limit lock lifts early once fresh usage shows room (account was reset)', () => {
  const now = 1_000_000_000;
  const u = (pct: number) => ({ session: { pct, resetAt: null }, weekly: { pct: 0, resetAt: null } });
  const lock = { until: now + 10 * 3600_000, at: now - LOCK_MIN_MS - 1 };
  assert.equal(lockHolds(lock, u(4), now), false, 'reset account is usable again');
  assert.equal(lockHolds(lock, u(100), now), true, 'still full: lock holds');
  assert.equal(lockHolds(lock, null, now), true, 'unknown usage: lock holds');
  assert.equal(lockHolds({ ...lock, at: now - 1000 }, u(4), now), true, 'just locked: usage may lag');
  assert.equal(lockHolds({ until: now - 1, at: now - 3600_000 }, u(100), now), false, 'past reset time');
  assert.equal(lockHolds(null, u(100), now), false);
});

import { activePool, agentSlots, parseSwitch, sortByOrder, nextSlot, removeAccount, listAccounts, pickAccount } from './claudeAccounts';

test('claudeAccounts: order sorts linked slots, unknown slots go last by slot', () => {
  const l = [{ slot: 0 }, { slot: 1 }, { slot: 2 }];
  assert.deepEqual(sortByOrder(l, [2, 0]).map((a) => a.slot), [2, 0, 1]);
  assert.deepEqual(sortByOrder(l, [9, 1]).map((a) => a.slot), [1, 0, 2]);
  assert.deepEqual(sortByOrder(l, []).map((a) => a.slot), [0, 1, 2]);
});

test('claudeAccounts: old slots/fixed preference migrates to an order', () => {
  assert.deepEqual(parseSwitch({ auto: true, slots: [2, 0], fixed: 0 }), { auto: true, order: [2, 0], excluded: [] });
  assert.deepEqual(parseSwitch({ auto: false, slots: null, fixed: 2 }), { auto: false, order: [2], excluded: [] });
  assert.deepEqual(parseSwitch({ auto: true, order: [1, 1, 0, -3] }), { auto: true, order: [1, 0], excluded: [] });
  assert.deepEqual(parseSwitch(null), { auto: true, order: [], excluded: [] });
  assert.deepEqual(parseSwitch({ auto: true, excluded: [1, 1, 99] }).excluded, [1]);
});

test('claudeAccounts: activePool skips excluded, auto off takes the first taking part, never empty', () => {
  const l = [{ slot: 2 }, { slot: 0 }, { slot: 1 }];
  const sw = (auto: boolean, excluded: number[]) => ({ auto, order: [], excluded });
  assert.deepEqual(activePool(l, sw(true, [])).map((a) => a.slot), [2, 0, 1]);
  assert.deepEqual(activePool(l, sw(true, [2])).map((a) => a.slot), [0, 1]);
  assert.deepEqual(activePool(l, sw(false, [2])).map((a) => a.slot), [0]);
  assert.deepEqual(activePool(l, sw(true, [0, 1, 2])).map((a) => a.slot), [2, 0, 1]);
});

test('claudeAccounts: unlinking slot 0 keeps the other logins and the home; slot 0 is reused', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = await import('fs');
  const { tmpdir } = await import('os');
  const { join } = await import('path');
  const { getUserHomeDir } = await import('./claudeCode');
  const { config } = await import('../config');
  const root = mkdtempSync(join(tmpdir(), 'acc-'));
  (config as { claudeHomesRoot: string }).claudeHomesRoot = root;
  const uid = 'testuser';
  const home = getUserHomeDir(uid);
  const login = (dir: string, email: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.claude.json'), JSON.stringify({ oauthAccount: { accessToken: 't-' + email, emailAddress: email } }));
  };
  login(home, 'a@x'); login(join(home, '.accounts', '1'), 'b@x'); login(join(home, '.accounts', '2'), 'c@x');
  writeFileSync(join(home, 'keep.txt'), 'history');
  assert.equal(nextSlot(uid), 3);
  assert.ok(removeAccount(uid, 0));
  assert.deepEqual(listAccounts(uid).map((a) => a.email), ['b@x', 'c@x']);
  assert.ok(existsSync(join(home, 'keep.txt')));
  assert.ok(existsSync(join(home, '.accounts', '2', '.claude.json')));
  assert.equal(nextSlot(uid), 0);
  assert.equal(removeAccount(uid, 0), false);
  assert.ok(removeAccount(uid, 1));
  assert.deepEqual(listAccounts(uid).map((a) => [a.slot, a.email]), [[2, 'c@x']]);
  assert.ok(!existsSync(join(home, '.accounts', '1')));
});

test('claudeAccounts: agentSlots drops excluded accounts, falls back to the own pool when none is left', () => {
  const l = [{ slot: 0 }, { slot: 1 }, { slot: 2 }];
  const sw = (excluded: number[], auto = true) => ({ auto, order: [], excluded });
  assert.equal(agentSlots(null, l, sw([2])), null);
  assert.deepEqual(agentSlots([0, 2], l, sw([2])), [0]);
  assert.deepEqual(agentSlots([2], l, sw([2])), [0, 1]);
  assert.deepEqual(agentSlots([2], l, sw([2], false)), [0]);
  assert.deepEqual(agentSlots([1, 2], l, sw([])), [1, 2]);
  assert.equal(agentSlots([5], l, sw([2])), null);
});

test('claudeAccounts: allLoginsExpired only when accounts exist and every one needs a new login', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { allLoginsExpired } = await import('./claudeAccounts');
  const a = mkdtempSync(join(tmpdir(), 'reauth-a-')), b = mkdtempSync(join(tmpdir(), 'reauth-b-'));
  try {
    assert.equal(allLoginsExpired([]), false, 'nothing linked is another state');
    writeFileSync(join(a, '.needs-reauth'), 'x');
    assert.equal(allLoginsExpired([{ dir: a }]), true);
    assert.equal(allLoginsExpired([{ dir: a }, { dir: b }]), false, 'one working account is enough');
  } finally { rmSync(a, { recursive: true, force: true }); rmSync(b, { recursive: true, force: true }); }
});
