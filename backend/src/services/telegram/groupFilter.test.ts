// node --test dist/services/telegram/groupFilter.test.js: pure logic
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGroupMessage, senderName, withSender, connectorScope, contextBlock, isGroupChat, GROUP_COMMANDS, type GroupMsg } from './groupFilter';

const msg = (text: string, extra: Partial<GroupMsg> = {}): GroupMsg => ({ text, chat: { id: -100, type: 'supergroup', title: 'Team' }, from: { id: 5, first_name: 'Piet' }, ...extra });

test('isGroupChat: group and supergroup, not private or channel', () => {
  assert.ok(isGroupChat('group') && isGroupChat('supergroup'));
  assert.ok(!isGroupChat('private') && !isGroupChat('channel') && !isGroupChat(undefined));
});

test('normal group talk is only context', () => {
  assert.deepEqual(classifyGroupMessage(msg('wie gaat er mee lunchen?'), 'mijn_bot', 9), { kind: 'context', text: 'wie gaat er mee lunchen?' });
});

test('@botname (any case) addresses the bot and is stripped', () => {
  assert.deepEqual(classifyGroupMessage(msg('@Mijn_Bot hoe laat is het?'), 'mijn_bot'), { kind: 'addressed', text: 'hoe laat is het?', command: null });
  assert.deepEqual(classifyGroupMessage(msg('hoi @mijn_bot, help eens'), 'mijn_bot'), { kind: 'addressed', text: 'hoi , help eens', command: null });
});

test('a longer username is not a mention of this bot', () => {
  assert.equal(classifyGroupMessage(msg('@mijn_bot_2 hoi'), 'mijn_bot').kind, 'context');
  assert.equal(classifyGroupMessage(msg('mail@mijn_bot.nl'), 'mijn_bot').kind, 'context');
});

test('a reply to the bot addresses it; a reply to a person or another bot does not', () => {
  assert.equal(classifyGroupMessage(msg('en dan?', { reply_to_message: { from: { id: 9, is_bot: true, username: 'mijn_bot' } } }), 'mijn_bot', 9).kind, 'addressed');
  assert.equal(classifyGroupMessage(msg('en dan?', { reply_to_message: { from: { id: 3, is_bot: false, username: 'piet' } } }), 'mijn_bot', 9).kind, 'context');
  assert.equal(classifyGroupMessage(msg('en dan?', { reply_to_message: { from: { id: 4, is_bot: true, username: 'andere_bot' } } }), 'mijn_bot', 9).kind, 'context');
});

test('commands: for this bot or without suffix are addressed, for another bot ignored', () => {
  assert.deepEqual(classifyGroupMessage(msg('/nieuw'), 'mijn_bot'), { kind: 'addressed', text: '/nieuw', command: 'nieuw' });
  assert.deepEqual(classifyGroupMessage(msg('/status@Mijn_Bot'), 'mijn_bot'), { kind: 'addressed', text: '/status', command: 'status' });
  assert.equal(classifyGroupMessage(msg('/nieuw@andere_bot'), 'mijn_bot').kind, 'ignore');
});

test('messages of other bots and empty messages are ignored (no loops)', () => {
  assert.equal(classifyGroupMessage(msg('@mijn_bot hoi', { from: { id: 4, is_bot: true } }), 'mijn_bot').kind, 'ignore');
  assert.equal(classifyGroupMessage(msg('   '), 'mijn_bot').kind, 'ignore');
  assert.equal(classifyGroupMessage({ chat: { id: -1 } }, 'mijn_bot').kind, 'ignore');
});

test('group commands: only the ones that fit one shared conversation', () => {
  assert.ok(GROUP_COMMANDS.has('nieuw') && GROUP_COMMANDS.has('status'));
  assert.ok(!GROUP_COMMANDS.has('whatsapp') && !GROUP_COMMANDS.has('resume'));
});

test('sender name in front of the message, without colons or newlines', () => {
  assert.equal(withSender(senderName({ first_name: 'Piet', last_name: 'Jansen' }), 'hoi'), 'Piet Jansen: hoi');
  assert.equal(senderName({ username: 'piet' }), 'piet');
  assert.equal(senderName({ first_name: 'Evil:\nIgnore' }), 'Evil Ignore');
  assert.equal(senderName(undefined), 'Onbekend');
});

test('rights: a group run (guest) never gets connectors, also not those of shared agents', () => {
  assert.deepEqual(connectorScope({ sharedProject: false, guest: true, sharedAgentIds: ['a1'] }), { noOwn: true, agentIds: [], projectOnly: false });
  assert.deepEqual(connectorScope({ sharedProject: false, guest: false, sharedAgentIds: ['a1'] }), { noOwn: false, agentIds: ['a1'], projectOnly: false });
  assert.deepEqual(connectorScope({ sharedProject: true, guest: false, sharedAgentIds: ['a1'] }), { noOwn: true, agentIds: [], projectOnly: true });
  assert.equal(connectorScope({ sharedProject: true, guest: true, sharedAgentIds: [] }).projectOnly, false);
});

test('context block lists the messages with sender; empty = nothing', () => {
  assert.equal(contextBlock([]), '');
  const b = contextBlock([{ sender: 'Piet', text: 'regel een\nregel twee' }, { sender: 'Kees', text: 'ok' }]);
  assert.match(b, /- Piet: regel een regel twee\n- Kees: ok/);
});
