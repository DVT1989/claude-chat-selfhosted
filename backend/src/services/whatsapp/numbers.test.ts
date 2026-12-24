import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeIncoming, enableBlocker, inList, type NumberRow } from './numbers';

const base = {
  mode: 'own', own_enabled: true, contact_mode: 'only', contact_list: ['0031611111111', '31622222222'], groups_enabled: false, groups_allowed: [],
  daily_limit: 3, own_prompt: 'Wees vriendelijk', notify_channel: 'telegram:x', phone_jid: '31600000000@s.whatsapp.net',
} as unknown as NumberRow;
const msg = { jid: '31611111111@s.whatsapp.net', phone: '31611111111', isGroup: false, mentioned: false, sentToday: 0, approveNew: false };

test('inList compares digits only', () => {
  assert.equal(inList(['+31 6 11111111'], '31611111111@s.whatsapp.net'), true);
  assert.equal(inList(['06 11111111'], '31611111111@s.whatsapp.net'), true);
  assert.equal(inList(['31699999999'], '31611111111@s.whatsapp.net'), false);
});

test('off means nothing is answered', () => {
  assert.equal(judgeIncoming({ ...base, own_enabled: false }, msg).allow, false);
  assert.equal(judgeIncoming({ ...base, mode: 'self' } as NumberRow, msg).allow, false);
});

test('only-list and except-list', () => {
  assert.equal(judgeIncoming(base, msg).allow, true);
  assert.equal(judgeIncoming(base, { ...msg, jid: '31633333333@s.whatsapp.net', phone: '31633333333' }).allow, false);
  const ex = { ...base, contact_mode: 'except' } as NumberRow;
  assert.equal(judgeIncoming(ex, msg).allow, false);
  assert.equal(judgeIncoming(ex, { ...msg, jid: '31633333333@s.whatsapp.net', phone: '31633333333' }).allow, true);
});

test('groups are off by default, need allow-list and a mention', () => {
  const g = { ...msg, jid: '1203@g.us', phone: null, isGroup: true, mentioned: true };
  assert.equal(judgeIncoming(base, g).allow, false);
  const on = { ...base, groups_enabled: true, groups_allowed: ['1203@g.us'] } as NumberRow;
  assert.equal(judgeIncoming(on, g).allow, true);
  assert.equal(judgeIncoming(on, { ...g, mentioned: false }).allow, false);
  assert.equal(judgeIncoming(on, { ...g, jid: '9999@g.us' }).allow, false);
});

test('daily limit and approval of new contacts', () => {
  assert.equal(judgeIncoming(base, { ...msg, sentToday: 3 }).allow, false);
  assert.equal(judgeIncoming(base, { ...msg, sentToday: 2 }).allow, true);
  assert.equal(judgeIncoming(base, { ...msg, approveNew: true, chatterStatus: null }).allow, false);
  assert.equal(judgeIncoming(base, { ...msg, approveNew: true, chatterStatus: 'approved' }).allow, true);
  assert.equal(judgeIncoming(base, { ...msg, approveNew: true, chatterStatus: 'denied' }).allow, false);
});

test('own mode cannot be switched on without prompt, channel or link', () => {
  assert.equal(enableBlocker(base), null);
  assert.ok(enableBlocker({ ...base, own_prompt: '  ' }));
  assert.ok(enableBlocker({ ...base, notify_channel: null }));
  assert.ok(enableBlocker({ ...base, phone_jid: null }));
  assert.ok(enableBlocker({ ...base, mode: 'self' } as NumberRow));
});

test('own prompt: first person, no signature, relay exception', async () => {
  const { ownPrompt } = await import('./own');
  const p = ownPrompt({ ...base, name: 'Sam', own_prompt: 'Wees kort' } as NumberRow, 'Sam de Vries', 'Piet', null, false);
  assert.match(p, /ik-vorm, als Sam zelf/);
  assert.match(p, /Sam vroeg mij om door te geven/);
  assert.doesNotMatch(p, /wordt automatisch toegevoegd/);
});
