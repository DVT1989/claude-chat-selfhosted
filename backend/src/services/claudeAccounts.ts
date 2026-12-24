import { EventEmitter } from 'events';
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { getUserHomeDir, getValidAccessToken } from './claudeCode';
import { chownRun } from './runUsers';
import { createUsageReader, type UsageRecord } from './usageCache';
import { query } from '../db';

/**
 * Chat account choice of a user (users.preferences.account_switch): one list in a chosen order.
 * Position 1 goes first; with auto on the next one takes over at SWITCH_AT, with auto off only position 1 is used.
 * order holds slot numbers; linked slots missing from it come last (by slot), unknown slots are ignored.
 */
export interface AccountSwitch { auto: boolean; order: number[]; /** slots that stay linked but do not take part in switching */ excluded: number[] }
export const DEFAULT_SWITCH: AccountSwitch = { auto: true, order: [], excluded: [] };

const isSlot = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 20;

/** Pure (tested): the stored order; the older slots/fixed preference becomes an order (fixed first when auto is off). */
export function parseSwitch(v: unknown): AccountSwitch {
  if (!v || typeof v !== 'object') return DEFAULT_SWITCH;
  const o = v as { auto?: unknown; order?: unknown; slots?: unknown; fixed?: unknown; excluded?: unknown };
  const auto = o.auto !== false;
  let order: number[];
  if (Array.isArray(o.order)) order = o.order.filter(isSlot);
  else {
    order = [];
    if (!auto && isSlot(o.fixed)) order.push(o.fixed);
    if (Array.isArray(o.slots)) order.push(...o.slots.filter(isSlot));
  }
  const excluded = Array.isArray(o.excluded) ? [...new Set(o.excluded.filter(isSlot))] : [];
  return { auto, order: [...new Set(order)], excluded };
}

export async function getAccountSwitch(userId: string): Promise<AccountSwitch> {
  try {
    const r = await query<{ v: unknown }>("SELECT preferences->'account_switch' AS v FROM users WHERE id = $1", [userId]);
    return parseSwitch(r.rows[0]?.v);
  } catch { return DEFAULT_SWITCH; }
}

export async function saveAccountSwitch(userId: string, v: AccountSwitch): Promise<void> {
  await query("UPDATE users SET preferences = COALESCE(preferences, '{}'::jsonb) || jsonb_build_object('account_switch', $1::jsonb) WHERE id = $2", [JSON.stringify(v), userId]);
}

/**
 * Pure: the accounts a chat may use. Excluded ones are skipped (the first taking part begins);
 * with auto off only that first one. Never empty: when everything is excluded, all count.
 */
export function activePool<T extends { slot: number }>(accounts: T[], sw: AccountSwitch): T[] {
  if (accounts.length < 2) return accounts;
  const taking = accounts.filter((a) => !sw.excluded.includes(a.slot));
  const pool = taking.length ? taking : accounts;
  return sw.auto ? pool : pool.slice(0, 1);
}

/**
 * Pure (tested): the slots an agent limited to certain accounts may use. An excluded (switched off) account
 * is off for agents too; when none of its linked slots is left, the user's own pool counts (null = no limit).
 */
export function agentSlots<T extends { slot: number }>(allowed: number[] | null, accounts: T[], sw: AccountSwitch): number[] | null {
  if (!allowed?.length) return null;
  const linked = accounts.filter((a) => allowed.includes(a.slot));
  if (!linked.length) return null;
  const left = linked.filter((a) => !sw.excluded.includes(a.slot));
  if (left.length) return left.map((a) => a.slot);
  const pool = activePool(accounts, sw);
  return pool.length < accounts.length ? pool.map((a) => a.slot) : null;
}

/** Pure (tested): accounts in the chosen order; slots not in the order follow, by slot. */
export function sortByOrder<T extends { slot: number }>(list: T[], order: number[]): T[] {
  const rank = (s: number) => { const i = order.indexOf(s); return i < 0 ? order.length + s : i; };
  return [...list].sort((a, b) => rank(a.slot) - rank(b.slot));
}

/**
 * Several Claude subscriptions per user, in one list. Slot 0 is the login in the user's home
 * (~/.claude.json); extra accounts keep only their own login in ~/.accounts/<slot>/.claude.json.
 * Every run uses the user's home (so all conversations and --resume are shared) and only the
 * access token of the chosen account (CLAUDE_CODE_OAUTH_TOKEN). Before each run the account with
 * room is picked: position 1 of the user's order while it is under SWITCH_AT percent, otherwise the next one.
 */

export const SWITCH_AT = 95;
const USAGE_TTL_MS = 60_000;

export interface UsageWindow { pct: number; resetAt: string | null }
export interface AnthropicUsage {
  session: UsageWindow | null;
  weekly: UsageWindow | null;
  /** the latest fetch failed (or is old): this is the last good reading, taken at fetchedAt */
  stale?: boolean;
  fetchedAt?: string;
}
export interface ClaudeAccount { slot: number; dir: string; email: string | null; plan: string | null }

/** Emits ('switch', conversationId, message) when a run uses another account than the run before it. */
export const accountEvents = new EventEmitter();

/** Map the OAuth usage response (five_hour / seven_day windows) to session + weekly percentages. */
export function parseOauthUsage(data: unknown): AnthropicUsage | null {
  const d = data as Record<string, { utilization?: unknown; resets_at?: unknown } | null> | null;
  if (!d || typeof d !== 'object') return null;
  const win = (w: { utilization?: unknown; resets_at?: unknown } | null | undefined): UsageWindow | null =>
    w && typeof w.utilization === 'number'
      ? { pct: Math.max(0, Math.min(100, w.utilization)), resetAt: typeof w.resets_at === 'string' ? w.resets_at : null }
      : null;
  const session = win(d.five_hour);
  const weekly = win(d.seven_day);
  return session || weekly ? { session, weekly } : null;
}

export function accountsRoot(userId: string): string {
  return join(getUserHomeDir(userId), '.accounts');
}

export function accountDir(userId: string, slot: number): string {
  return slot === 0 ? getUserHomeDir(userId) : join(accountsRoot(userId), String(slot));
}

function readLogin(dir: string): { token: string | null; email: string | null; plan: string | null } {
  try {
    const c = JSON.parse(readFileSync(join(dir, '.claude.json'), 'utf8')) as {
      oauthAccount?: { accessToken?: string; emailAddress?: string | null; subscriptionType?: string | null };
    };
    return { token: c.oauthAccount?.accessToken ?? null, email: c.oauthAccount?.emailAddress ?? null, plan: c.oauthAccount?.subscriptionType ?? null };
  } catch {
    return { token: null, email: null, plan: null };
  }
}

/** Accounts with a login, by slot, or in the user's chosen order when `order` is given (see sortByOrder). */
export function listAccounts(userId: string, order: number[] = []): ClaudeAccount[] {
  const slots = [0];
  const root = accountsRoot(userId);
  if (existsSync(root)) {
    for (const name of readdirSync(root)) if (/^[1-9]\d*$/.test(name)) slots.push(Number(name));
  }
  const list = slots.sort((a, b) => a - b)
    .map((slot) => ({ slot, dir: accountDir(userId, slot), ...readLogin(accountDir(userId, slot)) }))
    .filter((a) => a.token)
    .map(({ slot, dir, email, plan }) => ({ slot, dir, email, plan }));
  return order.length ? sortByOrder(list, order) : list;
}

/** Accounts in the user's chosen order, with that choice. */
export async function orderedAccounts(userId: string): Promise<{ accounts: ClaudeAccount[]; sw: AccountSwitch }> {
  const sw = await getAccountSwitch(userId);
  return { accounts: listAccounts(userId, sw.order), sw };
}

/** First free slot for a new account; slot 0 (the home login) is reused when it is empty. */
export function nextSlot(userId: string): number {
  const used = new Set(listAccounts(userId).map((a) => a.slot));
  let s = 0;
  while (used.has(s)) s++;
  return s;
}

/** Create the folder for an extra account's login (inside the user's own home). */
export function ensureAccountDir(userId: string, slot: number): string {
  const dir = accountDir(userId, slot);
  if (slot > 0 && !existsSync(dir)) {
    const root = accountsRoot(userId);
    if (!existsSync(root)) { mkdirSync(root, { mode: 0o700 }); chownRun(root); }
    mkdirSync(dir, { mode: 0o700 });
    chownRun(dir);
  }
  return dir;
}

/**
 * Remove one account's login. Slot 0 is the login in the user's home: only its .claude.json goes
 * (the home itself holds all conversations and stays). Other slots lose their own folder.
 */
export function removeAccount(userId: string, slot: number): boolean {
  if (!Number.isInteger(slot) || slot < 0) return false;
  if (!listAccounts(userId).some((a) => a.slot === slot)) return false;
  const dir = accountDir(userId, slot);
  if (slot === 0) rmSync(join(dir, '.claude.json'), { force: true });
  else rmSync(dir, { recursive: true, force: true });
  void usageReader.drop(dir);
  limitedUntil.delete(dir);
  limitedAt.delete(dir);
  return true;
}

/** Position in the list (1-based) is the account's name for the user. */
export function accountLabel(a: { email: string | null }, position: number): string {
  return a.email ? `account ${position} (${a.email})` : `account ${position}`;
}

const limitedUntil = new Map<string, number>();
/** when each lock was set, so a fresh usage reading can lift it (see lockHolds) */
const limitedAt = new Map<string, number>();
const lastSlot = new Map<string, number>();

/** Last good reading per account dir in redis (survives a restart). Loaded lazily: tests run without redis. */
const USAGE_KEY = (dir: string) => `usage:last:${dir}`;
const usageReader = createUsageReader({
  ttlMs: USAGE_TTL_MS,
  async fetchUsage(dir) {
    // no forRun: getValidAccessToken leaves the token alone while runs use this account
    const token = await getValidAccessToken(dir);
    if (!token) return { ok: false };
    const res = await fetch('https://api.anthropic.com/api/oauth/usage', {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, value: parseOauthUsage(await res.json()) };
  },
  store: {
    async get(dir) {
      const { redis } = await import('../redis');
      const raw = await redis.get(USAGE_KEY(dir));
      return raw ? (JSON.parse(raw) as UsageRecord) : null;
    },
    async set(dir, rec) {
      const { redis } = await import('../redis');
      await redis.set(USAGE_KEY(dir), JSON.stringify(rec), 'EX', 14 * 24 * 3600);
    },
    async del(dir) {
      const { redis } = await import('../redis');
      await redis.del(USAGE_KEY(dir));
    },
  },
});

/**
 * Subscription usage of one account (same source as Claude Code's own /usage), cached a minute.
 * A failed fetch returns the last good reading (stale: true, fetchedAt). swr: for display, answer
 * at once with the last known reading and refresh in the background. fresh: fetch again now (after an answer).
 */
export function accountUsage(dir: string, opts: { swr?: boolean; fresh?: boolean } = {}): Promise<AnthropicUsage | null> {
  return usageReader.read(dir, opts);
}

/** A run on this account hit its limit: skip it until the reset (or 30 minutes when unknown). */
export function markLimited(dir: string, resetAt: string | null): void {
  const t = resetAt ? Date.parse(resetAt) : NaN;
  limitedUntil.set(dir, Number.isFinite(t) && t > Date.now() ? t : Date.now() + 30 * 60_000);
  limitedAt.set(dir, Date.now());
  usageReader.invalidate(dir);
}

/** A run on this account succeeded: any limit lock on it is wrong, so it is lifted. */
export function clearLimited(dir: string): void {
  if (!limitedUntil.has(dir) && !limitedAt.has(dir)) return;
  limitedUntil.delete(dir);
  limitedAt.delete(dir);
  usageReader.invalidate(dir);
}

/** Something changed in the accounts of this user (added, linked, switched, extra usage): forget all limit locks, so the next run just tries. */
export function clearLimitsForUser(userId: string): void {
  for (const a of listAccounts(userId)) clearLimited(a.dir);
}

/** Slots of the accounts in use that can take a message now (not locked, under SWITCH_AT). */
export async function roomSlots(userId: string): Promise<number[]> {
  const list = (await accountsOverview(userId)).filter((a) => a.inUse);
  return list.filter((a) => !a.limited && load(a.usage) < SWITCH_AT).map((a) => a.slot);
}

/** How long a lock holds regardless of what the usage API says (it can lag right after the hit). */
export const LOCK_MIN_MS = 2 * 60_000;

/**
 * Pure (tested): does a limit lock still hold? It ends at its reset time, but also earlier when a
 * usage reading taken after the lock shows room again: the subscription was reset or topped up
 * (the CLI's reset time is then stale).
 */
export function lockHolds(lock: { until: number; at: number } | null, usage: AnthropicUsage | null, now = Date.now()): boolean {
  if (!lock || lock.until <= now) return false;
  if (now - lock.at < LOCK_MIN_MS || !usage) return true;
  return load(usage) >= SWITCH_AT;
}

/** The lock of one account after looking at its fresh usage; a lifted lock is forgotten. */
function lockFor(dir: string, usage: AnthropicUsage | null): number {
  const until = limitedUntil.get(dir) ?? 0;
  if (!until) return 0;
  const at = limitedAt.get(dir) ?? 0;
  if (lockHolds({ until, at }, readingAfter(usage, at))) return until;
  limitedUntil.delete(dir);
  limitedAt.delete(dir);
  return 0;
}

/** Pure (tested): only a reading taken after `at` may lift a lock; a stale one from before it may not. */
export function readingAfter(usage: AnthropicUsage | null, at: number): AnthropicUsage | null {
  if (!usage) return null;
  const t = usage.fetchedAt ? Date.parse(usage.fetchedAt) : NaN;
  return Number.isFinite(t) && t > at ? usage : null;
}

export function load(u: AnthropicUsage | null): number {
  return Math.max(u?.session?.pct ?? 0, u?.weekly?.pct ?? 0);
}

/**
 * Pure choice (tested): the first account that is not limited and under SWITCH_AT; when none
 * is, the least-used one that is not limited; when all are limited, the one that frees up first.
 */
export function chooseAccount<T extends { slot: number }>(accounts: Array<T & { load: number; limitedUntil: number }>, now = Date.now()): T & { load: number; limitedUntil: number } {
  const free = accounts.filter((a) => a.limitedUntil <= now);
  const roomy = free.find((a) => a.load < SWITCH_AT);
  if (roomy) return roomy;
  if (free.length) return free.reduce((best, a) => (a.load < best.load ? a : best));
  return accounts.reduce((best, a) => (a.limitedUntil < best.limitedUntil ? a : best));
}

export interface PickedAccount {
  slot: number;
  dir: string;
  token: string | null;
  /** set when this run uses another account than the previous run of this user */
  switched: { message: string } | null;
}

/** Account and token for the next run of this user. */
export async function pickAccount(userId: string, allowed: number[] | null = null): Promise<PickedAccount> {
  const home = getUserHomeDir(userId);
  const { accounts: all, sw } = await orderedAccounts(userId);
  // an agent limit without the switched-off (excluded) accounts; nothing left = the user's own choice below
  allowed = agentSlots(allowed, all, sw);
  // no agent limit: the user's own choice (automatic switching over the list, or only position 1)
  if (!allowed?.length) {
    const pool = activePool(all, sw);
    if (pool.length < all.length) allowed = pool.map((a) => a.slot);
  }
  // an agent limited to certain accounts (agents.account_slots); none of them linked any more = all
  const only = allowed?.length ? all.filter((a) => allowed.includes(a.slot)) : [];
  const candidates = only.length ? only : all;
  // an account whose login expired cannot take a run: skip it while another one works
  const working = candidates.filter((a) => !needsReauth(a.dir));
  const accounts = working.length ? working : candidates;
  if (accounts.length === 1) {
    // the one linked account, whatever its slot (slot 0 may have been unlinked)
    return { slot: accounts[0].slot, dir: accounts[0].dir, token: await getValidAccessToken(accounts[0].dir, { forRun: true }), switched: null };
  }
  if (accounts.length === 0) {
    return { slot: 0, dir: home, token: await getValidAccessToken(home, { forRun: true }), switched: null };
  }
  const rated = await Promise.all(accounts.map(async (a) => {
    const usage = await accountUsage(a.dir);
    return { ...a, load: load(usage), limitedUntil: lockFor(a.dir, usage) };
  }));
  const chosen = chooseAccount(rated);
  const key = only.length ? `${userId}:${only.map((a) => a.slot).join(',')}` : userId;
  const prev = lastSlot.get(key) ?? accounts[0].slot;
  lastSlot.set(key, chosen.slot);
  let switched: PickedAccount['switched'] = null;
  if (chosen.slot !== prev) {
    const pos = (slot: number) => all.findIndex((a) => a.slot === slot) + 1;
    const from = rated.find((a) => a.slot === prev);
    const why = from ? (from.limitedUntil > Date.now() ? 'zit aan zijn limiet' : `zit op ${Math.round(from.load)}%`) : 'is niet meer gekoppeld';
    switched = {
      message: chosen.slot === accounts[0].slot
        ? `Terug op ${accountLabel(chosen, pos(chosen.slot))}: daar is weer ruimte.`
        : `Even gewisseld naar ${accountLabel(chosen, pos(chosen.slot))}: ${from ? accountLabel(from, pos(from.slot)) : 'het vorige account'} ${why}. Het gesprek loopt gewoon door.`,
    };
  }
  return { slot: chosen.slot, dir: chosen.dir, token: await getValidAccessToken(chosen.dir, { forRun: true }), switched };
}

/**
 * Pure (tested by hand): when an account can take a message again, in ms; `now` when it has room.
 * A limit lock holds until its time; a window at SWITCH_AT or more until that window resets.
 */
export function usableAt(usage: AnthropicUsage | null, limitedUntil: number, now = Date.now()): number {
  let at = limitedUntil > now ? limitedUntil : now;
  for (const w of [usage?.session, usage?.weekly]) {
    if (!w || w.pct < SWITCH_AT) continue;
    const r = w.resetAt ? Date.parse(w.resetAt) : NaN;
    if (Number.isFinite(r) && r > at) at = r;
  }
  return at;
}

/**
 * The refresh token of an account was refused (invalid_grant: expired or revoked): only a new login helps.
 * Kept as a marker file in the account dir so it survives a restart; cleared by a successful refresh or login.
 */
const REAUTH_MARK = '.needs-reauth';
export function needsReauth(dir: string): boolean { return existsSync(join(dir, REAUTH_MARK)); }
export function markNeedsReauth(dir: string): void {
  try { if (!needsReauth(dir)) { const f = join(dir, REAUTH_MARK); writeFileSync(f, new Date().toISOString(), { mode: 0o600 }); chownRun(f); } } catch { /* optional */ }
}
export function clearNeedsReauth(dir: string): void {
  try { rmSync(join(dir, REAUTH_MARK), { force: true }); } catch { /* optional */ }
}

/** Accounts are linked but none of them has a usable login: only the user can fix that (link again). */
export function allLoginsExpired(accounts: Array<{ dir: string }>): boolean { return accounts.length > 0 && accounts.every((a) => needsReauth(a.dir)); }
export function loginExpired(userId: string): boolean { return allLoginsExpired(listAccounts(userId)); }

export interface AccountOverview { /** refresh token refused: the account has to be linked again */ needsReauth: boolean; slot: number; email: string | null; plan: string | null; usage: AnthropicUsage | null; limited: boolean; active: boolean; usableAt: string | null; /** part of the user's chat choice */ inUse: boolean }

/** All accounts with their usage and which one the next message would use (read-only). */
export async function accountsOverview(userId: string, opts: { swr?: boolean; fresh?: boolean } = {}): Promise<AccountOverview[]> {
  const { accounts, sw } = await orderedAccounts(userId);
  if (!accounts.length) return [];
  const rated = await Promise.all(accounts.map(async (a) => {
    const usage = await accountUsage(a.dir, opts);
    return { ...a, usage, load: load(usage), limitedUntil: lockFor(a.dir, usage) };
  }));
  // excluded accounts do not take part; auto off: only the first one that does (the others are reserve)
  const pool = activePool(rated, sw);
  const active = chooseAccount(pool).slot;
  const now = Date.now();
  return rated.map((a) => {
    const at = usableAt(a.usage, a.limitedUntil, now);
    return { slot: a.slot, needsReauth: needsReauth(a.dir), email: a.email, plan: a.plan, usage: a.usage, limited: a.limitedUntil > now, active: a.slot === active, usableAt: at > now ? new Date(at).toISOString() : null, inUse: pool.includes(a) };
  });
}

/** The first moment any linked account can take a message again (ms), or null when one has room now. */
export async function earliestRoom(userId: string): Promise<number | null> {
  const list = (await accountsOverview(userId)).filter((a) => a.inUse);
  if (!list.length || list.some((a) => !a.usableAt)) return null;
  return Math.min(...list.map((a) => Date.parse(a.usableAt!)));
}

/** After a limit hit: is there another linked subscription the answer can continue on? */
/** Clear room on some account (after a manual reset or a new window): a scheduled resume may start early. */
export async function hasRoomNow(userId: string): Promise<boolean> {
  const list = (await accountsOverview(userId)).filter((a) => a.inUse);
  // same line as the account choice (chooseAccount): an account under SWITCH_AT takes messages
  return list.some((a) => !a.limited && load(a.usage) < SWITCH_AT);
}

export async function hasRoomElsewhere(userId: string): Promise<boolean> {
  const list = (await accountsOverview(userId)).filter((a) => a.inUse);
  return list.length > 1 && list.some((a) => a.active && !a.limited);
}
