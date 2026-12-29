/**
 * Agent Lens CLI: hand-written argument parsing, human/JSON output, exit codes.
 *
 * Commands:
 *   agent-lens record   --from <script.jsonl> --out <trace.jsonl> [--agent name] [--task id] [--seed n] [--json]
 *   agent-lens timeline <trace.jsonl> [--json] [--no-color]
 *   agent-lens replay   <trace.jsonl> --out <replay.html> [--json]
 *   agent-lens run      <tasks.json> --agent <mock|replay|...> [--out <report.json>] [--seed n] [--trace <file>] [--json]
 *   agent-lens compare  <report-a.json> <report-b.json> [--json]
 *   agent-lens mcp
 *   agent-lens --help | -h | --version | -v
 *
 * Exit codes: 0 success, 1 bad trace / failed benchmark / regression found /
 * invalid input, 2 usage error. With `--json`, stdout receives only JSON;
 * diagnostics and errors go to stderr.
 *
 * `main(argv, { stdout, stderr, cwd, env, isTTY, deps })` is injectable for
 * tests; `deps` may override `readTraceFile`, `buildTimeline`, `formatTimeline`,
 * `writeReplayFile`, `runBenchmark`, `readTasksFile`, `compareReportFiles`,
 * `startMcpServer`, `formatReport`, `formatCompare`.
 */

import fs from 'node:fs';
import path from 'node:path';

const FALLBACK_VERSION = '0.0.0';

/** @typedef {'value'|'bool'} OptionKind */

/** @type {Record<string, Record<string, OptionKind>>} */
const COMMAND_OPTIONS = {
  record: { from: 'value', out: 'value', agent: 'value', task: 'value', seed: 'value', json: 'bool' },
  timeline: { json: 'bool', 'no-color': 'bool' },
  replay: { out: 'value', json: 'bool' },
  run: { agent: 'value', out: 'value', seed: 'value', trace: 'value', json: 'bool' },
  compare: { json: 'bool', 'fail-on-regression': 'bool' },
  mcp: {},
};

/** Commands taking N positional arguments (min..max). */
const POSITIONALS = {
  record: { min: 0, max: 0, usage: 'record --from <script.jsonl> --out <trace.jsonl>' },
  timeline: { min: 1, max: 1, usage: 'timeline <trace.jsonl>' },
  replay: { min: 1, max: 1, usage: 'replay <trace.jsonl> --out <replay.html>' },
  run: { min: 1, max: 1, usage: 'run <tasks.json> --agent <mock|replay|...>' },
  compare: { min: 2, max: 2, usage: 'compare <report-a.json> <report-b.json>' },
  mcp: { min: 0, max: 0, usage: 'mcp' },
};

class UsageError extends Error {
  /**
   * @param {string} message
   * @param {string} [hint]
   */
  constructor(message, hint = "Run 'agent-lens --help' for usage.") {
    super(message);
    this.name = 'UsageError';
    this.hint = hint;
  }
}

function hintFor(command) {
  return `Run 'agent-lens ${command} --help' for usage.`;
}

let cachedVersion = null;

function readVersion() {
  if (cachedVersion !== null) return cachedVersion;
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const version = JSON.parse(raw)?.version;
    cachedVersion = typeof version === 'string' && version.length > 0 ? version : FALLBACK_VERSION;
  } catch {
    cachedVersion = FALLBACK_VERSION;
  }
  return cachedVersion;
}

function parseCli(argv) {
  const version = readVersion();
  if (argv.length === 0) throw new UsageError('Missing command.');

  const first = argv[0];
  if (first === '-h' || first === '--help') return { kind: 'help', text: generalHelp(version) };
  if (first === '-v' || first === '--version') return { kind: 'version', text: version };
  if (first === 'help') {
    const target = argv[1];
    if (!target || target === '-h' || target === '--help') {
      return { kind: 'help', text: generalHelp(version) };
    }
    if (Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, target)) {
      return { kind: 'help', text: commandHelp(target, version) };
    }
    throw new UsageError(`Unknown command: '${target}'.`);
  }
  if (first.startsWith('-')) throw new UsageError(`Unknown option: ${first}.`);
  if (!Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, first)) {
    throw new UsageError(`Unknown command: '${first}'.`);
  }

  const command = first;
  const spec = COMMAND_OPTIONS[command];
  const hint = hintFor(command);
  /** @type {Record<string, string | true>} */
  const values = {};
  /** @type {string[]} */
  const positionals = [];
  let endOfOptions = false;

  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (endOfOptions) {
      positionals.push(token);
      continue;
    }
    if (token === '--') {
      endOfOptions = true;
      continue;
    }
    if (token === '-h' || token === '--help') {
      return { kind: 'help', text: commandHelp(command, version) };
    }
    if (token === '-v' || token === '--version') return { kind: 'version', text: version };
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const name = eq === -1 ? token.slice(2) : token.slice(2, eq);
      const inline = eq === -1 ? undefined : token.slice(eq + 1);
      const kind = Object.prototype.hasOwnProperty.call(spec, name) ? spec[name] : null;
      if (!kind) throw new UsageError(`Unknown option for '${command}': --${name}.`, hint);
      if (kind === 'bool') {
        if (inline !== undefined) throw new UsageError(`Option --${name} does not take a value.`, hint);
        values[name] = true;
      } else {
        let value;
        if (inline !== undefined) value = inline;
        else {
          const next = argv[i + 1];
          if (next === undefined || (next.length > 1 && next.startsWith('-'))) {
            throw new UsageError(`Option --${name} requires a value.`, hint);
          }
          value = next;
          i += 1;
        }
        if (value === '') throw new UsageError(`Option --${name} requires a non-empty value.`, hint);
        values[name] = value;
      }
      continue;
    }
    if (token.length > 1 && token.startsWith('-')) {
      throw new UsageError(`Unknown option for '${command}': ${token}.`, hint);
    }
    positionals.push(token);
  }

  const posSpec = POSITIONALS[command];
  if (positionals.length < posSpec.min) {
    throw new UsageError(
      posSpec.min === 1
        ? `Missing required argument for '${command}'.`
        : `Missing required arguments for '${command}'.`,
      hint,
    );
  }
  if (positionals.length > posSpec.max) {
    throw new UsageError(`Unexpected argument: '${positionals[posSpec.max]}'.`, hint);
  }

  let seed = 0;
  if (values.seed !== undefined) {
    const n = Number(values.seed);
    if (!Number.isFinite(n) || !Number.isInteger(n)) {
      throw new UsageError(`Invalid seed: '${values.seed}' (expected an integer).`, hint);
    }
    seed = n;
  }

  const out = values.out !== undefined ? String(values.out) : null;
  if (out !== null && out.trim() === '') {
    throw new UsageError('Option --out requires a non-empty file path.', hint);
  }

  return {
    kind: 'run',
    command,
    positionals,
    values,
    json: values.json === true,
    seed,
    out,
    failOnRegression: values['fail-on-regression'] === true,
    version,
  };
}

/**
 * Run the Agent Lens CLI.
 * @param {string[]} argv arguments after the binary name (process.argv.slice(2))
 * @param {{ stdout?: NodeJS.WritableStream, stderr?: NodeJS.WritableStream, cwd?: string, env?: NodeJS.ProcessEnv, isTTY?: boolean, deps?: Record<string, any> }} [io]
 * @returns {Promise<number>} exit code
 */
export async function main(argv = [], io = {}) {
  const args = Array.isArray(argv) ? argv.slice() : [];
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const cwd = io?.cwd ?? process.cwd();
  const env = io?.env ?? process.env;
  const isTTY = io?.isTTY !== undefined ? io.isTTY === true : stdout?.isTTY === true;
  const deps = io?.deps ?? {};
  const ctx = { stdout, stderr, cwd, env, isTTY, deps };
  // Only treat --json as a request for a JSON error payload when the first
  // token is a command that accepts it (e.g. `--json timeline` is an unknown
  // option at the top level and stays plain text).
  const firstToken = typeof args[0] === 'string' ? args[0] : '';
  const commandAcceptsJson =
    Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS, firstToken) &&
    Object.prototype.hasOwnProperty.call(COMMAND_OPTIONS[firstToken], 'json');
  const jsonRequested = commandAcceptsJson && args.includes('--json');

  try {
    const parsed = parseCli(args);
    if (parsed.kind === 'help') {
      stdout.write(ensureNewline(parsed.text));
      return 0;
    }
    if (parsed.kind === 'version') {
      stdout.write(`${parsed.text}\n`);
      return 0;
    }
    switch (parsed.command) {
      case 'record':
        return await runRecord(parsed, ctx);
      case 'timeline':
        return await runTimeline(parsed, ctx);
      case 'replay':
        return await runReplay(parsed, ctx);
      case 'run':
        return await runBenchmarkCommand(parsed, ctx);
      case 'compare':
        return await runCompare(parsed, ctx);
      case 'mcp':
        return await runMcp(parsed, ctx);
      default:
        throw new UsageError(`Unknown command: '${parsed.command}'.`);
    }
  } catch (err) {
    const message = err && typeof err.message === 'string' ? err.message : String(err);
    if (err instanceof UsageError) {
      stderr.write(`Error: ${message}\n${err.hint}\n`);
      if (jsonRequested) writeJson(stdout, { ok: false, error: message });
      return 2;
    }
    stderr.write(`Error: ${message}\n`);
    if (jsonRequested) writeJson(stdout, { ok: false, error: message, ...(err?.line ? { line: err.line } : {}) });
    return 1;
  }
}

/* ------------------------------------------------------------------ */
/* Command handlers                                                    */
/* ------------------------------------------------------------------ */

function resolveInput(ctx, filePath) {
  return path.resolve(ctx.cwd, filePath);
}

async function runRecord(parsed, ctx) {
  const fromArg = parsed.values.from;
  const outArg = parsed.values.out;
  if (typeof fromArg !== 'string' || fromArg.trim() === '') {
    throw new UsageError('Missing required option: --from <script.jsonl>.', hintFor('record'));
  }
  if (typeof outArg !== 'string' || outArg.trim() === '') {
    throw new UsageError('Missing required option: --out <trace.jsonl>.', hintFor('record'));
  }
  const { coerceTrace, stringifyTrace } = ctx.deps.trace ?? (await import('./core/trace.js'));
  const fromAbs = resolveInput(ctx, fromArg);
  let text;
  try {
    text = fs.readFileSync(fromAbs, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read input file "${fromArg}": ${err.message}`);
  }
  const overrides = {};
  if (typeof parsed.values.agent === 'string') overrides.agent = parsed.values.agent;
  if (typeof parsed.values.task === 'string') overrides.task = parsed.values.task;
  if (parsed.values.seed !== undefined) overrides.seed = parsed.seed;
  let trace;
  try {
    trace = coerceTrace(text, overrides);
  } catch (err) {
    const wrapped = new Error(
      `Invalid trace input (${fromArg}): ${err && err.message ? err.message : String(err)}`,
    );
    if (err && err.line !== undefined && err.line !== null) wrapped.line = err.line;
    throw wrapped;
  }
  const outText = stringifyTrace(trace);
  const outAbs = resolveInput(ctx, outArg);
  fs.mkdirSync(path.dirname(outAbs), { recursive: true });
  fs.writeFileSync(outAbs, outText, 'utf8');

  const counts = {};
  for (const event of trace.events) counts[event.kind] = (counts[event.kind] ?? 0) + 1;
  if (parsed.json) {
    writeJson(ctx.stdout, {
      ok: true,
      from: fromAbs,
      out: outAbs,
      meta: trace.meta,
      events: trace.events.length,
      counts,
    });
  } else {
    const parts = Object.keys(counts)
      .sort()
      .map((kind) => `${counts[kind]} ${kind}`);
    ctx.stdout.write(
      `Recorded ${trace.events.length} event${trace.events.length === 1 ? '' : 's'} from ${fromArg} → ${outArg}\n`,
    );
    if (parts.length > 0) ctx.stdout.write(`  ${parts.join(', ')}\n`);
    ctx.stdout.write(`  meta: agent=${trace.meta.agent}, task=${trace.meta.task}, seed=${trace.meta.seed}\n`);
  }
  return 0;
}

async function runTimeline(parsed, ctx) {
  const traceArg = parsed.positionals[0];
  const traceAbs = resolveInput(ctx, traceArg);
  const readTraceFile = ctx.deps.readTraceFile ?? (await import('./core/trace.js')).readTraceFile;
  const trace = await readTraceFile(traceAbs);
  const buildTimeline = ctx.deps.buildTimeline ?? (await import('./core/timeline.js')).buildTimeline;
  const timeline = buildTimeline(trace);
  if (parsed.json) {
    writeJson(ctx.stdout, { ok: true, file: traceAbs, ...timeline });
  } else {
    const formatTimeline = ctx.deps.formatTimeline ?? (await import('./core/timeline.js')).formatTimeline;
    const color = shouldUseColor(ctx) && parsed.values['no-color'] !== true;
    ctx.stdout.write(ensureNewline(formatTimeline(timeline, { color })));
  }
  return timeline.status === 'error' ? 1 : 0;
}

async function runReplay(parsed, ctx) {
  const traceArg = parsed.positionals[0];
  if (typeof parsed.values.out !== 'string' || parsed.values.out.trim() === '') {
    throw new UsageError("Missing required option: --out <replay.html>.", hintFor('replay'));
  }
  const traceAbs = resolveInput(ctx, traceArg);
  const outAbs = resolveInput(ctx, parsed.values.out);
  const readTraceFile = ctx.deps.readTraceFile ?? (await import('./core/trace.js')).readTraceFile;
  const trace = await readTraceFile(traceAbs);
  const writeReplayFile = ctx.deps.writeReplayFile ?? (await import('./core/replay.js')).writeReplayFile;
  const result = await writeReplayFile(trace, outAbs);
  if (parsed.json) {
    writeJson(ctx.stdout, {
      ok: true,
      trace: traceAbs,
      out: result.outPath,
      bytes: result.bytes,
      events: result.events,
    });
  } else {
    ctx.stdout.write(
      `Replay written to ${result.outPath} (${result.bytes} bytes, ${result.events} events, self-contained)\n`,
    );
    ctx.stdout.write('Open it in any browser — works offline from file://.\n');
  }
  return 0;
}

async function runBenchmarkCommand(parsed, ctx) {
  const tasksArg = parsed.positionals[0];
  if (typeof parsed.values.agent !== 'string' || parsed.values.agent.trim() === '') {
    throw new UsageError('Missing required option: --agent <mock|replay|name=module>.', hintFor('run'));
  }
  const agent = parsed.values.agent;
  const needsTrace = agent === 'replay' || agent.startsWith('replay:') || agent.startsWith('replay=');
  const traceArg = typeof parsed.values.trace === 'string' ? parsed.values.trace : null;
  if (needsTrace && traceArg === null) {
    throw new UsageError("The replay agent requires --trace <trace.jsonl>.", hintFor('run'));
  }
  const tasksAbs = resolveInput(ctx, tasksArg);
  const readTasksFile = ctx.deps.readTasksFile ?? (await import('./core/runner.js')).readTasksFile;
  const { tasks, defaultMaxTurns } = await readTasksFile(tasksAbs);
  const runBenchmark = ctx.deps.runBenchmark ?? (await import('./core/runner.js')).runBenchmark;
  let trace;
  let traceAbs = null;
  if (traceArg !== null) {
    traceAbs = resolveInput(ctx, traceArg);
    const readTraceFile = ctx.deps.readTraceFile ?? (await import('./core/trace.js')).readTraceFile;
    trace = await readTraceFile(traceAbs);
  }
  const report = await runBenchmark(
    { tasks, defaultMaxTurns },
    {
      agent,
      seed: parsed.seed,
      trace,
      tracePath: traceAbs,
      traceFile: traceArg,
      tasksFile: tasksArg,
      generatedAt: null,
      deps: { cwd: ctx.cwd, ...(ctx.deps.runnerDeps ?? {}) },
    },
  );
  if (!report || typeof report !== 'object' || !Array.isArray(report.tasks)) {
    throw new Error('runBenchmark returned no report');
  }
  let outAbs = null;
  if (parsed.out !== null) {
    outAbs = resolveInput(ctx, parsed.out);
    fs.mkdirSync(path.dirname(outAbs), { recursive: true });
    fs.writeFileSync(outAbs, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (parsed.json) {
    writeJson(ctx.stdout, outAbs === null ? report : { ...report, out: outAbs });
  } else {
    const formatReport = ctx.deps.formatReport ?? (await import('./core/runner.js')).formatReport;
    ctx.stdout.write(ensureNewline(formatReport(report)));
    if (outAbs !== null) ctx.stdout.write(`Report written to ${outAbs}\n`);
  }
  return report.summary.failed > 0 ? 1 : 0;
}

async function runCompare(parsed, ctx) {
  const [pathAArg, pathBArg] = parsed.positionals;
  const pathAAbs = resolveInput(ctx, pathAArg);
  const pathBAbs = resolveInput(ctx, pathBArg);
  const compareReportFiles = ctx.deps.compareReportFiles ?? (await import('./core/compare.js')).compareReportFiles;
  const diff = compareReportFiles(pathAAbs, pathBAbs);
  if (parsed.json) {
    writeJson(ctx.stdout, { ok: true, ...diff });
  } else {
    const formatCompare = ctx.deps.formatCompare ?? (await import('./core/compare.js')).formatCompare;
    ctx.stdout.write(ensureNewline(formatCompare(diff)));
  }
  if (parsed.failOnRegression && diff.regressions.length > 0) return 1;
  return 0;
}

async function runMcp(_parsed, ctx) {
  const startMcpServer = ctx.deps.startMcpServer ?? (await import('./mcp/server.js')).startMcpServer;
  await startMcpServer();
  return 0;
}

/* ------------------------------------------------------------------ */
/* Utilities                                                           */
/* ------------------------------------------------------------------ */

function ensureNewline(text) {
  const value = String(text);
  return value.endsWith('\n') ? value : `${value}\n`;
}

function writeJson(stream, value) {
  const text = JSON.stringify(value === undefined ? null : value, null, 2);
  stream.write(`${text}\n`);
}

function shouldUseColor(ctx) {
  if (ctx.isTTY !== true) return false;
  const noColor = ctx.env?.NO_COLOR;
  return !(typeof noColor === 'string' && noColor !== '');
}

function padRight(text, width) {
  return String(text).padEnd(width, ' ');
}

/* ------------------------------------------------------------------ */
/* Help text                                                           */
/* ------------------------------------------------------------------ */

function generalHelp(version) {
  return `agent-lens ${version} - trace recorder, replayer and tiny regression benchmark for LLM Minecraft agents

Usage:
  agent-lens record --from <script.jsonl> --out <trace.jsonl> [--agent <name>] [--task <id>] [--seed <n>] [--json]
  agent-lens timeline <trace.jsonl> [--json]
  agent-lens replay <trace.jsonl> --out <replay.html> [--json]
  agent-lens run <tasks.json> --agent <mock|replay|name=module> [--out <report.json>] [--seed <n>] [--trace <trace.jsonl>] [--json]
  agent-lens compare <report-a.json> <report-b.json> [--json] [--fail-on-regression]
  agent-lens mcp
  agent-lens --help | -h
  agent-lens --version | -v

Commands:
  record    Validate and normalize an adapter event stream into trace.jsonl
  timeline  Print a turn-by-turn timeline (durations, actions, observations, errors)
  replay    Build a self-contained single-file HTML replay (canvas + embedded trace, no network)
  run       Run a benchmark over tasks.json with an agent (mock is deterministic, replay re-checks a trace)
  compare   Diff two report.json files: pass→fail, fail→pass, score deltas
  mcp       Start the stdio MCP server (newline-delimited JSON-RPC 2.0)

Options:
  --from <file>            record: adapter event stream (JSONL) to ingest
  --out <file>             record: trace output; replay: HTML output; run: report output
  --agent <name>           run: required; mock | replay | <name>=./module.js
  --seed <n>               record/run: integer seed (default: 0)
  --task <id>              record: override meta.task
  --trace <file>           run: recorded trace for the replay agent
  --json                   Print pure JSON to stdout (diagnostics go to stderr)
  --fail-on-regression     compare: exit 1 when any task went pass → fail
  -h, --help               Show help
  -v, --version            Show version

Exit codes: 0 success, 1 bad trace / failed benchmark / regression found, 2 usage error.
`;
}

const COMMAND_HELP = {
  record: {
    summary: 'Validate and normalize an adapter event stream into a canonical trace.jsonl.',
    usage: 'agent-lens record --from <script.jsonl> --out <trace.jsonl> [--agent <name>] [--task <id>] [--seed <n>] [--json]',
    options: [
      ['--from <file>', 'Input JSONL: a meta line (or --agent/--task/--seed) followed by events'],
      ['--out <file>', 'Where to write the canonical trace.jsonl'],
      ['--agent <name>', 'Override meta.agent'],
      ['--task <id>', 'Override meta.task'],
      ['--seed <n>', 'Override meta.seed'],
      ['--json', 'Print the normalized trace summary as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Strict validation: bad JSON, wrong kinds, decreasing timestamps and malformed payloads fail with "line N: ...".'],
  },
  timeline: {
    summary: 'Print a turn-by-turn timeline of a trace.',
    usage: 'agent-lens timeline <trace.jsonl> [--json]',
    options: [
      ['--json', 'Print the timeline object as pure JSON'],
      ['--no-color', 'Disable ANSI colors even on a TTY'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 1 when the trace contains error events, else 0.'],
  },
  replay: {
    summary: 'Build a self-contained HTML replay (canvas grid, embedded trace, zero external requests).',
    usage: 'agent-lens replay <trace.jsonl> --out <replay.html> [--json]',
    options: [
      ['--out <file>', 'Output HTML file (required)'],
      ['--json', 'Print the result as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['The HTML inlines its JS/CSS and trace JSON; it opens offline from file://.'],
  },
  run: {
    summary: 'Run a benchmark over tasks.json with an agent and emit a report.',
    usage: 'agent-lens run <tasks.json> --agent <mock|replay|name=module> [--out <report.json>] [--seed <n>] [--trace <trace.jsonl>] [--json]',
    options: [
      ['--agent <name>', 'mock (deterministic), replay (re-check a recorded trace), or name=./adapter.js'],
      ['--out <file>', 'Write the JSON report to <file>'],
      ['--seed <n>', 'Seed for deterministic agents (default: 0)'],
      ['--trace <file>', 'Recorded trace for the replay agent'],
      ['--json', 'Print the report as pure JSON'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Exit code: 0 when every task passes, 1 when any task fails or errors, 2 on usage errors.'],
  },
  compare: {
    summary: 'Diff two report.json files: pass→fail, fail→pass, score deltas.',
    usage: 'agent-lens compare <report-a.json> <report-b.json> [--json] [--fail-on-regression]',
    options: [
      ['--json', 'Print the diff as pure JSON'],
      ['--fail-on-regression', 'Exit 1 when any task went pass → fail'],
      ['-h, --help', 'Show this help'],
    ],
    notes: ['Without --fail-on-regression the exit code is 0 whenever both reports are valid.'],
  },
  mcp: {
    summary: 'Start the Agent Lens stdio MCP server (newline-delimited JSON-RPC 2.0).',
    usage: 'agent-lens mcp',
    options: [['-h, --help', 'Show this help']],
    notes: [
      'Tools: agentlens_timeline, agentlens_compare, agentlens_run (agent:"mock").',
      'stdout carries JSON-RPC messages only; logs go to stderr.',
    ],
  },
};

function commandHelp(command, version) {
  const info = COMMAND_HELP[command];
  const optionWidth = Math.max(...info.options.map(([flag]) => flag.length));
  const lines = [
    `agent-lens ${command} - ${info.summary}`,
    '',
    'Usage:',
    `  ${info.usage}`,
    '',
    'Options:',
    ...info.options.map(([flag, desc]) => `  ${padRight(flag, optionWidth)}  ${desc}`),
  ];
  if (info.notes && info.notes.length > 0) {
    lines.push('', 'Notes:', ...info.notes.map((note) => `  ${note}`));
  }
  lines.push('', `agent-lens ${version}`, '');
  return lines.join('\n');
}
