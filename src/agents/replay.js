/**
 * Replay agent: evaluate a recorded trace against a task's checks.
 *
 * Unlike the mock agent it does not generate behaviour — it reads a trace
 * produced earlier (by an adapter or by the mock agent) and re-checks it
 * against each task in a benchmark. Events with `turn > maxTurns` are
 * ignored, so a recorded solution can be tested against tighter turn budgets.
 *
 * In v0.1 one recorded trace is replayed against every task in the run
 * (`agent-lens run tasks.json --agent replay --trace demo.trace.jsonl`).
 */

import fs from 'node:fs';
import { coerceTrace } from '../core/trace.js';
import { runChecks, stateFromEvents } from '../core/checks.js';

/** Load a trace from a path, JSONL text, or `{ meta, events }` object. */
export function loadTrace(trace) {
  if (trace === undefined || trace === null) {
    throw new Error('replay agent requires a recorded trace (--trace <trace.jsonl>)');
  }
  if (typeof trace === 'string' && trace.includes('\n')) {
    return coerceTrace(trace);
  }
  if (typeof trace === 'string') {
    // A path given programmatically; file errors get a clear message.
    let text;
    try {
      text = fs.readFileSync(trace, 'utf8');
    } catch (err) {
      throw new Error(`Cannot read trace file "${trace}": ${err.message}`);
    }
    return coerceTrace(text);
  }
  return coerceTrace(trace);
}

/**
 * Build the trace the replay agent contributes for a task: recorded events
 * truncated to `task.maxTurns`, with meta re-labelled for this task.
 * @param {{ id?: string, maxTurns?: number }} task
 * @param {{ meta: object, events: object[] }} loaded
 * @param {string} agentName
 */
export function replayForTask(task, loaded, agentName = 'replay') {
  const maxTurns = Number.isInteger(task?.maxTurns) ? task.maxTurns : Infinity;
  const events = loaded.events.filter((event) => (event.turn ?? 1) <= maxTurns);
  return {
    meta: {
      type: 'meta',
      version: 1,
      agent: agentName,
      task: typeof task?.id === 'string' && task.id !== '' ? task.id : loaded.meta.task,
      startedAt: loaded.meta.startedAt,
      seed: loaded.meta.seed,
    },
    events,
  };
}

/**
 * Replay a recorded trace for one task and return its trace (the runner then
 * applies checks to the resulting world state).
 * @param {{ id?: string, maxTurns?: number }} task
 * @param {{ trace?: string | { meta: object, events: object[] }, tracePath?: string, agentName?: string }} [options]
 */
export async function runReplayAgent(task, options = {}) {
  const loaded = options.trace !== undefined ? loadTrace(options.trace) : loadTrace(options.tracePath);
  return replayForTask(task, loaded, options.agentName ?? 'replay');
}

/**
 * Convenience helper: replay directly and evaluate the task checks.
 * @param {{ id?: string, goal?: string, maxTurns?: number, checks?: object[] }} task
 * @param {string | { meta: object, events: object[] }} trace
 */
export function evaluateReplay(task, trace) {
  const loaded = loadTrace(trace);
  const replayed = replayForTask(task, loaded, 'replay');
  const state = stateFromEvents(replayed.events);
  return runChecks(task?.checks ?? [], state, { goal: task?.goal ?? null, meta: replayed.meta });
}

export const replayAgentCapabilities = {
  record: false,
  replay: true,
  benchmark: true,
  deterministic: true,
};

export default { run: runReplayAgent, capabilities: replayAgentCapabilities };
