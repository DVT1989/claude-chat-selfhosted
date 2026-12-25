import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { decide, type GuardPolicy } from './m365Guard';

const policy: GuardPolicy = { tenants: [{ alias: 'M365_Contoso', access: { mail: 'write', uren: 'read' } }] };
const bash = (command: string, who?: string) => ({ tool_name: 'Bash', tool_input: { command }, ...(who ? { agent_type: who, agent_id: 'x1' } : {}) });

test('main thread keeps access', () => {
  assert.equal(decide(bash('cat .m365-M365_Contoso.token'), policy), null);
});
test('subagent without entry is blocked on token, glob and Graph URL', () => {
  for (const c of ['cat .m365-M365_Contoso.token', 'cat .m365-*', 'cat .m*', 'cat *.token', 'curl https://graph.microsoft.com/v1.0/me/calendarView']) {
    assert.ok(decide(bash(c, 'ander'), policy), c);
  }
  assert.ok(decide({ tool_name: 'Read', tool_input: { file_path: '/w/.m365-M365_Contoso.token' }, agent_type: 'ander' }, policy));
  assert.ok(decide({ tool_name: 'Glob', tool_input: { pattern: '.m365-*' }, agent_type: 'ander' }, policy));
  assert.ok(decide({ tool_name: 'Bash', tool_input: { command: 'ls' }, agent_id: 'only-id' }, { tenants: [{ alias: 'a', access: {} }] }) === null);
});
test('unrelated calls pass', () => {
  assert.equal(decide(bash('ls -la; npm test', 'ander'), policy), null);
  assert.equal(decide({ tool_name: 'Write', tool_input: { content: 'graph.microsoft.com' }, agent_type: 'ander' }, policy), null);
});
test('write agent passes, read agent only reads', () => {
  assert.equal(decide(bash('curl -H "Authorization: Bearer $(cat .m365-M365_Contoso.token)" https://graph.microsoft.com/v1.0/me/messages', 'mail'), policy), null);
  const post = 'curl -X POST -H "Authorization: Bearer $(cat .m365-M365_Contoso.token)" https://graph.microsoft.com/v1.0/me/sendMail';
  assert.equal(decide(bash(post, 'mail'), policy), null);
  assert.equal(decide(bash('curl -H "Authorization: Bearer $(cat .m365-M365_Contoso.token)" https://graph.microsoft.com/v1.0/me/messages', 'uren'), policy), null);
  assert.ok(decide(bash(post, 'uren'), policy));
});
test('hook process: deny json for subagent, silent for main', () => {
  const js = join(__dirname, 'm365Guard.js');
  const b64 = Buffer.from(JSON.stringify(policy)).toString('base64');
  const run = (i: object) => spawnSync('node', [js, b64], { input: JSON.stringify(i), encoding: 'utf8' });
  const deny = run(bash('cat .m365-M365_Contoso.token', 'ander'));
  assert.equal(deny.status, 0);
  assert.equal(JSON.parse(deny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run(bash('cat .m365-M365_Contoso.token')).stdout, '');
});
test('conversation login token and proxy: blocked for every subagent, also without tenants', () => {
  const none: GuardPolicy = { tenants: [] };
  const cmds = ['cat .m365login-abc.token', 'cat .m365login-*', 'curl http://127.0.0.1:4000/m365session/claude/graph/me', 'cat .m3*'];
  for (const c of cmds) {
    assert.ok(decide(bash(c, 'mail'), none), c);
    assert.ok(decide(bash(c, 'mail'), policy), c);
    assert.equal(decide(bash(c), none), null);
  }
  assert.ok(decide({ tool_name: 'Read', tool_input: { file_path: '/w/.m365login-abc.token' }, agent_id: 'x' }, none));
  assert.ok(decide({ tool_name: 'WebFetch', tool_input: { url: 'http://127.0.0.1:4000/m365session/claude/whoami' }, agent_type: 'a' }, none));
});

test('push guard: denied without owner order (main and subagent), allowed with it, ignored when off', () => {
  const g = (guard: boolean, allowed: boolean): GuardPolicy => ({ tenants: [], push: { guard, allowed } });
  for (const c of ['git push', 'git -C /opt/x push origin main', 'gh pr create --fill', 'bash -c "git push"']) {
    assert.match(String(decide(bash(c), g(true, false))), /push-bewaking/i, c);
    assert.match(String(decide(bash(c, 'builder'), g(true, false))), /push-bewaking/i, c);
    assert.equal(decide(bash(c), g(true, true)), null, c);
    assert.equal(decide(bash(c), g(false, false)), null, c);
  }
  assert.equal(decide(bash('git status; git commit -m x'), g(true, false)), null);
});
test('push guard: hook process denies, and a broken policy fails closed for a push only', () => {
  const js = join(__dirname, 'm365Guard.js');
  const b64 = Buffer.from(JSON.stringify({ tenants: [], push: { guard: true, allowed: false } })).toString('base64');
  const run = (arg: string, i: object) => spawnSync('node', [js, arg], { input: JSON.stringify(i), encoding: 'utf8' });
  assert.equal(JSON.parse(run(b64, bash('git push')).stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.equal(run(b64, bash('git status')).stdout, '');
  assert.equal(JSON.parse(run('%%%', bash('git push')).stdout).hookSpecificOutput.permissionDecision, 'deny');
});
