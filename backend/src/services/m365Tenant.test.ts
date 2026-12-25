// Gemaakt: 2026-12-18 door Claude (Opus 5.5) in opdracht van Sam de Vries; eigenaar: Example B.V.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTenant } from './m365Tenant';

test('empty or organizations means the default authority', () => {
  for (const v of [undefined, null, '', '  ', 'organizations', 'Organizations']) assert.equal(normalizeTenant(v), null);
});
test('accepts tenant ids and domains, normalised to lower case', () => {
  assert.equal(normalizeTenant('F53BF55C-D153-42D2-9E6B-BE84103D248C'), 'f53bf55c-d153-42d2-9e6b-be84103d248c');
  assert.equal(normalizeTenant(' Klant.nl '), 'klant.nl');
  assert.equal(normalizeTenant('contoso.onmicrosoft.com'), 'contoso.onmicrosoft.com');
  assert.equal(normalizeTenant('mijn-bedrijf.co.uk'), 'mijn-bedrijf.co.uk');
});
test('rejects other authorities, injection and malformed values', () => {
  for (const v of ['common', 'consumers', '../common', 'klant.nl/oauth2', 'klant.nl?x=1', 'klant.nl#a', 'kl ant.nl', 'klant.nl%2f..',
    '-klant.nl', 'klant-.nl', 'klant..nl', 'klant', '.nl', 'klant.n1', 'f53bf55c-d153-42d2-9e6b-be84103d248', 'f53bf55c-d153-42d2-9e6b-be84103d248cx',
    'a@klant.nl', 'klant\n.nl', 'x'.repeat(250) + '.nl', 42, {}]) {
    assert.throws(() => normalizeTenant(v), /Ongeldige tenant/, String(v));
  }
});
