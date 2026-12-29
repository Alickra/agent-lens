/**
 * Deterministic mock agent for the Agent Lens benchmark.
 *
 * It is a pure function of `(task, seed)`: it reads the task's goal and checks
 * with cheap keyword heuristics (no LLM, no network, no clock, no Math.random)
 * and emits a fixed trace. The same seed always produces the identical trace
 * and therefore the identical report.
 *
 * Goal heuristics:
 *   target position  — a coordinate triple `(x, y, z)` or `x=.. y=.. z=..`,
 *                      falling back to a `final_position` check (else 0, 64, 0)
 *   item to gather   — a `has_item` check, else a gather verb followed by a
 *                      count and an item (`Chop 2 oak_log`), else a known item
 *                      word mentioned in the goal
 *   chat message     — text inside double/single quotes, else after `say` /
 *                      `tell`, else a `chat_contains` check
 *
 * Turn plan:
 *   - Turn 1 (when maxTurns >= 2): survey — one LLM call, a move to a spot
 *     near the target, and an observation. Costs one turn so tight budgets
 *     leave fewer steps for the actual goal.
 *   - Remaining turns: one step per turn, one LLM call per turn, in order:
 *       move x2   when the remaining budget (after survey) is >= 4 turns
 *       move x1   otherwise
 *       gather    one turn per 2 items (2 items gathered per turn)
 *       chat      one turn
 *     Steps that do not fit in `maxTurns` are skipped, so their checks fail
 *     deterministically. The mock never emits `place`: placing consumes a
 *     gathered item and would undo a `has_item` check; replay coverage for
 *     `place` lives in the unit tests and hand-written traces.
 *
 * Seed effects (same seed => identical trace/report):
 *   - start position jitter, LLM latency (50–150 ms), action durations
 *     (80–260 ms). Pass/fail outcomes never depend on the seed.
 */

import { runChecks, stateFromEvents } from '../core/checks.js';

export const MOCK_MODEL = 'mock-llm';
export const MOCK_STARTED_AT = '2026-01-01T00:00:00.000Z';
const MAX_TURNS_LIMIT = 50;
const ITEMS_PER_GATHER_TURN = 2;
const VERB_ITEM_STOPWORDS = new Set([
  'a',
  'an',
  'the',
  'some',
  'any',
  'up',
  'down',
  'at',
  'to',
  'into',
  'from',
  'and',
  'or',
  'of',
  'near',
  'in',
  'on',
  'for',
  'with',
  'block',
  'blocks',
  'item',
  'items',
  'it',
  'that',
  'this',
]);

const KNOWN_ITEMS = [
  'oak_log',
  'cobblestone',
  'oak_planks',
  'stick',
  'coal',
  'iron_ore',
  'diamond',
  'stone',
  'dirt',
  'sand',
  'wheat',
  'apple',
];

/** mulberry32 PRNG in [0, 1). */
export function mulberry32(seed) {
  let a = (Number(seed) >>> 0) || 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function num(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function normalizeMaxTurns(value) {
  const n = Math.round(num(value, 6));
  return Math.max(1, Math.min(MAX_TURNS_LIMIT, n));
}

/**
 * Parse the goal text (and task checks as fallback) into a plan.
 * Exported for unit tests.
 * @param {{ goal?: string, checks?: object[] }} task
 */
export function parseGoal(task) {
  const goal = String(task?.goal ?? '');
  const lower = goal.toLowerCase();
  const checks = Array.isArray(task?.checks) ? task.checks : [];
  const plan = { target: null, item: null, count: 1, message: null };
  // `explicitItem` marks items named by a `has_item` check: only then does the
  // mock gather even when the goal is silent about items (it has an item to
  // collect and uses the goal's count if present). Target-position-only goals
  // get no gather step.

  // Target position.
  const coord = goal.match(
    /\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/,
  );
  if (coord) {
    plan.target = { x: Number(coord[1]), y: Number(coord[2]), z: Number(coord[3]) };
  } else {
    const named = goal.match(
      /x\s*[=:]\s*(-?\d+(?:\.\d+)?)[,\s]+y\s*[=:]\s*(-?\d+(?:\.\d+)?)[,\s]+z\s*[=:]\s*(-?\d+(?:\.\d+)?)/i,
    );
    if (named) plan.target = { x: Number(named[1]), y: Number(named[2]), z: Number(named[3]) };
  }
  if (!plan.target) {
    for (const check of checks) {
      if (!isPlainObject(check) || check.type !== 'final_position') continue;
      const pos = isPlainObject(check.position)
        ? check.position
        : isPlainObject(check.target)
          ? check.target
          : check;
      if (['x', 'y', 'z'].every((axis) => typeof pos[axis] === 'number' && Number.isFinite(pos[axis]))) {
        plan.target = { x: pos.x, y: pos.y, z: pos.z };
        break;
      }
    }
  }
  if (!plan.target) plan.target = { x: 0, y: 64, z: 0 };

  // Item + count: a has_item check fixes the item; a gather verb in the goal
  // (or a known item word) fixes it otherwise.
  const itemCheck = checks.find(
    (check) => isPlainObject(check) && check.type === 'has_item' && typeof check.item === 'string',
  );
  if (itemCheck) {
    plan.item = itemCheck.item;
    plan.count = Math.max(1, Math.round(num(itemCheck.count, 1)));
    const quantity = lower.match(new RegExp(`\\b(\\d+)\\s+(?:x\\s+)?${plan.item}\\b`));
    if (quantity) {
      const n = Number(quantity[1]);
      if (Number.isFinite(n) && n >= 1) plan.count = Math.round(n);
    }
  } else {
    const verb = goal.match(
      /\b(?:collect|gather|get|find|mine|chop|dig)\s+(?:up\s+)?(?:(\d+)\s+)?([a-z][a-z_]+)/i,
    );
    if (verb) {
      const word = verb[2].toLowerCase();
      if (!VERB_ITEM_STOPWORDS.has(word)) {
        plan.item = word;
        const n = Number(verb[1]);
        plan.count = Number.isFinite(n) && n >= 1 ? Math.round(n) : 1;
      }
    }
    if (!plan.item) {
      const known = KNOWN_ITEMS.find((item) => lower.includes(item));
      if (known) {
        plan.item = known;
        const quantity = lower.match(new RegExp(`\\b(\\d+)\\s+(?:x\\s+)?${known}\\b`));
        if (quantity) plan.count = Math.max(1, Math.round(Number(quantity[1])));
      }
    }
  }

  // Chat message: quotes first, then "say ..." / "tell ...", then chat_contains.
  const quoted = goal.match(/["“”]([^"“”]+)["“”]/) ?? goal.match(/'([^']{2,})'/);
  if (quoted) {
    plan.message = quoted[1].trim();
  } else {
    const say = goal.match(/\b(?:say|tell(?:\s+\w+)?)\s+(.+?)(?:\s+in\s+chat)?[.!]?\s*$/i);
    if (say && say[1].trim() !== '') plan.message = say[1].trim();
  }
  if (plan.message === null) {
    const chatCheck = checks.find(
      (check) => isPlainObject(check) && check.type === 'chat_contains' && typeof check.text === 'string',
    );
    if (chatCheck) plan.message = chatCheck.text;
  }

  return plan;
}

/**
 * Build the ordered step list for a plan and turn budget. Exported for tests.
 * @param {ReturnType<typeof parseGoal>} plan
 * @param {{ x: number, y: number, z: number }} start
 * @param {{ x: number, y: number, z: number }} mid
 * @param {number} maxTurns
 */
export function buildSteps(plan, start, mid, maxTurns) {
  const target = plan.target;
  const steps = [];
  const stepBudget = maxTurns >= 2 ? maxTurns - 1 : maxTurns;
  if (stepBudget >= 4) {
    steps.push({ type: 'move', to: { ...mid } });
    steps.push({ type: 'move', to: { ...target } });
  } else {
    steps.push({ type: 'move', to: { ...target } });
  }
  if (plan.item) {
    let remaining = Math.max(1, Math.round(plan.count));
    while (remaining > 0) {
      const amount = Math.min(ITEMS_PER_GATHER_TURN, remaining);
      steps.push({ type: 'gather', item: plan.item, count: amount });
      remaining -= amount;
    }
  }
  if (plan.message !== null) steps.push({ type: 'chat', text: plan.message });
  void start;
  return steps;
}

function makeMeta(task, seed, agentName) {
  return {
    type: 'meta',
    version: 1,
    agent: agentName,
    task: typeof task?.id === 'string' && task.id !== '' ? task.id : 'task',
    startedAt: MOCK_STARTED_AT,
    seed,
  };
}

function fmt(n) {
  return String(round2(n));
}

function finalObservationText(taskGoal, state) {
  const where = state.position
    ? `(${fmt(state.position.x)}, ${fmt(state.position.y)}, ${fmt(state.position.z)})`
    : 'nowhere';
  const items = Object.entries(state.inventory)
    .filter(([, count]) => count > 0)
    .map(([item, count]) => `${count} × ${item}`)
    .join(', ');
  return `Done: ${taskGoal || 'task'} — at ${where}${items ? `, inventory: ${items}` : ''}.`;
}

/**
 * Run the mock agent on one task and return its canonical trace.
 * @param {{ id?: string, goal?: string, maxTurns?: number, checks?: object[] }} task
 * @param {{ seed?: number, agentName?: string }} [options]
 * @returns {{ meta: object, events: object[] }}
 */
export function runMockAgent(task, { seed = 0, agentName = 'mock' } = {}) {
  const plan = parseGoal(task);
  const maxTurns = normalizeMaxTurns(task?.maxTurns);
  const baseSeed = Number.isFinite(Number(seed)) ? Math.trunc(Number(seed)) >>> 0 : 0;
  const rng = mulberry32(baseSeed);
  const dur = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));
  const jitter = () => round2((rng() * 2 - 1) * 0.35);

  const target = plan.target;
  const start = {
    x: round2(target.x - 2.5 + jitter()),
    y: target.y,
    z: round2(target.z - 2.5 + jitter()),
  };
  const mid = {
    x: round2((start.x + target.x) / 2 + jitter()),
    y: target.y,
    z: round2((start.z + target.z) / 2 + jitter()),
  };

  const allSteps = buildSteps(plan, start, mid, maxTurns);
  const hasSurvey = maxTurns >= 2;
  const stepBudget = hasSurvey ? maxTurns - 1 : maxTurns;
  const steps = allSteps.slice(0, stepBudget);

  const events = [];
  let t = 0;
  let turn = 1;

  const startCall = (prompt, turnNumber) => {
    turn = turnNumber;
    const latency = dur(50, 150);
    const first = Math.round(latency / 2);
    events.push({ t, kind: 'llm_call', turn, model: MOCK_MODEL, prompt });
    t += first;
    events.push({ t, kind: 'llm_response', turn, text: `Plan: ${prompt}` });
    t += latency - first;
  };
  const act = (name, args, durationMs) => {
    events.push({ t, kind: 'action', turn, name, args, durationMs });
    t += durationMs;
  };
  const observe = (text) => {
    events.push({ t, kind: 'observation', turn, text });
  };

  if (hasSurvey) {
    startCall(`Survey the world around (${fmt(start.x)}, ${fmt(start.y)}, ${fmt(start.z)}).`, 1);
    act('move', { x: start.x, y: start.y, z: start.z }, dur(80, 140));
    observe(`Surveyed the area around (${fmt(start.x)}, ${fmt(start.y)}, ${fmt(start.z)}).`);
    events.push({ t, kind: 'world_event', turn: 1, name: 'time_change', data: { time: 'day' } });
    t += dur(10, 30);
  }

  let stepIndex = 0;
  for (const step of steps) {
    stepIndex += 1;
    const turnNo = hasSurvey ? stepIndex + 1 : 1;
    if (turnNo > maxTurns) break;

    if (step.type === 'move') {
      startCall(
        `Move toward (${fmt(step.to.x)}, ${fmt(step.to.y)}, ${fmt(step.to.z)}).`,
        turnNo,
      );
      act('move', { x: step.to.x, y: step.to.y, z: step.to.z }, dur(120, 260));
      observe(`Arrived at (${fmt(step.to.x)}, ${fmt(step.to.y)}, ${fmt(step.to.z)}).`);
    } else if (step.type === 'gather') {
      startCall(`Gather ${step.count} × ${step.item}.`, turnNo);
      events.push({
        t,
        kind: 'world_event',
        turn: turnNo,
        name: 'block_update',
        data: { action: 'grow', block: step.item },
      });
      act(
        'dig',
        {
          x: target.x,
          y: target.y,
          z: target.z,
          item: step.item,
          count: step.count,
        },
        dur(120, 220),
      );
      observe(`Collected ${step.count} × ${step.item}.`);
    } else if (step.type === 'chat') {
      startCall(`Send chat message: ${JSON.stringify(step.text)}.`, turnNo);
      act('chat', { text: step.text }, dur(40, 90));
      observe('Chat message sent.');
    }
    t += dur(10, 30);
  }

  // Closing observation if at least one step ran.
  if (steps.length > 0) {
    const state = stateFromEvents(events);
    observe(finalObservationText(task?.goal ?? '', state));
    t += dur(5, 20);
  }

  return { meta: makeMeta(task, seed, agentName), events };
}

/** Capability flags so the runner treats mock like any other adapter. */
export const mockAgentCapabilities = {
  record: false,
  replay: false,
  benchmark: true,
  deterministic: true,
};

/**
 * Benchmark adapter entry point: returns a trace for one task.
 * @param {object} task
 * @param {{ seed?: number, agentName?: string }} [options]
 */
export async function runTask(task, options = {}) {
  return runMockAgent(task, {
    seed: options.seed ?? 0,
    agentName: options.agentName ?? 'mock',
  });
}

/**
 * Evaluate a canonical event list against a task's checks after reducing it
 * to a world state (used by tests and the replay agent).
 * @param {{ checks?: object[], goal?: string }} task
 * @param {object[]} events
 * @param {object | null} [meta]
 */
export function evaluateTraceAgainstTask(task, events, meta = null) {
  const state = stateFromEvents(events);
  return runChecks(task?.checks ?? [], state, { goal: task?.goal ?? null, meta });
}
