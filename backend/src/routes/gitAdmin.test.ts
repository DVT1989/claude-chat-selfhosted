import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

// gitAdmin pulls in config/db/redis: dummy settings and a temp project dir; nothing is connected to
const root = mkdtempSync(join(tmpdir(), 'gitadmin-'));
Object.assign(process.env, { PROJECT_DIR: root, DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x', REDIS_URL: 'redis://127.0.0.1:1', JWT_SECRET: 'x'.repeat(32), ENCRYPTION_KEY: '0'.repeat(64) });
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { suspicion } = require('./gitAdmin') as typeof import('./gitAdmin');

const A = 'backend/src/services/agentAuditRedact.test.ts';
const B = 'database/migrations/025_agent_audit.sql';
// split up so this source file itself does not match the private-key pattern the guard scans for
const KEY = '-----BEGIN ' + 'PRIVATE KEY-----\nMIIfake\n-----END ' + 'PRIVATE KEY-----\n';
const put = (p: string, text: string) => { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), text); };

test('exactly the two allowed paths pass, also with fake secrets in them', async () => {
  put(A, `const fake = \`${KEY}\`;\n`);
  put(B, 'CREATE TABLE agent_audit (id bigint);\n');
  assert.equal(await suspicion(A, false, []), null);
  assert.equal(await suspicion(B, false, []), null);
});
test('another .sql or test file is still refused (name and private key)', async () => {
  put('database/migrations/026_other.sql', 'SELECT 1;\n');
  put('backend/src/services/other.test.ts', KEY);
  put('backend/src/services/agentAuditRedact2.test.ts', KEY);
  assert.ok(await suspicion('database/migrations/026_other.sql', false, []));
  assert.match(String(await suspicion('backend/src/services/other.test.ts', false, [])), /token of privésleutel/);
  assert.match(String(await suspicion('backend/src/services/agentAuditRedact2.test.ts', false, [])), /token of privésleutel/);
  assert.ok(await suspicion('x/' + B, false, []), 'only the exact path, not a look-alike');
});
test('an allowed path with a real .env secret is still refused', async () => {
  const secret = 'real-secret-value-0123456789abcdef';
  put(A, `// ${secret}\n`);
  put(B, `-- ${secret}\n`);
  assert.match(String(await suspicion(A, false, [secret])), /geheim uit \.env/);
  assert.match(String(await suspicion(B, false, [secret])), /geheim uit \.env/);
});
test('an allowed path over the size limit is still refused', async () => {
  put(A, 'x'.repeat(5 * 1024 * 1024 + 10));
  assert.match(String(await suspicion(A, false, [])), /groter dan 5 MB/);
});
