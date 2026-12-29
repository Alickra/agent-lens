import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TRACE_VERSION,
  EVENT_KINDS,
  TraceError,
  parseTrace,
  normalizeTrace,
  stringifyTrace,
  coerceTrace,
  readTraceFile,
} from '../src/core/trace.js';

const META = { type: 'meta', version: 1, agent: 'a', task: 't', startedAt: '2026-01-01T00:00:00.000Z', seed: 1 };

function jsonl(...records) {
  return records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');
}

test('parseTrace accepts a valid trace and canonicalizes meta', () => {
  const text = jsonl(
    { type: 'meta', version: 1, agent: 'bot', task: 'wood', startedAt: '2026-01-01T00:00:00+00:00', seed: 7 },
    { t: 0, kind: 'llm_call', turn: 1, model: 'm', prompt: 'hi' },
    { t: 10, kind: 'llm_response', turn: 1, text: 'ok', usage: { total_tokens: 3 } },
    { t: 20, kind: 'observation', turn: 1, text: 'seen' },
    { t: 30, kind: 'error', turn: 1, message: 'boom', code: 'E_BOOM' },
  );
  const { meta, events } = parseTrace(text);
  assert.equal(meta.version, TRACE_VERSION);
  assert.equal(meta.agent, 'bot');
  assert.equal(meta.task, 'wood');
  assert.equal(meta.seed, 7);
  assert.equal(meta.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(events.length, 4);
  assert.deepEqual(events.map((e) => e.kind), ['llm_call', 'llm_response', 'observation', 'error']);
  assert.deepEqual(events[3], { t: 30, kind: 'error', turn: 1, message: 'boom', code: 'E_BOOM' });
});

test('parseTrace tolerates CRLF, blank lines and a BOM', () => {
  const text = `\uFEFF${JSON.stringify(META)}\r\n\r\n${JSON.stringify({ t: 0, kind: 'observation', text: 'hi' })}\r\n`;
  const { events } = parseTrace(text);
  assert.equal(events.length, 1);
});

test('EVENT_KINDS lists the six v1 kinds', () => {
  assert.deepEqual(EVENT_KINDS, ['llm_call', 'llm_response', 'action', 'observation', 'world_event', 'error']);
});

test('strict validation: empty trace', () => {
  assert.throws(() => parseTrace(''), (err) => err instanceof TraceError && /empty/.test(err.message) && err.line === 1);
});

test('strict validation: invalid JSON reports the line number', () => {
  const text = `${JSON.stringify(META)}\n${JSON.stringify({ t: 0, kind: 'observation', text: 'ok' })}\n{oops`;
  assert.throws(
    () => parseTrace(text),
    (err) => err instanceof TraceError && err.line === 3 && /invalid JSON/.test(err.message) && /line 3/.test(err.message),
  );
});

test('strict validation: first line must be meta', () => {
  const text = JSON.stringify({ t: 0, kind: 'observation', text: 'x' });
  assert.throws(
    () => parseTrace(text),
    (err) => err instanceof TraceError && err.line === 1 && /expected the meta record/.test(err.message),
  );
});

test('strict validation: meta fields', () => {
  const bad = [
    { ...META, version: 2 },
    { ...META, agent: '' },
    { ...META, task: '' },
    { ...META, startedAt: 'not-a-date' },
    { ...META, seed: 'x' },
  ];
  for (const meta of bad) {
    assert.throws(
      () => parseTrace(JSON.stringify(meta)),
      (err) => err instanceof TraceError && err.line === 1,
      `expected meta rejection for ${JSON.stringify(meta)}`,
    );
  }
});

test('strict validation: meta only on the first line', () => {
  const text = jsonl(META, META);
  assert.throws(
    () => parseTrace(text),
    (err) => err instanceof TraceError && err.line === 2 && /only appear as the first line/.test(err.message),
  );
});

test('strict validation: event kind, timestamp, turn', () => {
  const cases = [
    [{ t: 0, kind: 'bogus' }, /not valid/],
    [{ t: 0 }, /missing "kind"/],
    [{ t: -1, kind: 'observation', text: 'x' }, /"t" must be a non-negative number/],
    [{ t: '5', kind: 'observation', text: 'x' }, /"t" must be a non-negative number/],
    [{ t: 0, kind: 'observation', text: 'x', turn: 1.5 }, /"turn" must be a non-negative integer/],
    [{ t: 0, kind: 'observation', text: 'x', turn: -2 }, /"turn" must be a non-negative integer/],
  ];
  for (const [event, pattern] of cases) {
    const text = jsonl(META, event);
    assert.throws(
      () => parseTrace(text),
      (err) => err instanceof TraceError && err.line === 2 && pattern.test(err.message),
      `expected rejection for ${JSON.stringify(event)}`,
    );
  }
});

test('strict validation: decreasing timestamps are rejected with both values', () => {
  const text = jsonl(META, { t: 100, kind: 'observation', text: 'a' }, { t: 99, kind: 'observation', text: 'b' });
  assert.throws(
    () => parseTrace(text),
    (err) => err instanceof TraceError && err.line === 3 && /t=99.*t=100/.test(err.message),
  );
});

test('strict validation: event payload requirements', () => {
  const cases = [
    [{ t: 0, kind: 'action' }, /missing an action name/],
    [{ t: 0, kind: 'action', name: 'move', args: { x: 1, y: 2 } }, /move action requires numeric args\.x, args\.y and args\.z/],
    [{ t: 0, kind: 'action', name: 'chat', args: { text: 5 } }, /chat action requires string args\.text/],
    [{ t: 0, kind: 'observation' }, /requires string "text"/],
    [{ t: 0, kind: 'world_event' }, /requires a non-empty string "name"/],
    [{ t: 0, kind: 'error' }, /requires string "message"/],
    [{ t: 0, kind: 'action', name: 'move', args: { x: 0, y: 0, z: 0 }, durationMs: -5 }, /"durationMs" must be a non-negative number/],
    [{ t: 0, kind: 'llm_response', text: 7 }, /llm_response\.text must be a string/],
  ];
  for (const [event, pattern] of cases) {
    assert.throws(
      () => parseTrace(jsonl(META, event)),
      (err) => err instanceof TraceError && err.line === 2 && pattern.test(err.message),
      `expected rejection for ${JSON.stringify(event)}`,
    );
  }
});

test('action payload normalization accepts all documented adapter shapes', () => {
  const text = jsonl(
    META,
    { t: 0, kind: 'action', action: 'move', args: { x: 1, y: 64, z: 2 } },
    { t: 1, kind: 'action', action: { name: 'dig', args: { x: 1, y: 64, z: 2, item: 'oak_log' } } },
    { t: 2, kind: 'action', name: 'place', x: 2, y: 64, z: 3, block: 'oak_planks' },
    { t: 3, kind: 'action', action: 'move', args: { to: { x: 4, y: 65, z: 5 } } },
    { t: 4, kind: 'action', action: 'chat', args: { message: 'hello' } },
    { t: 5, kind: 'action', action: { name: 'move', args: { x: 0, y: 0, z: 0 } }, durationMs: 12 },
  );
  const { events } = parseTrace(text);
  assert.deepEqual(events[0], { t: 0, kind: 'action', name: 'move', args: { x: 1, y: 64, z: 2 } });
  assert.deepEqual(events[1], { t: 1, kind: 'action', name: 'dig', args: { x: 1, y: 64, z: 2, item: 'oak_log' } });
  assert.deepEqual(events[2], { t: 2, kind: 'action', name: 'place', args: { x: 2, y: 64, z: 3, block: 'oak_planks' } });
  assert.deepEqual(events[3], { t: 3, kind: 'action', name: 'move', args: { x: 4, y: 65, z: 5 } });
  assert.deepEqual(events[4], { t: 4, kind: 'action', name: 'chat', args: { text: 'hello' } });
  assert.deepEqual(events[5], { t: 5, kind: 'action', name: 'move', args: { x: 0, y: 0, z: 0 }, durationMs: 12 });
});

test('aliases: observation.text/observation/content, world_event.name/event, error.message/error', () => {
  const text = jsonl(
    META,
    { t: 0, kind: 'observation', observation: 'a' },
    { t: 1, kind: 'observation', content: 'b' },
    { t: 2, kind: 'world_event', event: 'rain', text: 'started' },
    { t: 3, kind: 'error', error: 'failed' },
  );
  const { events } = parseTrace(text);
  assert.equal(events[0].text, 'a');
  assert.equal(events[1].text, 'b');
  assert.equal(events[2].name, 'rain');
  assert.equal(events[2].text, 'started');
  assert.equal(events[3].message, 'failed');
});

test('normalizeTrace fills turns: each llm_call opens a turn, pre-call events get turn 1', () => {
  const raw = {
    meta: META,
    events: [
      { t: 0, kind: 'observation', text: 'boot' },
      { t: 5, kind: 'llm_call', prompt: 'one' },
      { t: 6, kind: 'llm_response', text: 'a' },
      { t: 7, kind: 'action', name: 'move', args: { x: 0, y: 0, z: 0 } },
      { t: 8, kind: 'observation', text: 'moved' },
      { t: 9, kind: 'llm_call', prompt: 'two' },
      { t: 10, kind: 'llm_response', text: 'b' },
    ],
  };
  const normalized = normalizeTrace(raw);
  assert.deepEqual(normalized.events.map((e) => e.turn), [1, 1, 1, 1, 1, 2, 2]);
  assert.deepEqual(Object.keys(normalized.events[0]), ['t', 'kind', 'turn', 'text']);
});

test('normalizeTrace keeps explicit turns and resets the counter from them', () => {
  const normalized = normalizeTrace({
    meta: META,
    events: [
      { t: 0, kind: 'llm_call', turn: 3 },
      { t: 1, kind: 'observation', text: 'x' },
      { t: 2, kind: 'llm_call' },
      { t: 3, kind: 'action', name: 'chat', args: { text: 'hi' } },
    ],
  });
  assert.deepEqual(normalized.events.map((e) => e.turn), [3, 3, 4, 4]);
});

test('normalizeTrace applies meta overrides and validates them', () => {
  const normalized = normalizeTrace(
    { meta: { version: 1, agent: 'x', task: 'y', startedAt: '2026-01-01T00:00:00.000Z' }, events: [] },
    { agent: 'override', seed: 42 },
  );
  assert.equal(normalized.meta.agent, 'override');
  assert.equal(normalized.meta.seed, 42);
  assert.equal(normalized.meta.type, 'meta');
  assert.throws(() => normalizeTrace({ meta: META, events: [] }, { agent: '' }), TraceError);
  assert.throws(() => normalizeTrace({ meta: META, events: [] }, { seed: Number.NaN }), TraceError);
});

test('stringifyTrace round-trips through parseTrace deterministically', () => {
  const trace = normalizeTrace({
    meta: META,
    events: [
      { t: 0, kind: 'llm_call', prompt: 'hi' },
      { t: 5, kind: 'action', name: 'chat', args: { text: 'hi' } },
    ],
  });
  const text = stringifyTrace(trace);
  assert.ok(text.endsWith('\n'));
  assert.equal(text.split('\n').length, 4); // meta + 2 events + trailing ''
  const parsed = normalizeTrace(parseTrace(text));
  assert.deepEqual(parsed, trace);
  assert.equal(stringifyTrace(parsed), text);
});

test('coerceTrace accepts JSONL text and {meta, events} objects, rejects junk', () => {
  const fromText = coerceTrace(jsonl(META, { t: 0, kind: 'observation', text: 'a' }));
  const fromObj = coerceTrace({ meta: META, events: [{ t: 0, kind: 'observation', text: 'a' }] });
  assert.deepEqual(fromText, fromObj);
  assert.throws(() => coerceTrace(42), TraceError);
  assert.throws(() => coerceTrace({ events: [] }), TraceError);
});

test('readTraceFile prefixes errors with the path and keeps the line number', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lens-trace-'));
  const good = path.join(dir, 'good.jsonl');
  fs.writeFileSync(good, jsonl(META, { t: 0, kind: 'observation', text: 'ok' }), 'utf8');
  assert.equal(readTraceFile(good).events.length, 1);

  const bad = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(bad, `${jsonl(META, { t: 0, kind: 'observation', text: 'ok' })}\n{"t":5,"kind":"nope"}`, 'utf8');
  assert.throws(
    () => readTraceFile(bad),
    (err) => err instanceof TraceError && err.line === 3 && err.message.startsWith(bad) && /line 3/.test(err.message),
  );
  assert.throws(() => readTraceFile(path.join(dir, 'missing.jsonl')), /Cannot read trace file/);
});
