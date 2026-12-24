// Test voor titelmomenten en vastzetten. Datum: 2026-12-19 | Gemaakt door: Builder (Sonnet 5.5) | Eigenaar: Example B.V.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { titleMomentDue, isTitleLocked, parseRetitleAnswer, buildRetitlePrompt } from './convTitle';

test('momenten na 3, 8 en 20 uitwisselingen, eenmalig', () => {
  for (const n of [1, 2, 4, 7, 9, 19, 21]) assert.equal(titleMomentDue(n, undefined), false, `n=${n}`);
  for (const n of [3, 8, 20]) assert.equal(titleMomentDue(n, undefined), true, `n=${n}`);
  assert.equal(titleMomentDue(3, 3), false);
  assert.equal(titleMomentDue(8, 3), true);
});
test('vastgezette titel', () => {
  assert.equal(isTitleLocked({ title_locked: true }), true);
  assert.equal(isTitleLocked({ title_locked: 'true' }), false);
  assert.equal(isTitleLocked({}), false);
  assert.equal(isTitleLocked(null), false);
});
test('antwoord van het model', () => {
  assert.equal(parseRetitleAnswer('BEHOUDEN', 'Oude titel'), null);
  assert.equal(parseRetitleAnswer('"oude titel"', 'Oude titel'), null);
  assert.equal(parseRetitleAnswer('', 'x'), null);
  assert.equal(parseRetitleAnswer('"Nieuwe titel"', 'Oude titel'), 'Nieuwe titel');
});
test('prompt blijft kort', () => {
  const p = buildRetitlePrompt('T', 'a'.repeat(5000), Array.from({ length: 3 }, () => ({ role: 'user', content: 'b'.repeat(5000) })));
  assert.ok(p.length < 1800);
});
