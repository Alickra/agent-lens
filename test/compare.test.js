import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const __dirname = fileURLToPath(new URL('.', import.meta.url));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  validateReport,
  readReportFile,
  compareReports,
  compareReportFiles,
  formatCompare,
} from '../src/core/compare.js';

function makeReport(tasks, extra = {}) {
  const passed = tasks.filter((t) => t.pass === true).length;
  const scoreSum = tasks.reduce((sum, t) => sum + t.score, 0);
  return {
    version: 1,
    agent: 'mock',
    seed: 0,
    summary: {
      total: tasks.length,
      passed,
      failed: tasks.length - passed,
      score: tasks.length > 0 ? Math.round((scoreSum / tasks.length) * 10000) / 10000 : 0,
    },
    tasks,
    ...extra,
  };
}

function task(id, pass, checks) {
  const passedChecks = checks.filter((c) => c.pass).length;
  return {
    id,
    goal: 'g',
    pass,
    score: Math.round((passedChecks / checks.length) * 10000) / 10000,
    checks,
  };
}

const A = makeReport([
  task('wood', true, [
    { type: 'final_position', pass: true, message: 'at (4, 64, 3)' },
    { type: 'has_item', pass: true, message: 'has 2 × oak_log', details: { item: 'oak_log' } },
  ]),
  task('stone', false, [
    { type: 'final_position', pass: true, message: 'at (-3, 62, 5)' },
    { type: 'has_item', pass: false, message: 'missing cobblestone: has 2, needs 3', details: { item: 'cobblestone' } },
  ]),
  task('chat', false, [{ type: 'chat_contains', pass: false, message: 'no chat message' }]),
  task('only-a', true, [{ type: 'has_item', pass: true, message: 'ok', details: { item: 'coal' } }]),
]);

const B = makeReport([
  task('wood', false, [
    { type: 'final_position', pass: true, message: 'at (4, 64, 3)' },
    { type: 'has_item', pass: false, message: 'missing oak_log: has 1, needs 2', details: { item: 'oak_log' } },
  ]),
  task('stone', true, [
    { type: 'final_position', pass: true, message: 'at (-3, 62, 5)' },
    { type: 'has_item', pass: true, message: 'has 3 × cobblestone', details: { item: 'cobblestone' } },
  ]),
  task('chat', false, [{ type: 'chat_contains', pass: false, message: 'no chat message' }]),
  task('only-b', false, [{ type: 'has_item', pass: false, message: 'missing diamond', details: { item: 'diamond' } }]),
]);

test('validateReport rejects malformed reports with clear messages', () => {
  assert.throws(() => validateReport(null, 'A'), /A: expected a JSON object/);
  assert.throws(() => validateReport({}, 'A'), /A: missing "tasks" array/);
  assert.throws(() => validateReport({ tasks: [null] }, 'A'), /A: tasks\[0\] must be an object/);
  assert.throws(() => validateReport({ tasks: [{ id: '', pass: true, checks: [] }] }, 'A'), /tasks\[0\]\.id must be a non-empty string/);
  assert.throws(
    () => validateReport({ tasks: [{ id: 'x', pass: 'yes', checks: [] }] }, 'A'),
    /tasks\[0\] \(x\) is missing boolean "pass"/,
  );
  assert.throws(
    () => validateReport({ tasks: [{ id: 'x', pass: true }] }, 'A'),
    /tasks\[0\] \(x\) is missing "checks" array/,
  );
});

test('compareReports detects pass→fail regressions, fail→pass fixes and score deltas', () => {
  const diff = compareReports(A, B);
  assert.equal(diff.version, 1);
  assert.deepEqual(diff.summary, {
    total: { before: 4, after: 4, delta: 0 },
    passed: { before: 2, after: 1, delta: -1 },
    failed: { before: 2, after: 3, delta: 1 },
    score: { before: 0.625, after: 0.375, delta: -0.25 },
    regressions: 1,
    fixes: 1,
    added: 1,
    removed: 1,
    changed: 2,
    identical: false,
  });
  assert.equal(diff.regressions.length, 1);
  assert.equal(diff.regressions[0].id, 'wood');
  assert.equal(diff.regressions[0].scoreDelta, -0.5);
  assert.equal(diff.regressions[0].failedChecks.length, 1);
  assert.equal(diff.regressions[0].failedChecks[0].change, 'pass→fail');
  assert.equal(diff.fixes.length, 1);
  assert.equal(diff.fixes[0].id, 'stone');
  assert.equal(diff.fixes[0].scoreDelta, 0.5);
  assert.equal(diff.fixes[0].fixedChecks[0].change, 'fail→pass');

  const byId = Object.fromEntries(diff.tasks.map((t) => [t.id, t]));
  assert.equal(byId.wood.status, 'regressed');
  assert.equal(byId.stone.status, 'fixed');
  assert.equal(byId.chat.status, 'fail');
  assert.equal(byId['only-a'].status, 'removed');
  assert.equal(byId['only-b'].status, 'added');
  assert.deepEqual(byId.wood.checks, [
    {
      index: 1,
      type: 'has_item',
      label: 'has_item(oak_log)',
      from: true,
      to: false,
      change: 'pass→fail',
      before: 'has 2 × oak_log',
      after: 'missing oak_log: has 1, needs 2',
    },
  ]);
  assert.deepEqual(diff.scoreChanges, [
    { id: 'wood', key: 'wood', scoreBefore: 1, scoreAfter: 0.5, scoreDelta: -0.5 },
    { id: 'stone', key: 'stone', scoreBefore: 0.5, scoreAfter: 1, scoreDelta: 0.5 },
  ]);
});

test('compareReports reports score deltas without pass/fail flips', () => {
  const a = makeReport([
    task('p', false, [
      { type: 'has_item', pass: false, message: 'a', details: { item: 'x' } },
      { type: 'has_item', pass: false, message: 'b', details: { item: 'y' } },
    ]),
  ]);
  const b = makeReport([
    task('p', false, [
      { type: 'has_item', pass: true, message: 'a2', details: { item: 'x' } },
      { type: 'has_item', pass: false, message: 'b', details: { item: 'y' } },
    ]),
  ]);
  const diff = compareReports(a, b);
  assert.equal(diff.regressions.length, 0);
  assert.equal(diff.fixes.length, 0);
  assert.equal(diff.summary.changed, 1);
  assert.equal(diff.summary.score.delta, 0.5);
  assert.equal(diff.scoreChanges[0].scoreDelta, 0.5);
  assert.equal(diff.tasks[0].status, 'changed');
  assert.equal(diff.tasks[0].checks[0].change, 'fail→pass');
  // A check message change without a pass flip is reported as 'message'.
  const c = makeReport([
    task('p', false, [
      { type: 'has_item', pass: true, message: 'a3', details: { item: 'x' } },
      { type: 'has_item', pass: false, message: 'b', details: { item: 'y' } },
    ]),
  ]);
  const msgDiff = compareReports(b, c);
  assert.equal(msgDiff.tasks[0].checks[0].change, 'message');
  assert.equal(msgDiff.tasks[0].status, 'fail');
});

test('compareReports marks identical reports as identical', () => {
  const diff = compareReports(A, structuredClone(A));
  assert.equal(diff.summary.identical, true);
  assert.equal(diff.regressions.length, 0);
  assert.equal(diff.fixes.length, 0);
  assert.ok(diff.tasks.every((t) => t.status !== 'regressed' && t.status !== 'fixed'));
  assert.match(formatCompare(diff), /Reports are identical\./);
});

test('compareReports tolerates reports without a summary block', () => {
  const bareA = { agent: 'custom', tasks: [task('t', true, [{ type: 'has_item', pass: true, message: 'ok' }])] };
  const bareB = { agent: 'custom', tasks: [task('t', false, [{ type: 'has_item', pass: false, message: 'no' }])] };
  const diff = compareReports(bareA, bareB);
  assert.equal(diff.summary.total.before, 1);
  assert.equal(diff.summary.passed.before, 1);
  assert.equal(diff.summary.passed.after, 0);
  assert.equal(diff.regressions.length, 1);
  assert.equal(diff.summary.score.before, 1);
  assert.equal(diff.summary.score.after, 0);
});

test('formatCompare renders regressions, fixes, score changes and added/removed tasks', () => {
  const text = formatCompare(compareReports(A, B));
  assert.match(text, /Agent Lens compare — A: mock\s+vs\s+B: mock/);
  assert.match(text, /Pass rate: 2\/4 → 1\/4 \(-1\)/);
  assert.match(text, /Mean score: 0\.6250 → 0\.3750 \(-0\.25\)/);
  assert.match(text, /Regressions \(pass → fail\):/);
  assert.match(text, /✗ wood\s+\(score -0\.5\)/);
  assert.match(text, /- has_item\(oak_log\): has 2 × oak_log → missing oak_log: has 1, needs 2/);
  assert.match(text, /Fixes \(fail → pass\):/);
  assert.match(text, /✓ stone\s+\(score \+0\.5\)/);
  assert.match(text, /Added tasks:/);
  assert.match(text, /\+ only-b\s+\(fail, score 0\)/);
  assert.match(text, /Removed tasks:/);
  assert.match(text, /- only-a/);
});

test('readReportFile and compareReportFiles work on real files and reject bad input', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lens-compare-'));
  const pathA = path.join(dir, 'a.json');
  const pathB = path.join(dir, 'b.json');
  const pathBad = path.join(dir, 'bad.json');
  fs.writeFileSync(pathA, JSON.stringify(A), 'utf8');
  fs.writeFileSync(pathB, JSON.stringify(B), 'utf8');
  fs.writeFileSync(pathBad, '{oops', 'utf8');

  const diff = compareReportFiles(pathA, pathB);
  assert.equal(diff.regressions[0].id, 'wood');
  assert.equal(diff.fixes[0].id, 'stone');
  assert.equal(readReportFile(pathA).agent, 'mock');

  assert.throws(() => compareReportFiles(pathA, pathBad), /invalid JSON/);
  assert.throws(() => readReportFile(path.join(dir, 'missing.json')), /Cannot read report file/);
  const wrongShape = path.join(dir, 'wrong.json');
  fs.writeFileSync(wrongShape, JSON.stringify({ hello: 'world' }), 'utf8');
  assert.throws(() => readReportFile(wrongShape), /missing "tasks" array/);
});

test('end-to-end: compare baseline demo report with a seed-varied rerun and with a truncated run', async () => {
  const { readTasksFile, runBenchmark } = await import('../src/core/runner.js');
  const { tasks, defaultMaxTurns } = readTasksFile(path.join(__dirname, '..', 'examples', 'tasks.json'));
  const baseline = await runBenchmark({ tasks, defaultMaxTurns }, { agent: 'mock', seed: 0 });
  const otherSeed = await runBenchmark({ tasks, defaultMaxTurns }, { agent: 'mock', seed: 99 });
  assert.equal(compareReports(baseline, otherSeed).summary.identical, true);

  // Give the tight task enough turns: it becomes a fail→pass fix.
  const loosened = tasks.map((t) => (t.id === 'tight-04' ? { ...t, maxTurns: 6 } : t));
  const better = await runBenchmark({ tasks: loosened, defaultMaxTurns }, { agent: 'mock', seed: 0 });
  const diff = compareReports(baseline, better);
  assert.equal(diff.fixes.length, 1);
  assert.equal(diff.fixes[0].id, 'tight-04');
  assert.equal(diff.regressions.length, 0);
  assert.equal(diff.summary.passed.delta, 1);
  assert.ok(diff.summary.score.delta > 0);
});
