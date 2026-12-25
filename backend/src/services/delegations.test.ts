import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanOpenPoints, crewOf, freeSlots, hasCutOffAgent, liveStep, looksUnfinished, MAX_NUDGES, MAX_RUNNING, nudgeText, parentWakeText, isWaitingTooLong, waitMinutes, waitNoticeText } from './delegations';

test('delegations: at most 3 at once per user, and none above the 80% line', () => {
  assert.equal(MAX_RUNNING, 3);
  assert.equal(freeSlots(0, true), 3);
  assert.equal(freeSlots(2, true), 1);
  assert.equal(freeSlots(3, true), 0);
  assert.equal(freeSlots(5, true), 0);
  assert.equal(freeSlots(0, false), 0, 'over 80%: everything waits in the queue');
});

test('delegations: an agent without a result means the workplace resumes later (interrupted)', () => {
  const start = { type: 'agent_start', toolUseId: 't1', agentId: 'a', agentName: 'Builder', ccAgentId: 'cc1' };
  assert.equal(hasCutOffAgent(JSON.stringify([start])), true);
  assert.equal(hasCutOffAgent(JSON.stringify([start, { type: 'agent_result', toolUseId: 't1', content: 'Onderbroken', isError: true }])), true);
  assert.equal(hasCutOffAgent(JSON.stringify([start, { type: 'agent_result', toolUseId: 't1', content: 'Klaar: 3 commits' }])), false);
  // resumed with SendMessage in a new bubble: only the latest bubble of that agent counts
  assert.equal(hasCutOffAgent(JSON.stringify([start, { type: 'agent_result', toolUseId: 't1', content: 'Onderbroken', isError: true },
    { ...start, toolUseId: 't2' }, { type: 'agent_result', toolUseId: 't2', content: 'Klaar' }])), false);
  assert.equal(hasCutOffAgent('gewoon tekst'), false);
});

test('delegations: the live step is the last agent step or tool, with the number of steps', () => {
  const h = [
    { event: 'text', data: { text: 'Ik geef het aan Builder' } },
    { event: 'agent_start', data: { toolUseId: 't1' } },
    { event: 'agent_activity', data: { toolName: 'Read', detail: 'ChatWindow.tsx', at: 1000 } },
    { event: 'agent_activity', data: { toolName: 'text', detail: '', at: 1500 } },
    { event: 'agent_activity', data: { toolName: 'Bash', detail: 'docker compose build', at: 2000 } },
  ];
  assert.deepEqual(liveStep(h), { step: { tool: 'Bash', detail: 'docker compose build', at: 2000 }, steps: 2 });
  const main = liveStep([{ event: 'tool_use', data: { toolName: 'Bash', toolInput: { command: 'ls', description: 'Lijst bestanden' } } }]);
  assert.deepEqual(main, { step: { tool: 'Bash', detail: 'Lijst bestanden', at: 0 }, steps: 1 });
  assert.deepEqual(liveStep([]), { step: null, steps: 0 });
});

test('delegations: crew and the agent at work (history and stored events)', () => {
  const h = [
    { event: 'agent_start', data: { toolUseId: 't1', agentId: 'builder', agentName: 'Builder' } },
    { event: 'agent_result', data: { toolUseId: 't1', content: 'Vraag aan Designer: kijk je mee?' } },
    { event: 'agent_start', data: { toolUseId: 't2', agentId: 'designer', agentName: 'Designer' } },
    { event: 'agent_activity', data: { toolUseId: 't2', toolName: 'Read' } },
  ];
  assert.deepEqual(crewOf(h), { crew: [{ id: 'builder', name: 'Builder' }, { id: 'designer', name: 'Designer' }], active: { id: 'designer', name: 'Designer' } });
  const back = [...h, { event: 'agent_result', data: { toolUseId: 't2' } }, { event: 'agent_start', data: { toolUseId: 't3', agentId: 'builder', agentName: 'Builder' } }];
  assert.deepEqual(crewOf(back).active, { id: 'builder', name: 'Builder' });
  assert.equal(crewOf(back).crew.length, 2);
  const stored = [{ type: 'agent_start', toolUseId: 'x', agentId: 'builder', agentName: 'Builder' }, { type: 'agent_result', toolUseId: 'x' }];
  assert.deepEqual(crewOf(stored), { crew: [{ id: 'builder', name: 'Builder' }], active: null });
});

test('delegations: a report that says the agent still works counts as not finished', () => {
  assert.equal(looksUnfinished('Ik heb Builder de schakelaar laten halen. Ze werkt nog, en haar verslag met getallen ontbreekt.'), true);
  assert.equal(looksUnfinished('Ik heb nog geen inhoudelijk verslag van Sanne ontvangen.'), true);
  assert.equal(looksUnfinished(''), true);
  assert.equal(looksUnfinished('Live: nee, uitrol nodig: wachtrij #149. Open punten: geen.'), false);
  assert.equal(looksUnfinished('De knop werkt nog niet op mobiel; staat bij open punten.'), false);
});

test('delegations: open points are short, clean and at most 5', () => {
  assert.deepEqual(cleanOpenPoints(['- Uitrol #149', 'uitrol #149', 'geen', '', 'Akkoord van Sam op de prijs']), ['Uitrol #149', 'Akkoord van Sam op de prijs']);
  assert.equal(cleanOpenPoints(['a', 'b', 'c', 'd', 'e', 'f']).length, 5);
  assert.deepEqual(cleanOpenPoints('geen lijst'), []);
});

test('delegations: wake text for the parent starts with the line the chat parses', () => {
  const t = parentWakeText({ agent: 'Builder', title: 'Knop bouwen', outcome: 'klaar', summary: 'Gebouwd.', openPoints: ['Uitrol #3'], conversationId: 'c1' });
  assert.match(t.split('\n')[0], /De werkplek van Builder is klaar: Knop bouwen/);
  assert.match(t, /- Uitrol #3/);
  assert.match(nudgeText('Builder', 1, MAX_NUDGES, ''), /terugsturen 1 van 2/);
});

test('delegations: wait notice after the threshold, once per round, reset by a report or a new round', () => {
  const t0 = new Date('2026-12-25T10:00:00Z');
  const at = (min: number) => new Date(t0.getTime() + min * 60_000);
  const base = { status: 'running', interimAt: null, statusAt: t0, notifiedAt: null, minutes: 20 };
  assert.equal(isWaitingTooLong({ ...base, now: at(19) }), false, 'below the threshold');
  assert.equal(isWaitingTooLong({ ...base, now: at(20) }), true, 'at the threshold');
  assert.equal(isWaitingTooLong({ ...base, now: at(90), notifiedAt: at(20) }), false, 'told already: no repeat');
  assert.equal(isWaitingTooLong({ ...base, now: at(30), interimAt: at(15) }), false, 'an interim report restarts the clock');
  assert.equal(isWaitingTooLong({ ...base, now: at(36), interimAt: at(15) }), true);
  assert.equal(isWaitingTooLong({ ...base, now: at(90), status: 'done' }), false, 'only while running');
  assert.equal(isWaitingTooLong({ ...base, now: at(90), minutes: 0 }), false, '0 = off');
  // new round (onRunStarted): notifiedAt and interimAt cleared, statusAt = new start
  assert.equal(isWaitingTooLong({ ...base, statusAt: at(100), now: at(110) }), false);
  assert.equal(isWaitingTooLong({ ...base, statusAt: at(100), now: at(120) }), true);
  assert.equal(waitMinutes(undefined), 20); assert.equal(waitMinutes('45'), 45); assert.equal(waitMinutes('0'), 0); assert.equal(waitMinutes('x'), 20);
  assert.match(waitNoticeText({ agent: 'Builder', title: 'Bouw', minutes: 20, status: 'bezig', conversationId: 'c', delegationId: 'd' }), /Builder wacht al 20 min op een verslag/);
});

test('delegations: a new round shows in the wake text', () => {
  const o = { agent: 'Builder', title: 'Bouw', outcome: 'klaar' as const, summary: 's', openPoints: ['x'], conversationId: 'c' };
  assert.doesNotMatch(parentWakeText({ ...o, round: 1 }), /ronde/);
  assert.match(parentWakeText({ ...o, round: 2 }), /klaar: Bouw \(ronde 2\)/);
});
