// Teams strictly separated: two team runs of one user (plus a personal run) never see each other's CLAUDE.md or tokens.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, realpathSync, rmSync, mkdirSync, writeFileSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const base = mkdtempSync(join(tmpdir(), 'teamrun-'));
Object.assign(process.env, { DATABASE_URL: 'postgres://x:x@127.0.0.1:1/x', REDIS_URL: 'redis://127.0.0.1:1', JWT_SECRET: 'x'.repeat(32), ENCRYPTION_KEY: '0'.repeat(64) });
process.env.WORKSPACE_ROOT = join(base, 'workspace');
process.env.CLAUDE_HOMES_ROOT = join(base, 'homes');
mkdirSync(process.env.WORKSPACE_ROOT, { recursive: true });
mkdirSync(process.env.CLAUDE_HOMES_ROOT, { recursive: true });
after(() => rmSync(base, { recursive: true, force: true }));

const user = '11111111-1111-4111-8111-111111111111';
const teamA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const teamB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const lessons = (tok: string, mem: string) => [{ name: 'Gedeelde kennis', type: 'lessons', config: { lessons: [], projectMemory: { core: [], topics: [], total: 0 }, teamProfiles: [mem], budgetTokens: 9000 }, credentials: { projectMemoryToken: tok } }];

test('two team runs of one user keep their own CLAUDE.md and .memory.token', async () => {
  const cc = await import('./claudeCode');
  const { config } = await import('../config');
  const personal = cc.getUserWorkspace(user);
  mkdirSync(personal, { recursive: true });
  writeFileSync(join(personal, '.memory.token'), 'PERSONAL-TOKEN');
  writeFileSync(join(personal, 'CLAUDE.md'), 'PERSONAL-MD');

  const wsA = cc.ensureTeamRunWorkspace(user, teamA);
  const wsB = cc.ensureTeamRunWorkspace(user, teamB);
  assert.notEqual(wsA, wsB);
  for (const w of [wsA, wsB]) assert.ok(!w.startsWith(personal + '/') && w.startsWith(join(config.workspaceRoot, '_teamruns')), w);

  // interleaved, like two runs at the same moment
  cc.setupConnectors(user, lessons('TOKEN-A', 'PROFIEL-TEAM-A') as never, 'nl', wsA);
  cc.setupConnectors(user, lessons('TOKEN-B', 'PROFIEL-TEAM-B') as never, 'nl', wsB);
  const cwdA = cc.ensureProjectDir(user, { id: teamA, name: 'Team A', instructions: 'INSTR-A', shared: null }, wsA);
  const cwdB = cc.ensureProjectDir(user, { id: teamB, name: 'Team B', instructions: 'INSTR-B', shared: null }, wsB);

  const rd = (p: string) => readFileSync(p, 'utf8');
  assert.equal(rd(join(wsA, '.memory.token')), 'TOKEN-A');
  assert.equal(rd(join(wsB, '.memory.token')), 'TOKEN-B');
  assert.match(rd(join(wsA, 'CLAUDE.md')), /PROFIEL-TEAM-A/); assert.doesNotMatch(rd(join(wsA, 'CLAUDE.md')), /PROFIEL-TEAM-B|TOKEN-B|PERSONAL/);
  assert.match(rd(join(wsB, 'CLAUDE.md')), /PROFIEL-TEAM-B/); assert.doesNotMatch(rd(join(wsB, 'CLAUDE.md')), /PROFIEL-TEAM-A|TOKEN-A|PERSONAL/);
  assert.doesNotMatch(rd(join(wsA, 'CLAUDE.md')), /cat ~\/\.memory\.token/); // no fallback to a token in the home
  // from the cwd of each run the token file resolves inside its own team workspace
  assert.equal(rd(join(cwdA, '.memory.token')), 'TOKEN-A');
  assert.equal(rd(join(cwdB, '.memory.token')), 'TOKEN-B');
  assert.ok(realpathSync(join(cwdA, '.memory.token')).startsWith(realpathSync(wsA)));
  assert.match(rd(join(cwdA, 'CLAUDE.md')), /INSTR-A/); assert.doesNotMatch(rd(join(cwdA, 'CLAUDE.md')), /INSTR-B/);
  // no link to personal files, attachments or history
  assert.ok(!existsSync(join(cwdA, 'attachments')) && !existsSync(join(cwdA, 'geschiedenis')));
  for (const n of readdirSync(cwdA)) { const f = join(cwdA, n); if (existsSync(f) && !isDir(f)) assert.doesNotMatch(rd(f), /PERSONAL/, n); }
  // the personal workspace is untouched
  assert.equal(rd(join(personal, '.memory.token')), 'PERSONAL-TOKEN');
  assert.equal(rd(join(personal, 'CLAUDE.md')), 'PERSONAL-MD');
});

function isDir(p: string): boolean { try { readdirSync(p); return true; } catch { return false; } }
