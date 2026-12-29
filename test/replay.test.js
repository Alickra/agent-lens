import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const __dirname = fileURLToPath(new URL('.', import.meta.url));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildReplayData,
  computeWorldStates,
  renderReplayHtml,
  writeReplayFile,
} from '../src/core/replay.js';
import { coerceTrace } from '../src/core/trace.js';
import { stateFromEvents } from '../src/core/checks.js';

const META = { type: 'meta', version: 1, agent: 'bot', task: 'demo', startedAt: '2026-01-01T00:00:00.000Z', seed: 5 };

function traceOf(events) {
  return coerceTrace({ meta: META, events });
}

const SAMPLE_EVENTS = [
  { t: 0, kind: 'llm_call', model: 'm', prompt: 'go <there> & "quote"' },
  { t: 30, kind: 'llm_response', text: '</script><script>alert(1)</script>' },
  { t: 40, kind: 'action', name: 'move', args: { x: 0, y: 64, z: 0 }, durationMs: 20 },
  { t: 60, kind: 'observation', text: 'at origin' },
  { t: 70, kind: 'action', name: 'dig', args: { x: 1, y: 64, z: 0, item: 'oak_log' }, durationMs: 10 },
  { t: 80, kind: 'action', name: 'place', args: { x: 1, y: 64, z: 0, block: 'oak_planks', item: 'oak_log' }, durationMs: 10 },
  { t: 90, kind: 'action', name: 'chat', args: { text: 'hello world' }, durationMs: 5 },
  { t: 95, kind: 'world_event', name: 'time_change', data: { time: 'night' }, text: 'sunset' },
  { t: 100, kind: 'action', name: 'move', args: { x: 3, y: 64, z: -2 } },
  { t: 110, kind: 'error', message: 'path blocked', code: 'E_PATH' },
];

test('computeWorldStates tracks position, blocks, inventory and chat per event', () => {
  const { events } = traceOf(SAMPLE_EVENTS);
  const states = computeWorldStates(events);
  assert.equal(states.length, events.length);
  assert.equal(states[0].pos, null);
  assert.deepEqual(states[2].pos, { x: 0, y: 64, z: 0 });
  // dig adds oak_log to inventory; place consumes one and records a block.
  assert.equal(states[4].inventory.oak_log, 1);
  assert.equal(states[5].inventory.oak_log, 0);
  assert.equal(states[5].blocks['1,64,0'], 'oak_planks');
  assert.equal(states[6].chat.length, 1);
  assert.equal(states[6].chat[0].text, 'hello world');
  assert.equal(states[7].worldEvents[0].name, 'time_change');
  assert.deepEqual(states[9].pos, { x: 3, y: 64, z: -2 });
  // The world state matches the checks reducer.
  assert.deepEqual(states[9].pos, stateFromEvents(events).position);
});

test('computeWorldStates dig then place at the same spot removes the block', () => {
  const { events } = traceOf([
    { t: 0, kind: 'action', name: 'place', args: { x: 2, y: 64, z: 2, block: 'stone' } },
    { t: 1, kind: 'action', name: 'dig', args: { x: 2, y: 64, z: 2 } },
  ]);
  const states = computeWorldStates(events);
  assert.equal(states[0].blocks['2,64,2'], 'stone');
  assert.equal(states[1].blocks['2,64,2'], null);
});

test('buildReplayData embeds frames and meta, one frame per event', () => {
  const data = buildReplayData(traceOf(SAMPLE_EVENTS));
  assert.equal(data.version, 1);
  assert.equal(data.meta.agent, 'bot');
  assert.equal(data.frames.length, SAMPLE_EVENTS.length);
  assert.equal(data.states.length, SAMPLE_EVENTS.length);
  assert.equal(data.frames[2].kind, 'action');
  assert.match(data.frames[2].label, /^move \(0, 64, 0\)$/);
  assert.deepEqual(data.frames[2].pos, { x: 0, y: 64, z: 0 });
  assert.deepEqual(data.frames[9].pos, { x: 3, y: 64, z: -2 });
  assert.equal(data.frames[9].kind, 'error');
  assert.equal(data.totals.turns, 1);
  assert.equal(data.totals.errors, 1);
});

test('renderReplayHtml returns one self-contained HTML document with canvas and embedded trace', () => {
  const trace = traceOf(SAMPLE_EVENTS);
  const html = renderReplayHtml(trace);
  assert.ok(html.startsWith('<!DOCTYPE html>'));
  assert.match(html, /<canvas id="stage" width="720" height="480"/);
  assert.match(html, /window\.__AGENT_LENS__ = /);
  assert.ok(html.includes('<style>'));
  assert.ok(html.includes('<script>'));
  // Embedded data round-trips (escape sequences in the script block must be
  // valid JSON once the JSON string escapes are handled).
  const match = html.match(/window\.__AGENT_LENS__ = (\{.*?\});<\/script>/s);
  assert.ok(match, 'embedded payload script tag should exist');
  const payload = JSON.parse(
    match[1]
      .replace(/\\u003c/g, '<')
      .replace(/\\u003e/g, '>')
      .replace(/\\u0026/g, '&'),
  );
  assert.equal(payload.meta.task, 'demo');
  assert.equal(payload.frames.length, SAMPLE_EVENTS.length);
  assert.equal(payload.totals.actions, 5);
  // User-controlled text containing </script> must not break out of the script tag.
  assert.equal(html.includes('</script><script>alert(1)'), false);
  assert.ok(html.includes('\\u003c/script\\u003e'));
});

test('renderReplayHtml has no external URLs, CDN links or network APIs', () => {
  const html = renderReplayHtml(traceOf(SAMPLE_EVENTS));
  assert.equal(/https?:\/\//i.test(html), false, 'HTML must not contain http:// or https://');
  assert.equal(/\/\//.test(html.replace(/\/\/\s/g, '')), false, 'HTML must not contain protocol-relative URLs or JS comments with //');
  assert.equal(/<script[^>]+src=/i.test(html), false, 'no external scripts');
  assert.equal(/<link[^>]+href=/i.test(html), false, 'no external stylesheets');
  assert.equal(/<img[^>]+src=/i.test(html), false, 'no external images');
  assert.equal(/@import/i.test(html), false);
  assert.equal(/fetch\s*\(|XMLHttpRequest|WebSocket|EventSource|navigator\.sendBeacon/.test(html), false);
});

test('renderReplayHtml honors a custom title', () => {
  const html = renderReplayHtml(traceOf(SAMPLE_EVENTS), { title: 'My <Replay>' });
  assert.match(html, /<title>My &lt;Replay&gt;<\/title>/);
});

test('writeReplayFile writes self-contained HTML to disk and returns byte stats', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lens-replay-'));
  const out = path.join(dir, 'nested', 'replay.html');
  const result = await writeReplayFile(traceOf(SAMPLE_EVENTS), out);
  assert.equal(result.outPath, out);
  assert.equal(result.events, SAMPLE_EVENTS.length);
  const html = fs.readFileSync(out, 'utf8');
  assert.equal(result.bytes, Buffer.byteLength(html, 'utf8'));
  assert.equal(/https?:\/\//i.test(html), false);
  assert.match(html, /<canvas id="stage"/);
});

test('example demo trace renders a self-contained replay with fixed timestamps', async () => {
  const demo = path.join(__dirname, '..', 'examples', 'demo.trace.jsonl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lens-demo-'));
  const out = path.join(dir, 'demo-replay.html');
  const html = fs.readFileSync(demo, 'utf8');
  const { readTraceFile } = await import('../src/core/trace.js');
  const trace = readTraceFile(demo);
  const rendered = renderReplayHtml(trace);
  assert.equal(/https?:\/\//i.test(rendered), false);
  assert.equal(html.includes('http://') || html.includes('https://'), false);
  assert.equal(trace.meta.startedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(trace.events.length, 23);
  await writeReplayFile(trace, out);
  assert.ok(fs.statSync(out).size > 5000);
});
