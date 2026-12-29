/**
 * Tiny benchmark runner: load a tasks file, run an agent for each task, check
 * its final world state, and build a deterministic report.
 *
 * Agents are looked up by name from `deps.agents` (injectable for tests). Two
 * built-ins ship in v0.1:
 *   mock   — deterministic seeded agent (src/agents/mock.js)
 *   replay — evaluates a recorded trace against each task (src/agents/replay.js)
 *
 * A tasks file is a JSON array of tasks or `{ "tasks": [...] }` (optionally
 * with `defaultMaxTurns`). Each task: { id, goal, maxTurns?, checks: [...] }.
 * Invalid tasks are reported as their own failed entries so one bad task does
 * not abort the whole benchmark; an empty task list is an error.
 */

import fs from 'node:fs';
import { coerceTrace } from './trace.js';
import { runChecks, stateFromEvents } from './checks.js';
import { runMockAgent } from '../agents/mock.js';
import { runReplayAgent } from '../agents/replay.js';

export const REPORT_VERSION = 1;
export const DEFAULT_MAX_TURNS = 8;

const BUILTIN_AGENTS = {
  mock: {
    name: 'mock',
    run(task, options) {
      return runMockAgent(task, { seed: options.seed, agentName: 'mock' });
    },
  },
  replay: {
    name: 'replay',
    async run(task, options) {
      return runReplayAgent(task, {
        trace: options.trace,
        tracePath: options.tracePath,
        agentName: options.agentName ?? 'replay',
      });
    },
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

/** Parse tasks file text. Returns `{ tasks, defaultMaxTurns }`. */
export function parseTasks(text, { source = 'tasks' } = {}) {
  let raw;
  try {
    raw = JSON.parse(String(text).replace(/^\uFEFF/, ''));
  } catch (err) {
    throw new Error(`${source}: invalid JSON (${err.message})`);
  }
  let list;
  let defaultMaxTurns;
  if (Array.isArray(raw)) {
    list = raw;
  } else if (isPlainObject(raw) && Array.isArray(raw.tasks)) {
    list = raw.tasks;
    defaultMaxTurns = raw.defaultMaxTurns;
  } else {
    throw new Error(`${source}: expected a JSON array of tasks or an object with a "tasks" array`);
  }
  if (list.length === 0) throw new Error(`${source}: task list is empty`);
  return { tasks: list, defaultMaxTurns };
}

/** Read and parse a tasks file. */
export function readTasksFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read tasks file "${filePath}": ${err.message}`);
  }
  return parseTasks(text, { source: filePath });
}

/** Resolve the agent implementation: injected dep, builtin name, or module path. */
async function resolveAgent(name, deps) {
  if (isPlainObject(deps.agents) && typeof deps.agents[name] === 'function') {
    return { name, run: deps.agents[name] };
  }
  if (isPlainObject(deps.agents) && deps.agents[name] && typeof deps.agents[name].run === 'function') {
    return { name, run: deps.agents[name].run.bind(deps.agents[name]) };
  }
  if (Object.prototype.hasOwnProperty.call(BUILTIN_AGENTS, name)) return BUILTIN_AGENTS[name];
  if (typeof deps.resolveAgent === 'function') {
    const custom = await deps.resolveAgent(name);
    if (typeof custom === 'function') return { name, run: custom };
    if (custom && typeof custom.run === 'function') return { name, run: custom.run.bind(custom) };
  }
  throw new Error(`Unknown agent: "${name}" (available: ${Object.keys(BUILTIN_AGENTS).join(', ')})`);
}

/** Normalize the `--agent` option: "mock", "replay", "mock:1", or "name=module". */
export async function resolveAgentSpec(spec, deps = {}) {
  if (deps.agent) {
    const custom = deps.agent;
    if (typeof custom === 'function') return { name: spec, run: custom };
    if (typeof custom.run === 'function') return { name: spec, run: custom.run.bind(custom) };
    throw new Error('deps.agent must be a function or { run } object');
  }
  const raw = String(spec ?? 'mock').trim();
  if (raw === '') throw new Error('Agent name must not be empty');
  // "name=./module.js" loads a custom adapter module (default export function or { run }).
  const eq = raw.indexOf('=');
  if (eq > 0) {
    const name = raw.slice(0, eq);
    const modulePath = raw.slice(eq + 1);
    if (modulePath !== '') {
      let mod;
      try {
        // Resolve relative to cwd and convert to a file:// URL so absolute
        // Windows paths (C:\...) import correctly.
        const [{ pathToFileURL }, pathModule] = await Promise.all([
          import('node:url'),
          import('node:path'),
        ]);
        const baseDir = isNonEmptyString(deps.cwd) ? deps.cwd : process.cwd();
        // Only explicit file:/data:/node: URLs bypass path resolution; a
        // Windows drive letter (C:\...) also looks scheme-like, so never treat
        // arbitrary "x:" prefixes as URLs.
        const isUrl = /^(file|data|node):/i.test(modulePath);
        const url = isUrl ? modulePath : pathToFileURL(pathModule.resolve(baseDir, modulePath)).href;
        mod = await import(url);
      } catch (err) {
        throw new Error(`Cannot load agent module "${modulePath}": ${err.message}`);
      }
      const candidate = mod.default ?? mod.agent ?? mod;
      if (typeof candidate === 'function') return { name, run: candidate };
      if (candidate && typeof candidate.run === 'function') {
        return { name, run: candidate.run.bind(candidate) };
      }
      throw new Error(`Agent module "${modulePath}" must export a run(task, options) function`);
    }
  }
  return resolveAgent(raw, deps);
}

function validateTask(raw, index, defaultMaxTurns) {
  const label = `task[${index}]${isPlainObject(raw) && isNonEmptyString(raw.id) ? ` (${raw.id})` : ''}`;
  const errors = [];
  let task = null;
  if (!isPlainObject(raw)) {
    errors.push('task must be an object');
  } else {
    const id = raw.id;
    const goal = raw.goal;
    const checks = raw.checks;
    let maxTurns = raw.maxTurns;
    if (maxTurns === undefined && defaultMaxTurns !== undefined) maxTurns = defaultMaxTurns;
    if (maxTurns === undefined) maxTurns = DEFAULT_MAX_TURNS;
    if (!isNonEmptyString(id)) errors.push('id must be a non-empty string');
    if (typeof goal !== 'string') errors.push('goal must be a string');
    if (!Array.isArray(checks) || checks.length === 0) {
      errors.push('checks must be a non-empty array');
    } else {
      for (let i = 0; i < checks.length; i += 1) {
        const check = checks[i];
        if (!isPlainObject(check)) {
          errors.push(`checks[${i}] must be an object`);
          continue;
        }
        if (!isNonEmptyString(check.type)) errors.push(`checks[${i}].type must be a non-empty string`);
        if (check.type === 'custom') {
          const hasFn = typeof check.judge === 'function' || typeof check.fn === 'function';
          const hasPath = check.path !== undefined && Object.prototype.hasOwnProperty.call(check, 'expect');
          if (!hasFn && !hasPath) {
            errors.push(`checks[${i}] is a custom check without judge/fn or path+expect`);
          }
        }
      }
    }
    if (!(typeof maxTurns === 'number' && Number.isInteger(maxTurns) && maxTurns >= 1)) {
      errors.push('maxTurns must be a positive integer');
    }
    if (errors.length === 0) {
      task = { id, goal, maxTurns, checks };
    }
  }
  return { label, task, errors };
}

function failedEntry(raw, label, errors, seed, agentName) {
  return {
    id: isPlainObject(raw) && isNonEmptyString(raw.id) ? raw.id : label,
    goal: isPlainObject(raw) && typeof raw.goal === 'string' ? raw.goal : '',
    seed,
    agent: agentName,
    status: 'error',
    pass: false,
    turns: 0,
    maxTurns: isPlainObject(raw) ? raw.maxTurns ?? null : null,
    llmCalls: 0,
    actions: 0,
    durationMs: 0,
    errors: errors.map((message) => ({ message })),
    checks: [],
    checksPassed: 0,
    checksTotal: 0,
    score: 0,
    trace: null,
    error: `Invalid task: ${errors.join('; ')}`,
  };
}

function summarizeTrace(trace) {
  const events = trace.events;
  const turns = new Set();
  let llmCalls = 0;
  let actions = 0;
  let errors = 0;
  const kinds = {};
  for (const event of events) {
    kinds[event.kind] = (kinds[event.kind] ?? 0) + 1;
    if (typeof event.turn === 'number') turns.add(event.turn);
    if (event.kind === 'llm_call') llmCalls += 1;
    if (event.kind === 'action') actions += 1;
    if (event.kind === 'error') errors += 1;
  }
  const lastT = events.length > 0 ? events[events.length - 1].t : 0;
  return { turns: turns.size, llmCalls, actions, errors, durationMs: lastT, kinds };
}

function errorMessages(trace) {
  return trace.events
    .filter((event) => event.kind === 'error')
    .map((event) => ({
      t: event.t,
      turn: event.turn ?? null,
      message: event.message,
      ...(event.code !== undefined ? { code: event.code } : {}),
    }));
}

/**
 * Run one task with a resolved agent and evaluate its checks.
 * @param {object} task validated task
 * @param {{ name: string, run: Function }} agent
 * @param {{ seed: number, trace?: any, tracePath?: string }} options
 */
export async function runOneTask(task, agent, options = {}) {
  const seed = Number.isFinite(Number(options.seed)) ? Math.trunc(Number(options.seed)) : 0;
  // All agents receive the same options; agents that do not use recorded
  // traces (mock, custom) simply ignore trace/tracePath.
  const rawTrace = await agent.run(task, {
    seed,
    agentName: agent.name,
    trace: options.trace,
    tracePath: options.tracePath,
  });
  if (rawTrace === undefined || rawTrace === null) {
    throw new Error('agent returned no trace');
  }
  const trace = coerceTrace(rawTrace, { task: task.id });
  const state = stateFromEvents(trace.events);
  const checkResult = runChecks(task.checks, state, { goal: task.goal, meta: trace.meta });
  const summary = summarizeTrace(trace);
  const ratio = checkResult.total > 0 ? checkResult.passed / checkResult.total : 0;
  return {
    id: task.id,
    goal: task.goal,
    seed: trace.meta.seed ?? seed,
    agent: trace.meta.agent ?? agent.name,
    status: checkResult.pass ? 'pass' : 'fail',
    pass: checkResult.pass,
    turns: summary.turns,
    maxTurns: task.maxTurns,
    llmCalls: summary.llmCalls,
    actions: summary.actions,
    durationMs: summary.durationMs,
    errors: errorMessages(trace),
    checks: checkResult.results,
    checksPassed: checkResult.passed,
    checksTotal: checkResult.total,
    score: Math.round(ratio * 10000) / 10000,
    trace: {
      meta: trace.meta,
      events: trace.events,
    },
  };
}

/**
 * Run a benchmark across tasks and build a report.
 * @param {object[] | { tasks: object[], defaultMaxTurns?: number }} tasksInput
 * @param {{
 *   agent?: string,
 *   seed?: number,
 *   trace?: string | { meta: object, events: object[] },
 *   tracePath?: string,
 *   generatedAt?: string | null,
 *   deps?: { agent?: any, agents?: Record<string, any>, resolveAgent?: Function }
 * }} [options]
 * @returns {Promise<object>} report
 */
export async function runBenchmark(tasksInput, options = {}) {
  let list;
  let defaultMaxTurns;
  if (Array.isArray(tasksInput)) {
    list = tasksInput;
  } else if (isPlainObject(tasksInput) && Array.isArray(tasksInput.tasks)) {
    list = tasksInput.tasks;
    defaultMaxTurns = tasksInput.defaultMaxTurns;
  } else {
    throw new Error('runBenchmark expects a task array or { tasks, defaultMaxTurns }');
  }
  if (list.length === 0) throw new Error('tasks must be a non-empty array');

  // `agent` may be a spec string ("mock", "replay", "mock:1", "name=module") or
  // an adapter object/function passed programmatically.
  let agentSpec = options.agent ?? 'mock';
  if (typeof agentSpec !== 'string') {
    if (typeof options.agent === 'function' || typeof options.agent?.run === 'function') {
      agentSpec = isNonEmptyString(options.agent.name) ? options.agent.name : 'custom';
      const baseDeps = isPlainObject(options.deps) ? options.deps : {};
      options = { ...options, deps: { ...baseDeps, agent: options.agent } };
    } else {
      throw new Error('agent must be a name/spec string, a function, or an object with run(task, options)');
    }
  }
  // Strip an optional ":variant" suffix used for labelled A/B runs (mock:0).
  const baseSpec = agentSpec.includes('=') ? agentSpec : agentSpec.split(':')[0];
  const agentNameOnly = baseSpec.includes('=') ? baseSpec.slice(0, baseSpec.indexOf('=')) : baseSpec;
  const deps = isPlainObject(options.deps) ? options.deps : {};
  const seed = Number.isFinite(Number(options.seed)) ? Math.trunc(Number(options.seed)) : 0;
  const generatedAt = options.generatedAt !== undefined ? options.generatedAt : null;

  let agent;
  let agentError = null;
  try {
    agent = await resolveAgentSpec(baseSpec, deps);
    // "name=module" specs run under the label before '='; "name:variant" adds
    // a variant suffix for labelled A/B runs.
    if (agentSpec.includes('=')) {
      agent = { ...agent, name: agentNameOnly };
    } else if (agentSpec.includes(':')) {
      const variant = agentSpec.slice(agentSpec.indexOf(':') + 1);
      if (variant !== '') agent = { ...agent, name: `${agent.name}:${variant}` };
    }
  } catch (err) {
    agentError = err;
    agent = { name: agentNameOnly, run: null };
  }

  const entries = [];
  const occurrences = new Map();

  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const { label, task, errors } = validateTask(raw, i, defaultMaxTurns);

    // Duplicate ids are made unique deterministically: t1, t1#2, t1#3 ...
    const idKey = task ? task.id : label;
    const seen = (occurrences.get(idKey) ?? 0) + 1;
    occurrences.set(idKey, seen);
    if (task && seen > 1) task.id = `${task.id}#${seen}`;

    if (errors.length > 0 || agentError) {
      const failureErrors = agentError ? [`${agentError.message}`] : errors;
      const entry = failedEntry(raw, label, failureErrors, seed, agent.name);
      if (task) entry.id = task.id;
      entries.push(entry);
      continue;
    }
    try {
      const entry = await runOneTask(task, agent, {
        seed,
        trace: options.trace,
        tracePath: options.tracePath,
      });
      entries.push(entry);
    } catch (err) {
      entries.push({
        ...failedEntry(raw, label, [], seed, agent.name),
        id: task.id,
        goal: task.goal,
        maxTurns: task.maxTurns,
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  return buildReport({
    agent: agent.name,
    seed,
    tasksFile: options.tasksFile ?? null,
    traceFile: options.traceFile ?? null,
    generatedAt,
    entries,
  });
}

/** Aggregate per-task entries into the final report shape. */
export function buildReport({ agent, seed, tasksFile = null, traceFile = null, generatedAt = null, entries }) {
  const summary = {
    total: entries.length,
    passed: entries.filter((entry) => entry.pass === true).length,
    failed: entries.filter((entry) => entry.pass !== true).length,
    score: 0,
    checksPassed: 0,
    checksTotal: 0,
    turns: 0,
    llmCalls: 0,
    actions: 0,
    errors: 0,
  };
  let scoreSum = 0;
  for (const entry of entries) {
    scoreSum += entry.score;
    summary.checksPassed += entry.checksPassed;
    summary.checksTotal += entry.checksTotal;
    summary.turns += entry.turns;
    summary.llmCalls += entry.llmCalls;
    summary.actions += entry.actions;
    summary.errors += entry.errors.length;
  }
  summary.score = entries.length > 0 ? Math.round((scoreSum / entries.length) * 10000) / 10000 : 0;

  return {
    version: REPORT_VERSION,
    generatedAt,
    agent,
    seed,
    tasksFile,
    traceFile,
    summary,
    tasks: entries,
  };
}

/** Format a report as a compact human-readable summary. */
export function formatReport(report) {
  const lines = [];
  lines.push(`Agent Lens report — agent ${report.agent}, seed ${report.seed}`);
  lines.push(
    `Tasks: ${report.summary.passed}/${report.summary.total} passed (${report.summary.failed} failed), score ${report.summary.score.toFixed(4)}`,
  );
  lines.push(
    `Totals: ${report.summary.turns} turns, ${report.summary.llmCalls} LLM calls, ${report.summary.actions} actions, ${report.summary.errors} errors`,
  );
  lines.push('');
  for (const task of report.tasks) {
    const mark = task.status === 'pass' ? 'PASS' : task.status === 'error' ? 'ERR ' : 'FAIL';
    const detail =
      task.status === 'error'
        ? task.error
        : `${task.checksPassed}/${task.checksTotal} checks, ${task.turns}/${task.maxTurns ?? '?'} turns, ${task.llmCalls} LLM calls, ${task.actions} actions, ${task.durationMs}ms`;
    lines.push(`  [${mark}] ${task.id}  — ${detail}`);
    if (task.status === 'fail') {
      for (const check of task.checks) {
        if (!check.pass) lines.push(`         ✗ ${check.type}: ${check.message}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
