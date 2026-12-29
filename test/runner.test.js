import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const __dirname = fileURLToPath(new URL('.', import.meta.url));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseTasks,
  readTasksFile,
  resolveAgentSpec,
  runOneTask,
  runBenchmark,
  formatReport,
} from '../src/core/runner.js';
import { runMockAgent, mulberry32, parseGoal, buildSteps } from '../src/agents/mock.js';
import { runReplayAgent, evaluateReplay, replayForTask, loadTrace } from '../src/agents/replay.js';
import { readTraceFile } from '../src/core/trace.js';

const EXAMPLES = path.join(__dirname, '..', 'examples');

const TASKS = [
  {
    id: 'wood',
    goal: 'Walk to (4, 64, 3), collect 2 oak_log and say "logs collected" in chat.',
    maxTurns: 8,
    checks: [
      { type: 'final_position', x: 4, y: 64, z: 3, tolerance: 0.75 },
      { type: 'has_item', item: 'oak_log', count: 2 },
      { type: 'chat_contains', text: 'logs collected' },
    ],
  },
  {
    id: 'tight',
    goal: 'Walk to (1, 70, 1), take 1 stick and say "done" in chat.',
    maxTurns: 2,
    checks: [
      { type: 'final_position', position: { x: 1, y: 70, z: 1 } },
      { type: 'has_item', item: 'stick', count: 1 },
      { type: 'chat_contains', text: 'done' },
    ],
  },
];

test('mulberry32 is deterministic and bounded to [0, 1)', () => {
  const a = mulberry32(42);
  const b = mulberry32(42);
  const c = mulberry32(43);
  const seqA = Array.from({ length: 8 }, () => a());
  const seqB = Array.from({ length: 8 }, () => b());
  const seqC = Array.from({ length: 8 }, () => c());
  assert.deepEqual(seqA, seqB);
  assert.notDeepEqual(seqA, seqC);
  assert.ok(seqA.every((v) => v >= 0 && v < 1));
});

test('parseGoal extracts position, item, count and chat text from goal/checks', () => {
  assert.deepEqual(parseGoal(TASKS[0]), {
    target: { x: 4, y: 64, z: 3 },
    item: 'oak_log',
    count: 2,
    message: 'logs collected',
  });
  const fromChecks = parseGoal({
    goal: 'Do the thing',
    checks: [
      { type: 'final_position', x: -2, y: 63, z: 7 },
      { type: 'has_item', item: 'cobblestone', count: 3 },
      { type: 'chat_contains', text: 'done' },
    ],
  });
  assert.deepEqual(fromChecks, {
    target: { x: -2, y: 63, z: 7 },
    item: 'cobblestone',
    count: 3,
    message: 'done',
  });
  const named = parseGoal({ goal: 'Go to x=1, y=2, z=3 and chop 2 oak_log', checks: [] });
  assert.deepEqual(named.target, { x: 1, y: 2, z: 3 });
  assert.equal(named.item, 'oak_log');
  assert.equal(named.count, 2);
  const bare = parseGoal({ goal: 'Look around', checks: [] });
  assert.deepEqual(bare.target, { x: 0, y: 64, z: 0 });
  assert.equal(bare.item, null);
  assert.equal(bare.message, null);
});

test('buildSteps scales with maxTurns and never includes place', () => {
  const plan = { target: { x: 4, y: 64, z: 3 }, item: 'oak_log', count: 3, message: 'hi' };
  const start = { x: 1, y: 64, z: 1 };
  const mid = { x: 2, y: 64, z: 2 };
  const eight = buildSteps(plan, start, mid, 8);
  assert.deepEqual(eight.map((s) => s.type), ['move', 'move', 'gather', 'gather', 'chat']);
  const three = buildSteps(plan, start, mid, 3);
  assert.deepEqual(three.map((s) => s.type), ['move', 'gather', 'gather', 'chat']);
  const two = buildSteps(plan, start, mid, 2);
  assert.deepEqual(two.map((s) => s.type), ['move', 'gather', 'gather', 'chat']);
  assert.ok(buildSteps(plan, start, mid, 12).every((s) => s.type !== 'place'));
});

test('runMockAgent is deterministic: same seed => identical trace, different seed => different timings', () => {
  const a = runMockAgent(TASKS[0], { seed: 7 });
  const b = runMockAgent(TASKS[0], { seed: 7 });
  const c = runMockAgent(TASKS[0], { seed: 8 });
  assert.deepEqual(a, b);
  assert.notDeepEqual(a.events, c.events);
  // Seeds change jitter/latency, never the pass/fail outcome.
  assert.equal(a.meta.seed, 7);
  assert.equal(a.meta.agent, 'mock');
  assert.equal(a.meta.task, 'wood');
});

test('runMockAgent uses one LLM call and one turn per step and respects maxTurns', () => {
  for (const maxTurns of [1, 2, 3, 5, 8, 12]) {
    const task = { ...TASKS[0], maxTurns };
    const { events } = runMockAgent(task, { seed: 0 });
    const turns = new Set(events.map((e) => e.turn));
    const llmCalls = events.filter((e) => e.kind === 'llm_call');
    assert.ok(turns.size <= maxTurns, `turns ${turns.size} must be <= maxTurns ${maxTurns}`);
    assert.equal(llmCalls.length, turns.size, 'exactly one LLM call per turn');
    for (const event of events) assert.ok(event.turn >= 1 && event.turn <= maxTurns);
  }
});

test('mock agent passes the full-budget task and fails the tight one', async () => {
  const good = await runOneTask(
    { ...TASKS[0], checks: TASKS[0].checks },
    { name: 'mock', run: (task, opts) => runMockAgent(task, opts) },
    { seed: 0 },
  );
  assert.equal(good.status, 'pass');
  assert.equal(good.pass, true);
  assert.equal(good.checksPassed, 3);
  assert.equal(good.checksTotal, 3);
  assert.equal(good.score, 1);
  assert.equal(good.turns, 5);
  assert.equal(good.llmCalls, 5);
  assert.deepEqual(good.errors, []);
  assert.ok(good.trace.events.length > 10);

  const bad = await runOneTask(
    TASKS[1],
    { name: 'mock', run: (task, opts) => runMockAgent(task, opts) },
    { seed: 0 },
  );
  assert.equal(bad.status, 'fail');
  assert.equal(bad.pass, false);
  assert.equal(bad.checksPassed, 1);
  assert.equal(bad.checksTotal, 3);
  assert.equal(bad.score, 0.3333);
  assert.equal(bad.maxTurns, 2);
  assert.ok(bad.checks.some((c) => c.type === 'has_item' && c.pass === false));
});

test('runBenchmark on examples/tasks.json is deterministic and matches demo-report.json', async () => {
  const { tasks, defaultMaxTurns } = readTasksFile(path.join(EXAMPLES, 'tasks.json'));
  const runOpts = { agent: 'mock', seed: 0, tasksFile: 'examples/tasks.json' };
  const first = await runBenchmark({ tasks, defaultMaxTurns }, runOpts);
  const second = await runBenchmark({ tasks, defaultMaxTurns }, runOpts);
  assert.deepEqual(first, second);
  assert.equal(first.version, 1);
  assert.equal(first.agent, 'mock');
  assert.equal(first.seed, 0);
  assert.deepEqual(first.summary, {
    total: 5,
    passed: 4,
    failed: 1,
    score: 0.8667,
    checksPassed: 10,
    checksTotal: 12,
    turns: 19,
    llmCalls: 19,
    actions: 19,
    errors: 0,
  });
  assert.deepEqual(
    first.tasks.map((t) => `${t.id}:${t.status}`),
    ['wood-01:pass', 'stone-02:pass', 'chat-03:pass', 'tight-04:fail', 'custom-05:pass'],
  );
  // The committed example report must be the exact output of this run.
  const demo = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo-report.json'), 'utf8'));
  assert.deepEqual(demo, first);

  // A different seed changes timings/trace text but not the pass/fail pattern.
  const other = await runBenchmark({ tasks, defaultMaxTurns }, { agent: 'mock', seed: 12345 });
  assert.equal(other.summary.passed, first.summary.passed);
  assert.equal(other.summary.score, first.summary.score);
  assert.notDeepEqual(other.tasks[0].trace, first.tasks[0].trace);
});

test('runBenchmark supports injected custom agents and adapters with run()', async () => {
  const seen = [];
  const custom = async (task, options) => {
    seen.push({ id: task.id, seed: options.seed });
    return runMockAgent(task, options);
  };
  const report = await runBenchmark(TASKS, { agent: custom, seed: 3 });
  assert.equal(report.summary.total, 2);
  assert.equal(report.summary.passed, 1);
  assert.deepEqual(seen, [
    { id: 'wood', seed: 3 },
    { id: 'tight', seed: 3 },
  ]);
  assert.equal(report.tasks[0].seed, 3);

  const asObject = { name: 'custom-obj', run: (task, options) => runMockAgent(task, options) };
  const report2 = await runBenchmark(TASKS, { agent: asObject, seed: 3 });
  assert.equal(report2.agent, 'custom-obj');
  assert.equal(report2.summary.passed, 1);
});

test('runBenchmark resolves agents from deps.agents and labels :variant runs', async () => {
  const report = await runBenchmark(TASKS, {
    agent: 'mock:baseline',
    seed: 0,
    deps: { agents: { mock: (task, options) => runMockAgent(task, options) } },
  });
  assert.equal(report.agent, 'mock:baseline');
  assert.equal(report.summary.passed, 1);
});

test('resolveAgentSpec rejects unknown agents and bad specs', async () => {
  await assert.rejects(() => resolveAgentSpec('nope'), /Unknown agent: "nope"/);
  await assert.rejects(() => resolveAgentSpec(''), /must not be empty/);
  await assert.rejects(() => resolveAgentSpec('x=./does-not-exist.mjs'), /Cannot load agent module/);
  const replay = await resolveAgentSpec('replay');
  assert.equal(replay.name, 'replay');
});

test('invalid tasks become error entries without aborting the run', async () => {
  const tasks = [
    TASKS[0],
    { id: '', goal: 'x', checks: [] },
    { id: 'bad-turns', goal: 'x', maxTurns: 0, checks: [{ type: 'has_item', item: 'x' }] },
    'not-an-object',
  ];
  const report = await runBenchmark(tasks, { agent: 'mock', seed: 0 });
  assert.equal(report.tasks.length, 4);
  assert.equal(report.tasks[0].status, 'pass');
  assert.equal(report.tasks[1].status, 'error');
  assert.match(report.tasks[1].error, /Invalid task: id must be a non-empty string/);
  assert.equal(report.tasks[2].status, 'error');
  assert.match(report.tasks[2].error, /maxTurns must be a positive integer/);
  assert.equal(report.tasks[3].status, 'error');
  assert.match(report.tasks[3].error, /task must be an object/);
  assert.equal(report.summary.passed, 1);
  assert.equal(report.summary.failed, 3);
});

test('duplicate task ids get deterministic #n suffixes', async () => {
  const report = await runBenchmark([TASKS[0], TASKS[0], TASKS[0]], { agent: 'mock', seed: 0 });
  assert.deepEqual(report.tasks.map((t) => t.id), ['wood', 'wood#2', 'wood#3']);
});

test('an unknown agent marks every task as an error entry', async () => {
  const report = await runBenchmark(TASKS, { agent: 'ghost', seed: 0 });
  assert.equal(report.tasks.every((t) => t.status === 'error'), true);
  assert.match(report.tasks[0].error, /Unknown agent: "ghost"/);
  assert.equal(report.summary.passed, 0);
  assert.equal(report.summary.failed, 2);
});

test('runBenchmark throws on empty or malformed task input', async () => {
  await assert.rejects(() => runBenchmark([], { agent: 'mock' }), /non-empty array/);
  await assert.rejects(() => runBenchmark({ tasks: [] }, { agent: 'mock' }), /non-empty array/);
  await assert.rejects(() => runBenchmark('nope', { agent: 'mock' }), /expects a task array/);
});

test('parseTasks accepts arrays and {tasks, defaultMaxTurns}; rejects empty/bad JSON', () => {
  const fromArray = parseTasks(JSON.stringify(TASKS));
  assert.equal(fromArray.tasks.length, 2);
  assert.equal(fromArray.defaultMaxTurns, undefined);
  const fromObject = parseTasks(JSON.stringify({ defaultMaxTurns: 6, tasks: TASKS }));
  assert.equal(fromObject.defaultMaxTurns, 6);
  assert.throws(() => parseTasks('[]'), /task list is empty/);
  assert.throws(() => parseTasks('{oops'), /invalid JSON/);
  assert.throws(() => parseTasks('{"tasks":"x"}'), /expected a JSON array of tasks/);
});

test('readTasksFile reports unreadable files', () => {
  assert.throws(() => readTasksFile(path.join(EXAMPLES, 'missing-tasks.json')), /Cannot read tasks file/);
});

test('replay agent re-checks a recorded trace and truncates events past maxTurns', async () => {
  const demo = readTraceFile(path.join(EXAMPLES, 'demo.trace.jsonl'));
  assert.equal(demo.meta.task, 'wood-01');

  // The demo trace satisfies the wood task at a 8-turn budget.
  const wood = {
    id: 'wood-replay',
    goal: 'Walk to (4, 64, 3), collect 2 oak_log and say "logs collected" in chat.',
    maxTurns: 5,
    checks: [
      { type: 'final_position', x: 4, y: 64, z: 3, tolerance: 0.75 },
      { type: 'has_item', item: 'oak_log', count: 2 },
      { type: 'chat_contains', text: 'logs collected' },
    ],
  };
  const ok = evaluateReplay(wood, demo);
  assert.equal(ok.pass, true);
  assert.equal(ok.passed, 3);

  // With 4 turns the chat action (turn 5) is cut off, so chat_contains fails.
  const truncated = replayForTask({ ...wood, maxTurns: 4 }, demo, 'replay');
  assert.equal(truncated.events.every((e) => e.turn <= 4), true);
  const cut = evaluateReplay({ ...wood, maxTurns: 4 }, demo);
  assert.equal(cut.pass, false);
  assert.equal(cut.results.find((r) => r.type === 'chat_contains').pass, false);
  assert.equal(cut.results.find((r) => r.type === 'final_position').pass, true);

  // Through runBenchmark with the replay agent and a trace object.
  const report = await runBenchmark([wood, { ...wood, id: 'wood-short', maxTurns: 3 }], {
    agent: 'replay',
    trace: demo,
  });
  assert.equal(report.agent, 'replay');
  assert.equal(report.summary.total, 2);
  assert.equal(report.tasks[0].status, 'pass');
  assert.equal(report.tasks[1].status, 'fail');
  // With maxTurns 3, the second move leg (turn 3) is still included but the
  // gather (turn 4) is not; position passes and the other two checks fail.
  assert.equal(report.tasks[1].checksPassed, 1);
  assert.equal(report.tasks[1].trace.meta.task, 'wood-short');
});

test('replay agent on the CLI-style file path works and errors without a trace', async () => {
  const demoPath = path.join(EXAMPLES, 'demo.trace.jsonl');
  const trace = await runReplayAgent({ id: 't', maxTurns: 5 }, { tracePath: demoPath });
  assert.equal(trace.meta.agent, 'replay');
  assert.equal(trace.meta.task, 't');
  assert.ok(trace.events.length > 0);
  await assert.rejects(() => runReplayAgent({ id: 't', maxTurns: 5 }, {}), /requires a recorded trace/);
  assert.throws(() => loadTrace(42), /trace must be a JSONL string/);
  assert.throws(() => loadTrace(path.join(EXAMPLES, 'nope.jsonl')), /Cannot read trace file/);
});

test('formatReport prints one line per task with check failures', async () => {
  const report = await runBenchmark(TASKS, { agent: 'mock', seed: 0 });
  const text = formatReport(report);
  assert.match(text, /Agent Lens report — agent mock, seed 0/);
  assert.match(text, /Tasks: 1\/2 passed \(1 failed\), score 0\.6667/);
  assert.match(text, /\[PASS\] wood/);
  assert.match(text, /\[FAIL\] tight/);
  assert.match(text, /✗ has_item: missing stick: has 0, needs 1/);
});
