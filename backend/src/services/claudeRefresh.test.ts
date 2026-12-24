import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getValidAccessToken } from './claudeCode';
import { clearNeedsReauth } from './claudeAccounts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('refresh: a refused refresh token is not sent again, a new login or other credentials still work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'refresh-'));
  const creds = (refresh: string) => writeFileSync(join(dir, '.claude.json'),
    JSON.stringify({ oauthAccount: { accessToken: 'old', refreshToken: refresh, expiresAt: Date.now() - 1000 } }));
  const realFetch = globalThis.fetch;
  let calls = 0, answer: 'refuse' | 'ok' = 'refuse';
  globalThis.fetch = (async () => {
    calls++;
    return answer === 'refuse'
      ? new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
      : new Response(JSON.stringify({ access_token: 'new', refresh_token: 'r3', expires_in: 3600 }), { status: 200 });
  }) as typeof fetch;
  try {
    creds('r1');
    await getValidAccessToken(dir);
    assert.equal(calls, 1);
    assert.equal(existsSync(join(dir, '.needs-reauth')), true);
    await sleep(2100); // the finished refresh job is kept for 2 s
    await getValidAccessToken(dir);
    assert.equal(calls, 1, 'same refused token: no new request');
    creds('r2'); // credentials replaced by other means: try again
    await sleep(2100);
    await getValidAccessToken(dir);
    assert.equal(calls, 2, 'other refresh token: new attempt');
    clearNeedsReauth(dir); // linking again clears the mark: try again even with the same token
    await sleep(2100);
    answer = 'ok';
    assert.equal(await getValidAccessToken(dir), 'new');
    assert.equal(calls, 3);
    assert.equal(existsSync(join(dir, '.needs-reauth')), false);
  } finally { globalThis.fetch = realFetch; rmSync(dir, { recursive: true, force: true }); }
});
