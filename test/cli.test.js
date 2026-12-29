import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const __dirname = fileURLToPath(new URL('.', import.meta.url));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../src/cli.js';

const ROOT = path.join(__dirname, '..');
const EXAMPLES = path.join(ROOT, 'examples');

function capture() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    text() {
      return chunks.join('');
    },
  };
}

async function run(argv, options = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = await main(argv, {
    stdout,
    stderr,
    cwd: options.cwd ?? ROOT,
    env: options.env ?? {},
    isTTY: options.isTTY === true,
    deps: options.deps,
  });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}

function tempDir(prefix = 'agent-lens-cli-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('--help, -h and help <command> exit 0 and print usage', async () => {
  for (const args of [['--help'], ['-h'], ['help'], ['help', 'timeline'], ['timeline', '--help']]) {
    const result = await run(args);
    assert.equal(result.code, 0, `args ${args.join(' ')}`);
    assert.match(result.stdout, /agent-lens|Usage:/);
    assert.equal(result.stderr, '');
  }
  const general = await run(['--help']);
  for (const cmd of ['record', 'timeline', 'replay', 'run', 'compare', 'mcp']) {
    assert.match(general.stdout, new RegExp(`agent-lens ${cmd}`));
  }
  const timelineHelp = await run(['help', 'timeline']);
  assert.match(timelineHelp.stdout, /agent-lens timeline - Print a turn-by-turn timeline/);
  assert.match(timelineHelp.stdout, /--json/);
});

test('--version and -v print the package version', async () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const args of [['--version'], ['-v']]) {
    const result = await run(args);
    assert.equal(result.code, 0);
    assert.equal(result.stdout.trim(), pkg.version);
  }
});

test('usage errors exit 2 with a hint on stderr and optional JSON error on stdout', async () => {
  const cases = [
    [[], /Missing command/],
    [['frobnicate'], /Unknown command: 'frobnicate'/],
    [['timeline'], /Missing required argument for 'timeline'/],
    [['timeline', 'a.jsonl', 'extra'], /Unexpected argument: 'extra'/],
    [['timeline', 'a.jsonl', '--bogus'], /Unknown option for 'timeline': --bogus/],
    [['timeline', 'a.jsonl', '--json=1'], /does not take a value/],
    [['record', '--from'], /requires a value/],
    [['record', '--out'], /requires a value/],
    [['replay', 'a.jsonl'], /Missing required option: --out/],
    [['run', 'tasks.json', '--seed', 'abc'], /Invalid seed/],
    [['run', 'tasks.json'], /agent|Missing/],
    [['compare', 'only-one.json'], /Missing required argument/],
    [['mcp', 'extra'], /Unexpected argument: 'extra'/],
    [['--json', 'timeline'], /Unknown option: --json/],
  ];
  for (const [args, pattern] of cases) {
    const result = await run(args);
    assert.equal(result.code, 2, `args ${args.join(' ')}`);
    assert.match(result.stderr, pattern, `args ${args.join(' ')}`);
    assert.match(result.stderr, /agent-lens .*--help/, 'usage errors mention --help');
    assert.equal(result.stdout, '', `no stdout for ${args.join(' ')}`);
  }

  const json = await run(['timeline', '--json']);
  assert.equal(json.code, 2);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /Missing required argument/);
});

test('timeline prints a human-readable timeline and exits 0', async () => {
  const result = await run(['timeline', 'examples/demo.trace.jsonl']);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /Agent Lens timeline\s+agent: demo-agent\s+task: wood-01/);
  assert.match(result.stdout, /Turn 1 .* @ 0ms – 240ms/);
  assert.match(result.stdout, /Turn 5/);
  assert.match(result.stdout, /Totals\s+5 turns, 5 LLM calls, 5 actions, 6 observations, 2 world events, 0 errors/);
  assert.match(result.stdout, /Status\s+no errors/);
  assert.equal(/\u001b\[/.test(result.stdout), false, 'no ANSI codes when stdout is not a TTY');
});

test('timeline colors output on a TTY unless --no-color or NO_COLOR is set', async () => {
  const colored = await run(['timeline', 'examples/demo.trace.jsonl'], { isTTY: true });
  assert.equal(colored.code, 0);
  assert.ok(colored.stdout.includes('\u001b['));
  const noColorFlag = await run(['timeline', 'examples/demo.trace.jsonl', '--no-color'], { isTTY: true });
  assert.equal(noColorFlag.stdout.includes('\u001b['), false);
  const noColorEnv = await run(['timeline', 'examples/demo.trace.jsonl'], { isTTY: true, env: { NO_COLOR: '1' } });
  assert.equal(noColorEnv.stdout.includes('\u001b['), false);
});

test('timeline --json prints pure JSON with timeline fields', async () => {
  const result = await run(['timeline', 'examples/demo.trace.jsonl', '--json']);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.meta.agent, 'demo-agent');
  assert.equal(parsed.turns.length, 5);
  assert.equal(parsed.turns[0].llmCall.model, 'demo-llm');
  assert.equal(parsed.turns[1].actions[0].name, 'move');
  assert.deepEqual(parsed.totals.actionTypes, { chat: 1, dig: 1, move: 3 });
  assert.equal(parsed.totals.errors, 0);
  assert.equal(parsed.status, 'ok');
});

test('timeline exits 1 when the trace contains error events', async () => {
  const dir = tempDir();
  const file = path.join(dir, 'with-error.jsonl');
  const lines = fs.readFileSync(path.join(EXAMPLES, 'demo.trace.jsonl'), 'utf8').trim().split('\n');
  lines.push(JSON.stringify({ t: 1400, kind: 'error', turn: 5, message: 'mob attacked', code: 'E_MOB' }));
  fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
  const result = await run(['timeline', file]);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /ERR\s+mob attacked/);
  assert.match(result.stdout, /Status\s+errors present/);
  const json = await run(['timeline', file, '--json']);
  assert.equal(json.code, 1);
  assert.equal(JSON.parse(json.stdout).status, 'error');
});

test('timeline reports bad traces and missing files with exit 1 and line numbers', async () => {
  const dir = tempDir();
  const bad = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(bad, '{"type":"meta","version":1,"agent":"a","task":"t","startedAt":"2026-01-01T00:00:00Z","seed":1}\n{"t":5,"kind":"nope"}\n', 'utf8');
  const result = await run(['timeline', bad]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /line 2/);
  assert.match(result.stderr, /"nope"/);
  assert.equal(result.stdout, '');

  const json = await run(['timeline', bad, '--json']);
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.line, 2);

  const missing = await run(['timeline', 'does-not-exist.jsonl']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Cannot read trace file/);
});

test('record writes canonical JSONL (missing turns filled, payloads normalized) and --json summary', async () => {
  const dir = tempDir();
  const input = path.join(dir, 'raw.jsonl');
  const out = path.join(dir, 'nested', 'trace.jsonl');
  const raw = [
    JSON.stringify({ type: 'meta', version: 1, agent: 'adapter-bot', task: 'raw-task', startedAt: '2026-02-02T00:00:00.000Z', seed: 4 }),
    JSON.stringify({ t: 0, kind: 'llm_call', model: 'x', prompt: 'go' }),
    JSON.stringify({ t: 10, kind: 'action', action: 'move', args: { x: 1, y: 64, z: 2 } }),
    JSON.stringify({ t: 20, kind: 'observation', observation: 'arrived' }),
    JSON.stringify({ t: 30, kind: 'action', name: 'chat', message: 'hello' }),
    JSON.stringify({ t: 40, kind: 'llm_call', prompt: 'done' }),
  ].join('\n');
  fs.writeFileSync(input, `${raw}\n`, 'utf8');

  const result = await run(['record', '--from', input, '--out', out, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const summary = JSON.parse(result.stdout);
  assert.equal(summary.ok, true);
  assert.equal(summary.events, 5);
  assert.equal(summary.meta.agent, 'adapter-bot');
  assert.equal(summary.counts.llm_call, 2);
  assert.equal(summary.counts.action, 2);

  const lines = fs.readFileSync(out, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 6);
  assert.equal(lines[0].type, 'meta');
  assert.equal(lines[1].turn, 1);
  assert.deepEqual(lines[2], { t: 10, kind: 'action', turn: 1, name: 'move', args: { x: 1, y: 64, z: 2 } });
  assert.deepEqual(lines[3], { t: 20, kind: 'observation', turn: 1, text: 'arrived' });
  assert.deepEqual(lines[4], { t: 30, kind: 'action', turn: 1, name: 'chat', args: { text: 'hello' } });
  assert.equal(lines[5].turn, 2);

  // Re-recording the canonical output is a fixed point.
  const out2 = path.join(dir, 'trace2.jsonl');
  const again = await run(['record', '--from', out, '--out', out2]);
  assert.equal(again.code, 0);
  assert.match(again.stdout, /Recorded 5 events/);
  assert.equal(fs.readFileSync(out, 'utf8'), fs.readFileSync(out2, 'utf8'));

  // Meta overrides via flags work even without a meta line in the input.
  const bare = path.join(dir, 'bare.jsonl');
  fs.writeFileSync(bare, `${JSON.stringify({ t: 0, kind: 'observation', text: 'hi' })}\n`, 'utf8');
  const out3 = path.join(dir, 'trace3.jsonl');
  const override = await run(['record', '--from', bare, '--out', out3, '--agent', 'ov', '--task', 't9', '--seed', '12', '--json']);
  assert.equal(override.code, 0, override.stderr);
  const meta = JSON.parse(fs.readFileSync(out3, 'utf8').trim().split('\n')[0]);
  assert.equal(meta.agent, 'ov');
  assert.equal(meta.task, 't9');
  assert.equal(meta.seed, 12);
});

test('record rejects bad input with exit 1 and never writes the output file', async () => {
  const dir = tempDir();
  const bad = path.join(dir, 'bad.jsonl');
  const out = path.join(dir, 'out.jsonl');
  fs.writeFileSync(
    bad,
    `${JSON.stringify({ type: 'meta', version: 1, agent: 'a', task: 't', startedAt: '2026-01-01T00:00:00Z', seed: 1 })}\n{"t":0,"kind":"action","name":"move","args":{"x":1}}\n`,
    'utf8',
  );
  const result = await run(['record', '--from', bad, '--out', out, '--json']);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.line, 2);
  assert.match(result.stderr, /line 2/);
  assert.equal(fs.existsSync(out), false);

  const missingFrom = await run(['record', '--out', out]);
  assert.equal(missingFrom.code, 2);
  const missingOut = await run(['record', '--from', bad]);
  assert.equal(missingOut.code, 2);
  const unreadable = await run(['record', '--from', path.join(dir, 'nope.jsonl'), '--out', out]);
  assert.equal(unreadable.code, 1);
  assert.match(unreadable.stderr, /Cannot read input file/);
});

test('replay writes a self-contained HTML file and supports --json', async () => {
  const dir = tempDir();
  const out = path.join(dir, 'demo-replay.html');
  const result = await run(['replay', 'examples/demo.trace.jsonl', '--out', out, '--json']);
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.events, 23);
  assert.equal(parsed.out, out);
  assert.ok(parsed.bytes > 5000);
  const html = fs.readFileSync(out, 'utf8');
  assert.equal(/https?:\/\//i.test(html), false, 'no external URLs in replay HTML');
  assert.match(html, /<canvas id="stage"/);
  assert.match(html, /window\.__AGENT_LENS__/);
  assert.match(html, /"task":"wood-01"/);

  const human = await run(['replay', 'examples/demo.trace.jsonl', '--out', path.join(dir, 'b.html')]);
  assert.equal(human.code, 0);
  assert.match(human.stdout, /Replay written to .*b\.html \(.* bytes, 23 events, self-contained\)/);

  const bad = path.join(dir, 'bad.jsonl');
  fs.writeFileSync(bad, '{"oops":1}\n', 'utf8');
  const fail = await run(['replay', bad, '--out', path.join(dir, 'x.html')]);
  assert.equal(fail.code, 1);
  assert.match(fail.stderr, /line 1/);
});

test('run with mock agent reproduces examples/demo-report.json and exits 1 on task failures', async () => {
  const dir = tempDir();
  const out = path.join(dir, 'report.json');
  const result = await run(['run', 'examples/tasks.json', '--agent', 'mock', '--seed', '0', '--out', out]);
  assert.equal(result.code, 1, 'tight-04 fails, so the run exits 1');
  assert.match(result.stdout, /Agent Lens report — agent mock, seed 0/);
  assert.match(result.stdout, /Tasks: 4\/5 passed \(1 failed\), score 0\.8667/);
  assert.match(result.stdout, /\[FAIL\] tight-04/);
  assert.match(result.stdout, /Report written to /);

  const demo = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo-report.json'), 'utf8'));
  const written = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(written, demo);

  const json = await run(['run', 'examples/tasks.json', '--agent', 'mock', '--seed', '0', '--json']);
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.tasksFile, 'examples/tasks.json');
  assert.equal(parsed.summary.passed, 4);
  assert.equal(parsed.tasks[3].id, 'tight-04');
  assert.equal(parsed.tasks[3].status, 'fail');
});

test('run exits 0 when every task passes and supports a custom agent module', async () => {
  const dir = tempDir();
  const tasks = path.join(dir, 'tasks.json');
  fs.writeFileSync(
    tasks,
    JSON.stringify([
      {
        id: 'chat-only',
        goal: 'Say "all good" in chat.',
        maxTurns: 3,
        checks: [{ type: 'chat_contains', text: 'all good' }],
      },
    ]),
    'utf8',
  );
  const result = await run(['run', tasks, '--agent', 'mock', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.summary.passed, 1);

  // Custom adapter module: name=./module.mjs
  const adapter = path.join(dir, 'my-adapter.mjs');
  fs.writeFileSync(
    adapter,
    `export default {
  async run(task) {
    return {
      meta: { type: 'meta', version: 1, agent: 'my-adapter', task: task.id, startedAt: '2026-01-01T00:00:00.000Z', seed: 0 },
      events: [
        { t: 0, kind: 'action', turn: 1, name: 'move', args: { x: 2, y: 64, z: 2 } },
        { t: 5, kind: 'action', turn: 1, name: 'chat', args: { text: 'custom says hi' } },
      ],
    };
  },
};
`,
    'utf8',
  );
  const customTasks = path.join(dir, 'custom-tasks.json');
  fs.writeFileSync(
    customTasks,
    JSON.stringify([
      {
        id: 'custom-1',
        goal: 'Go to (2, 64, 2) and say hi.',
        maxTurns: 2,
        checks: [
          { type: 'final_position', x: 2, y: 64, z: 2 },
          { type: 'chat_contains', text: 'custom says' },
        ],
      },
    ]),
    'utf8',
  );
  const custom = await run(['run', customTasks, `--agent`, `custom-adapter=${adapter}`, '--json']);
  assert.equal(custom.code, 0, custom.stderr);
  const customParsed = JSON.parse(custom.stdout);
  assert.equal(customParsed.agent, 'custom-adapter');
  assert.equal(customParsed.summary.passed, 1);
});

test('run with the replay agent requires --trace and re-checks the recorded trace', async () => {
  const missing = await run(['run', 'examples/tasks.json', '--agent', 'replay']);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /replay agent requires --trace/);

  const result = await run([
    'run',
    'examples/tasks.json',
    '--agent',
    'replay',
    '--trace',
    'examples/demo.trace.jsonl',
    '--json',
  ]);
  assert.equal(result.code, 1, 'demo trace only satisfies wood-01');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.agent, 'replay');
  const byId = Object.fromEntries(parsed.tasks.map((t) => [t.id, t]));
  // The demo trace ends at (4, 64, 3) with 2 oak_log and the chat message.
  assert.equal(byId['wood-01'].status, 'pass');
  assert.equal(byId['wood-01'].trace.meta.task, 'wood-01');
  // Other tasks share the same recorded state, so their position checks fail.
  assert.equal(byId['stone-02'].status, 'fail');
  assert.equal(byId['custom-05'].status, 'fail');
});

test('run error paths: missing file, bad tasks JSON, unknown agent, invalid seed', async () => {
  const missing = await run(['run', 'nope/tasks.json', '--agent', 'mock']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Cannot read tasks file/);

  const dir = tempDir();
  const badJson = path.join(dir, 'bad.json');
  fs.writeFileSync(badJson, '{oops', 'utf8');
  const bad = await run(['run', badJson, '--agent', 'mock']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /invalid JSON/);

  const emptyJson = path.join(dir, 'empty.json');
  fs.writeFileSync(emptyJson, '[]', 'utf8');
  const empty = await run(['run', emptyJson, '--agent', 'mock']);
  assert.equal(empty.code, 1);
  assert.match(empty.stderr, /task list is empty/);

  // Unknown agent: run completes with every task as an error entry (exit 1).
  const unknown = await run(['run', 'examples/tasks.json', '--agent', 'ghost', '--json']);
  assert.equal(unknown.code, 1);
  const parsed = JSON.parse(unknown.stdout);
  assert.equal(parsed.agent, 'ghost');
  assert.ok(parsed.tasks.every((t) => t.status === 'error'));
});

test('run uses injected dependencies (deps.runBenchmark / readTasksFile) instead of core modules', async () => {
  const dir = tempDir();
  const tasksFile = path.join(dir, 'tasks.json');
  fs.writeFileSync(tasksFile, '[]', 'utf8');
  const calls = [];
  const result = await run(['run', tasksFile, '--agent', 'mock', '--json'], {
    deps: {
      readTasksFile: (file) => {
        calls.push(['readTasksFile', file]);
        return { tasks: [{ id: 'x', goal: 'g', checks: [] }], defaultMaxTurns: 4 };
      },
      runBenchmark: async (tasksInput, options) => {
        calls.push(['runBenchmark', tasksInput.tasks.length, options.agent, options.seed]);
        return {
          version: 1,
          agent: 'mock',
          seed: 0,
          summary: { total: 1, passed: 1, failed: 0, score: 1 },
          tasks: [{ id: 'x', status: 'pass', pass: true }],
        };
      },
    },
  });
  assert.equal(result.code, 0);
  assert.deepEqual(calls, [
    ['readTasksFile', tasksFile],
    ['runBenchmark', 1, 'mock', 0],
  ]);
});

test('mcp command delegates to deps.startMcpServer', async () => {
  let called = 0;
  const result = await run(['mcp'], {
    deps: {
      startMcpServer: async () => {
        called += 1;
      },
    },
  });
  assert.equal(result.code, 0);
  assert.equal(called, 1);
  assert.equal(result.stdout, '');
});

test('compare prints human diff, supports --json and --fail-on-regression', async () => {
  const dir = tempDir();
  const baseline = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo-report.json'), 'utf8'));
  // Reference a failing tight-04 task: same report → identical.
  const same = path.join(dir, 'same.json');
  fs.writeFileSync(same, JSON.stringify(baseline), 'utf8');
  const identical = await run(['compare', path.join(EXAMPLES, 'demo-report.json'), same]);
  assert.equal(identical.code, 0);
  assert.match(identical.stdout, /Reports are identical\./);

  // Create a regressed report: flip one passing task to fail.
  const regressed = structuredClone(baseline);
  regressed.tasks[0].pass = false;
  regressed.tasks[0].status = 'fail';
  regressed.tasks[0].checks[0].pass = false;
  regressed.tasks[0].checks[0].message = 'expected position (4, 64, 3), got (0, 64, 0)';
  const regressedPath = path.join(dir, 'regressed.json');
  fs.writeFileSync(regressedPath, JSON.stringify(regressed), 'utf8');

  const human = await run(['compare', path.join(EXAMPLES, 'demo-report.json'), regressedPath]);
  assert.equal(human.code, 0, 'no --fail-on-regression → exit 0');
  assert.match(human.stdout, /Regressions \(pass → fail\):/);
  assert.match(human.stdout, /✗ wood-01/);
  assert.match(human.stdout, /final_position/);

  const failing = await run(['compare', path.join(EXAMPLES, 'demo-report.json'), regressedPath, '--fail-on-regression']);
  assert.equal(failing.code, 1);

  const json = await run(['compare', path.join(EXAMPLES, 'demo-report.json'), regressedPath, '--json']);
  assert.equal(json.code, 0);
  assert.equal(json.stderr, '');
  const diff = JSON.parse(json.stdout);
  assert.equal(diff.ok, true);
  assert.equal(diff.regressions.length, 1);
  assert.equal(diff.regressions[0].id, 'wood-01');
  assert.equal(diff.summary.regressions, 1);

  // Comparing the demo report with the run just produced in an earlier test is
  // identity; comparing against a fail→fail fixed report shows fixes.
  const fixed = structuredClone(baseline);
  fixed.tasks[3].pass = true;
  fixed.tasks[3].status = 'pass';
  fixed.tasks[3].checks = fixed.tasks[3].checks.map((check) => ({ ...check, pass: true }));
  fixed.tasks[3].checksPassed = 3;
  fixed.tasks[3].score = 1;
  fixed.summary.passed = 5;
  fixed.summary.failed = 0;
  fixed.summary.score = 0.9333;
  const fixedPath = path.join(dir, 'fixed.json');
  fs.writeFileSync(fixedPath, JSON.stringify(fixed), 'utf8');
  const fixRun = await run(['compare', path.join(EXAMPLES, 'demo-report.json'), fixedPath, '--json']);
  assert.equal(fixRun.code, 0);
  const fixDiff = JSON.parse(fixRun.stdout);
  assert.equal(fixDiff.fixes.length, 1);
  assert.equal(fixDiff.fixes[0].id, 'tight-04');
});

test('compare error paths exit 1 for unreadable or malformed reports', async () => {
  const dir = tempDir();
  const good = path.join(EXAMPLES, 'demo-report.json');
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{nope', 'utf8');
  const result = await run(['compare', good, bad]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /invalid JSON/);
  const missing = await run(['compare', good, path.join(dir, 'missing.json')], {});
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Cannot read report file/);
  const missingJson = await run(['compare', good, path.join(dir, 'missing.json'), '--json']);
  assert.equal(missingJson.code, 1);
  assert.equal(JSON.parse(missingJson.stdout).ok, false);
});
