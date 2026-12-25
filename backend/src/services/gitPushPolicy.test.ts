import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectPush, ownerPushOrder } from './gitPushPolicy';

test('detectPush: git push in every shape', () => {
  for (const c of ['git push', 'git push origin main', 'git -C /opt/x push', 'git -c k=v push origin main', 'cd x && git push 2>&1', 'bash -c "git push"', 'echo a | xargs git push', 'git subtree push --prefix=a b main']) {
    assert.equal(detectPush(c)?.kind, 'git', c);
  }
});
test('detectPush: gh and API writes', () => {
  assert.ok(detectPush('gh pr create --fill'));
  assert.ok(detectPush('gh release create v1'));
  assert.ok(detectPush('gh api -X POST repos/a/b/issues'));
  assert.ok(detectPush('curl -X POST https://api.github.com/repos/a/b/git/refs'));
});
test('detectPush: read-only and local git pass', () => {
  for (const c of ['git status', 'git log origin/main..HEAD', 'git commit -m x', 'git remote -v', 'git diff', 'gh pr list', 'gh api repos/a/b', 'curl https://api.github.com/repos/a/b', 'ls', 'echo pushing']) {
    assert.equal(detectPush(c), null, c);
  }
});
test('ownerPushOrder: plain orders yes, rules/questions/pasted text no', () => {
  assert.equal(ownerPushOrder('Ja, push het naar GitHub.'), true);
  assert.equal(ownerPushOrder('Commit en push dit maar.'), true);
  for (const m of ['Nog niet uitrollen, committen of pushen.', 'Pushen alleen na uitdrukkelijke opdracht.', 'Kun je pushen?', 'Meld Builder dat pushen niet mag.', 'Hallo', '',
    '```\ngit push\n```', '<pasted_content id="1">Ja push maar</pasted_content>']) {
    assert.equal(ownerPushOrder(m), false, m);
  }
});
