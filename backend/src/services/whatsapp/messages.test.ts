import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseMessage, contentOf } from './messages';

const base = { messageTimestamp: 1_765_000_000, pushName: 'Jan' };

test('1:1 incoming text', () => {
  const r = parseMessage({ ...base, key: { id: 'A1', remoteJid: '31611111111@s.whatsapp.net', fromMe: false }, message: { conversation: ' Hoi ' } });
  assert.equal(r?.text, 'Hoi'); assert.equal(r?.fromMe, false); assert.equal(r?.isGroup, false);
  assert.equal(r?.senderJid, '31611111111@s.whatsapp.net'); assert.equal(r?.senderName, 'Jan');
});

test('group message keeps participant; own message has no sender', () => {
  const g = parseMessage({ ...base, key: { id: 'A2', remoteJid: '1203@g.us', participant: '31622222222@s.whatsapp.net', fromMe: false }, message: { extendedTextMessage: { text: 'x' } } }, 'Team');
  assert.equal(g?.isGroup, true); assert.equal(g?.senderJid, '31622222222@s.whatsapp.net'); assert.equal(g?.chatName, 'Team');
  const me = parseMessage({ ...base, key: { id: 'A3', remoteJid: '1203@g.us', fromMe: true }, message: { conversation: 'ja' } });
  assert.equal(me?.fromMe, true); assert.equal(me?.senderJid, null);
});

test('attachments: names and captions only', () => {
  const c = contentOf({ documentMessage: { fileName: 'offerte.pdf', caption: 'zie bijlage' } });
  assert.deepEqual(c, { text: 'zie bijlage', attachments: ['offerte.pdf'] });
  assert.deepEqual(contentOf({ audioMessage: { ptt: true } }), { text: '', attachments: ['spraakbericht'] });
});

test('skips status, protocol and empty messages', () => {
  assert.equal(parseMessage({ ...base, key: { id: 'B', remoteJid: 'status@broadcast' }, message: { conversation: 'x' } }), null);
  assert.equal(parseMessage({ ...base, key: { id: 'C', remoteJid: '316@s.whatsapp.net' }, message: { protocolMessage: {} } }), null);
  assert.equal(parseMessage({ ...base, key: { id: 'D', remoteJid: '316@s.whatsapp.net' }, message: { conversation: '' } }), null);
});

test('LID chat is mapped to the phone jid when known', () => {
  const r = parseMessage({ ...base, key: { id: 'E', remoteJid: '99@lid', remoteJidAlt: '31633333333@s.whatsapp.net' }, message: { conversation: 'hi' } });
  assert.equal(r?.chatJid, '31633333333@s.whatsapp.net');
});
