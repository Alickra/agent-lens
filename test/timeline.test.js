import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTimeline, formatTimeline, formatActionSummary, formatDuration, truncateText } from '../src/core/timeline.js';
import { coerceTrace } from '../src/core/trace.js';

const META = { type: 'meta', version: 1, agent: 'bot', task: 'wood', startedAt: '2026-01-01T00:00:00.000Z', seed: 3 };

function traceOf(events) {
  return coerceTrace({ meta: META, events });
}

test('buildTimeline groups events by turn with durations, counts and status', () => {
  const timeline = buildTimeline(
    traceOf([
      { t: 0, kind: 'llm_call', model: 'm1', prompt: 'go' },
      { t: 100, kind: 'llm_response', text: 'ok' },
      { t: 110, kind: 'action', name: 'move', args: { x: 1, y: 64, z: 2 }, durationMs: 50 },
      { t: 160, kind: 'observation', text: 'arrived' },
      { t: 200, kind: 'llm_call', prompt: 'dig' },
      { t: 220, kind: 'llm_response', text: 'digging' },
      { t: 230, kind: 'action', name: 'dig', args: { x: 1, y: 64, z: 2, item: 'oak_log' }, durationMs: 40 },
      { t: 270, kind: 'world_event', name: 'block_update', data: { block: 'oak_log' } },
      { t: 280, kind: 'error', message: 'something broke', code: 'E1' },
    ]),
  );
  assert.equal(timeline.turns.length, 2);
  assert.equal(timeline.turns[0].turn, 1);
  assert.equal(timeline.turns[0].startT, 0);
  assert.equal(timeline.turns[0].endT, 160);
  assert.equal(timeline.turns[0].durationMs, 160);
  assert.equal(timeline.turns[0].status, 'ok');
  assert.equal(timeline.turns[0].actions.length, 1);
  assert.equal(timeline.turns[0].actions[0].result, 'arrived');
  assert.equal(timeline.turns[0].observations.length, 1);
  assert.equal(timeline.turns[0].worldEvents.length, 0);
  assert.equal(timeline.turns[1].status, 'error');
  assert.equal(timeline.turns[1].errors[0].message, 'something broke');
  assert.equal(timeline.turns[1].errors[0].code, 'E1');
  assert.equal(timeline.turns[1].worldEvents[0].name, 'block_update');
  assert.deepEqual(timeline.totals, {
    events: 9,
    turns: 2,
    llmCalls: 2,
    llmResponses: 2,
    actions: 2,
    observations: 1,
    worldEvents: 1,
    errors: 1,
    durationMs: 280,
    actionTypes: { dig: 1, move: 1 },
  });
  assert.equal(timeline.status, 'error');
  assert.equal(timeline.errors.length, 1);
  assert.equal(timeline.errors[0].turn, 2);
  assert.deepEqual(timeline.eventCounts, {
    llm_call: 2,
    llm_response: 2,
    action: 2,
    observation: 1,
    world_event: 1,
    error: 1,
  });
});

test('buildTimeline handles a trace with meta only', () => {
  const timeline = buildTimeline({ meta: META, events: [] });
  assert.equal(timeline.turns.length, 0);
  assert.equal(timeline.totals.events, 0);
  assert.equal(timeline.totals.durationMs, 0);
  assert.equal(timeline.status, 'empty');
  const text = formatTimeline(timeline);
  assert.match(text, /no events/);
  assert.match(text, /empty trace/);
});

test('formatTimeline renders turns, LLM lines, actions, observations, world events, errors, totals', () => {
  const timeline = buildTimeline(
    traceOf([
      { t: 0, kind: 'llm_call', model: 'demo', prompt: 'Walk to the tree' },
      { t: 50, kind: 'llm_response', text: 'Walking now.' },
      { t: 60, kind: 'action', name: 'move', args: { x: 2, y: 64, z: 1.5 }, durationMs: 140 },
      { t: 200, kind: 'observation', text: 'Arrived at (2, 64, 1.5).' },
      { t: 210, kind: 'world_event', name: 'time_change', text: 'day' },
      { t: 250, kind: 'error', message: 'mob nearby', code: 'E_MOB' },
    ]),
  );
  const text = formatTimeline(timeline);
  assert.match(text, /Agent Lens timeline/);
  assert.match(text, /agent: bot/);
  assert.match(text, /task: wood/);
  assert.match(text, /Turn 1/);
  assert.match(text, /@ 0ms – 250ms\s+\(250ms\)/);
  assert.match(text, /LLM  call\s+\(demo\)\s+"Walk to the tree"/);
  assert.match(text, /LLM  resp\s+"Walking now\."/);
  assert.match(text, /ACT\s+move \(2, 64, 1\.5\)\s+140ms/);
  assert.match(text, /OBS\s+Arrived at \(2, 64, 1\.5\)\./);
  assert.match(text, /EVT\s+time_change: day/);
  assert.match(text, /ERR\s+mob nearby\s+\[E_MOB\]/);
  assert.match(text, /Totals\s+1 turn, 1 LLM call, 1 action, 1 observation, 1 world event, 1 error, 250ms/);
  assert.match(text, /Actions: move ×1/);
  assert.match(text, /Status\s+errors present/);
  // No ANSI escape codes unless colour is requested.
  assert.equal(/\u001b\[/.test(text), false);
  assert.ok(formatTimeline(timeline, { color: true }).includes('\u001b['));
});

test('formatTimeline keeps events inside a turn in timestamp order', () => {
  const timeline = buildTimeline(
    traceOf([
      { t: 0, kind: 'llm_call', prompt: 'p' },
      { t: 10, kind: 'action', name: 'move', args: { x: 0, y: 0, z: 0 } },
      { t: 20, kind: 'llm_response', text: 'r' },
      { t: 30, kind: 'error', message: 'e' },
    ]),
  );
  const text = formatTimeline(timeline);
  const callIdx = text.indexOf('LLM  call');
  const actIdx = text.indexOf('ACT');
  const respIdx = text.indexOf('LLM  resp');
  const errIdx = text.indexOf('ERR  e');
  assert.ok(callIdx > 0 && callIdx < actIdx && actIdx < respIdx && respIdx < errIdx);
});

test('formatActionSummary covers move, dig, place, chat and unknown actions', () => {
  assert.equal(formatActionSummary({ name: 'move', args: { x: 1.4, y: 64, z: 2.6 } }), 'move (1.4, 64, 2.6)');
  assert.equal(
    formatActionSummary({ name: 'dig', args: { x: 3, y: 64, z: 4, item: 'oak_log' } }),
    'dig (3, 64, 4) item=oak_log',
  );
  assert.equal(
    formatActionSummary({ name: 'place', args: { x: 3, y: 64, z: 4, block: 'oak_planks' } }),
    'place (3, 64, 4) block=oak_planks',
  );
  assert.equal(formatActionSummary({ name: 'chat', args: { text: 'hello world' } }), 'chat "hello world"');
  assert.equal(formatActionSummary({ name: 'jump', args: { height: 2 } }), 'jump height=2');
  assert.equal(formatActionSummary({ name: 'wait' }), 'wait');
  assert.equal(formatActionSummary({ name: 'move', args: { x: 'a' } }), 'move x=a');
});

test('formatDuration and truncateText behave at boundaries', () => {
  assert.equal(formatDuration(0), '0ms');
  assert.equal(formatDuration(999), '999ms');
  assert.equal(formatDuration(1000), '1.0s');
  assert.equal(formatDuration(1350), '1.4s');
  assert.equal(formatDuration(59999), '60.0s');
  assert.equal(formatDuration(60000), '1m00s');
  assert.equal(formatDuration(125000), '2m05s');
  assert.equal(truncateText('  a   b  ', 90), 'a b');
  assert.equal(truncateText('abcdef', 4), 'abc…');
});
