import test from 'node:test';
import assert from 'node:assert/strict';
import { createState, applyEvent, stateFromEvents, evaluateCheck, runChecks } from '../src/core/checks.js';

function state(events = []) {
  return stateFromEvents(events);
}

const MOVE = (x, y, z) => ({ t: 0, kind: 'action', turn: 1, name: 'move', args: { x, y, z } });

test('stateFromEvents reduces move, dig, place, collect, chat and world chat events', () => {
  const s = stateFromEvents([
    MOVE(1, 64, 2),
    { t: 1, kind: 'action', turn: 1, name: 'dig', args: { x: 1, y: 64, z: 2, item: 'oak_log', count: 2 } },
    { t: 2, kind: 'action', turn: 1, name: 'place', args: { x: 1, y: 64, z: 2, block: 'oak_log', item: 'oak_log' } },
    { t: 3, kind: 'action', turn: 1, name: 'collect', args: { item: 'stick', count: 3 } },
    { t: 4, kind: 'action', turn: 1, name: 'chat', args: { text: 'hi' } },
    { t: 5, kind: 'world_event', turn: 1, name: 'chat', text: 'server said hi' },
  ]);
  assert.deepEqual(s.position, { x: 1, y: 64, z: 2 });
  assert.equal(s.inventory.oak_log, 1);
  assert.equal(s.inventory.stick, 3);
  assert.deepEqual(s.chat, ['hi', 'server said hi']);
  assert.equal(s.placedBlocks['1,64,2'], 'oak_log');
  assert.equal(s.events, 6);
});

test('final_position: pass, fail and never-moved', () => {
  assert.equal(evaluateCheck({ type: 'final_position', x: 4, y: 64, z: 3 }, state([MOVE(4, 64, 3)])).pass, true);

  const within = evaluateCheck(
    { type: 'final_position', x: 4, y: 64, z: 3, tolerance: 0.5 },
    state([MOVE(4.4, 64, 2.6)]),
  );
  assert.equal(within.pass, true);

  const off = evaluateCheck({ type: 'final_position', x: 4, y: 64, z: 3 }, state([MOVE(4.2, 64, 3)]));
  assert.equal(off.pass, false);
  assert.match(off.message, /expected position \(4, 64, 3\), got \(4\.2, 64, 3\)/);

  const never = evaluateCheck({ type: 'final_position', x: 4, y: 64, z: 3 }, state([]));
  assert.equal(never.pass, false);
  assert.match(never.message, /never moved/);

  const viaPosition = evaluateCheck({ type: 'final_position', position: { x: 0, y: 65, z: 0 } }, state([MOVE(0, 65, 0)]));
  assert.equal(viaPosition.pass, true);

  const invalid = evaluateCheck({ type: 'final_position', x: 1 }, state([]));
  assert.equal(invalid.pass, false);
  assert.match(invalid.message, /invalid final_position/);
});

test('has_item: pass, fail, count default and zero count', () => {
  const s = state([{ t: 0, kind: 'action', turn: 1, name: 'collect', args: { item: 'oak_log', count: 2 } }]);
  assert.equal(evaluateCheck({ type: 'has_item', item: 'oak_log' }, s).pass, true);
  const two = evaluateCheck({ type: 'has_item', item: 'oak_log', count: 2 }, s);
  assert.equal(two.pass, true);
  assert.match(two.message, /has 2 × oak_log \(needed 2\)/);
  const three = evaluateCheck({ type: 'has_item', item: 'oak_log', count: 3 }, s);
  assert.equal(three.pass, false);
  assert.match(three.message, /missing oak_log: has 2, needs 3/);
  assert.equal(evaluateCheck({ type: 'has_item', item: 'diamond' }, s).pass, false);
  assert.equal(evaluateCheck({ type: 'has_item', item: 'diamond', count: 0 }, s).pass, true);
  assert.match(evaluateCheck({ type: 'has_item' }, s).message, /invalid has_item/);
});

test('chat_contains: default case-insensitive, opt-in caseSensitive, missing text', () => {
  const s = state([{ t: 0, kind: 'action', turn: 1, name: 'chat', args: { text: 'Logs Collected!' } }]);
  assert.equal(evaluateCheck({ type: 'chat_contains', text: 'logs collected' }, s).pass, true);
  assert.equal(evaluateCheck({ type: 'chat_contains', text: 'LOGS' }, s).pass, true);
  assert.equal(
    evaluateCheck({ type: 'chat_contains', text: 'logs collected', caseSensitive: true }, s).pass,
    false,
  );
  assert.equal(
    evaluateCheck({ type: 'chat_contains', text: 'Logs Collected', caseSensitive: true }, s).pass,
    true,
  );
  const missing = evaluateCheck({ type: 'chat_contains', text: 'nope' }, s);
  assert.equal(missing.pass, false);
  assert.match(missing.message, /no chat message contains "nope" \(1 message\)/);
  assert.match(evaluateCheck({ type: 'chat_contains' }, s).message, /invalid chat_contains/);
});

test('custom checks: path+expect deep equality and judge functions', () => {
  const s = state([
    MOVE(1, 64, 1),
    { t: 1, kind: 'action', turn: 1, name: 'collect', args: { item: 'coal', count: 2 } },
    { t: 2, kind: 'action', turn: 1, name: 'chat', args: { text: 'done' } },
  ]);
  assert.equal(evaluateCheck({ type: 'custom', path: 'inventory.coal', expect: 2 }, s).pass, true);
  assert.equal(evaluateCheck({ type: 'custom', path: 'position', expect: { x: 1, y: 64, z: 1 } }, s).pass, true);
  const bad = evaluateCheck({ type: 'custom', path: 'inventory.coal', expect: 3 }, s);
  assert.equal(bad.pass, false);
  assert.match(bad.message, /state\.inventory\.coal is 2, expected 3/);
  assert.equal(evaluateCheck({ type: 'custom', path: 'chat', expect: ['done'] }, s).pass, true);
  assert.equal(evaluateCheck({ type: 'custom', path: 'missing.deep', expect: undefined }, s).pass, true);

  const judged = evaluateCheck(
    {
      type: 'custom',
      judge: ({ state: st, goal }) => ({
        pass: st.chat.includes('done') && goal === 'finish',
        message: 'custom judge ran',
      }),
    },
    s,
    { goal: 'finish' },
  );
  assert.equal(judged.pass, true);
  assert.equal(judged.message, 'custom judge ran');

  const threw = evaluateCheck({ type: 'custom', fn: () => { throw new Error('kaboom'); } }, s);
  assert.equal(threw.pass, false);
  assert.match(threw.message, /custom check threw: kaboom/);

  assert.equal(evaluateCheck({ type: 'custom' }, s).pass, false);
  assert.match(evaluateCheck({ type: 'custom' }, s).message, /invalid custom check/);
});

test('unknown check types and non-object checks fail cleanly', () => {
  assert.equal(evaluateCheck({ type: 'teleport' }, createState()).pass, false);
  assert.match(evaluateCheck({ type: 'teleport' }, createState()).message, /unknown check type/);
  assert.equal(evaluateCheck(null, createState()).pass, false);
  assert.match(evaluateCheck(null, createState()).message, /invalid check/);
});

test('runChecks aggregates pass counts and requires at least one check', () => {
  const s = state([MOVE(0, 64, 0), { t: 1, kind: 'action', turn: 1, name: 'chat', args: { text: 'hi' } }]);
  const result = runChecks(
    [
      { type: 'final_position', x: 0, y: 64, z: 0 },
      { type: 'chat_contains', text: 'hi' },
      { type: 'has_item', item: 'coal' },
    ],
    s,
  );
  assert.equal(result.pass, false);
  assert.equal(result.passed, 2);
  assert.equal(result.total, 3);
  assert.deepEqual(result.results.map((r) => r.pass), [true, true, false]);

  const empty = runChecks([], s);
  assert.equal(empty.pass, false);
  assert.equal(empty.total, 0);
});

test('applyEvent ignores unknown actions and non-action events safely', () => {
  const s = createState();
  applyEvent(s, { kind: 'observation', text: 'x' });
  applyEvent(s, { kind: 'action', name: 'emote', args: {} });
  applyEvent(s, { kind: 'action', name: 'move', args: { x: 'nope' } });
  assert.equal(s.position, null);
  assert.equal(s.events, 3);
});
