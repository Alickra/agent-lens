/**
 * Task checks and the world-state reducer they run against.
 *
 * A task's `checks` array may contain:
 *   { type: "final_position", x, y, z, tolerance? }   (or `position: {x,y,z}`, or `target`)
 *   { type: "has_item", item, count? }                (count defaults to 1)
 *   { type: "chat_contains", text, caseSensitive? }   (case-insensitive by default)
 *   { type: "custom", path, expect }                  (deep-equal on state path)
 *   { type: "custom", fn: ({ state, goal, meta, check }) => boolean | { pass, message?, details? } }
 *
 * State is a deterministic reduction of trace events:
 *   `move`      sets position
 *   `dig`       removes a placed block; with `item` adds `count` (default 1) to inventory
 *   `place`     places a block; consumes 1 of `item`/`block` if owned
 *   `collect`   adds `item` (or `block`) to inventory, `count` units (default 1)
 *   `chat`      appends `text` to chat
 *   world_event named `chat` appends its `text` to chat
 */

export const CHECK_TYPES = ['final_position', 'has_item', 'chat_contains', 'custom'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Create a fresh world state for one task. */
export function createState() {
  return {
    position: null,
    inventory: {},
    chat: [],
    placedBlocks: {},
    lastMessage: null,
    events: 0,
  };
}

function validCoords(args) {
  return (
    isPlainObject(args) &&
    ['x', 'y', 'z'].every((axis) => typeof args[axis] === 'number' && Number.isFinite(args[axis]))
  );
}

function coordKey(x, y, z) {
  return `${x},${y},${z}`;
}

/**
 * Apply one canonical trace event to a state (mutates and returns it).
 * @param {ReturnType<typeof createState>} state
 * @param {object} event
 */
export function applyEvent(state, event) {
  state.events += 1;
  if (event.kind === 'llm_response' && typeof event.text === 'string') {
    state.lastMessage = event.text;
    return state;
  }
  if (event.kind === 'world_event') {
    if (event.name === 'chat' && typeof event.text === 'string') state.chat.push(event.text);
    return state;
  }
  if (event.kind !== 'action') return state;

  const name = event.name;
  const args = isPlainObject(event.args) ? event.args : {};
  if (name === 'move' && validCoords(args)) {
    state.position = { x: args.x, y: args.y, z: args.z };
  } else if (name === 'dig' && validCoords(args)) {
    const key = coordKey(args.x, args.y, args.z);
    delete state.placedBlocks[key];
    if (typeof args.item === 'string' && args.item !== '') {
      const count =
        typeof args.count === 'number' && Number.isFinite(args.count) && args.count >= 1
          ? Math.round(args.count)
          : 1;
      state.inventory[args.item] = (state.inventory[args.item] ?? 0) + count;
    }
  } else if (name === 'place' && validCoords(args)) {
    const block =
      typeof args.block === 'string' ? args.block : typeof args.item === 'string' ? args.item : 'block';
    state.placedBlocks[coordKey(args.x, args.y, args.z)] = block;
    if (typeof args.item === 'string' && (state.inventory[args.item] ?? 0) > 0) {
      state.inventory[args.item] -= 1;
    }
  } else if (name === 'collect') {
    const item = typeof args.item === 'string' ? args.item : typeof args.block === 'string' ? args.block : null;
    if (item) {
      const count =
        typeof args.count === 'number' && Number.isFinite(args.count) && args.count > 0
          ? args.count
          : 1;
      state.inventory[item] = (state.inventory[item] ?? 0) + count;
    }
  } else if (name === 'chat' && typeof args.text === 'string') {
    state.chat.push(args.text);
  }
  return state;
}

/**
 * Reduce canonical events (or `{ meta, events }`) into a state snapshot.
 * @param {object[] | { events: object[] }} eventsOrTrace
 */
export function stateFromEvents(eventsOrTrace) {
  const events = Array.isArray(eventsOrTrace)
    ? eventsOrTrace
    : Array.isArray(eventsOrTrace?.events)
      ? eventsOrTrace.events
      : [];
  const state = createState();
  for (const event of events) applyEvent(state, event);
  return state;
}

function fmtCoord(n) {
  return String(Math.round(n * 1000) / 1000);
}

function fmtCoords(p) {
  return `(${fmtCoord(p.x)}, ${fmtCoord(p.y)}, ${fmtCoord(p.z)})`;
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
  }
  return false;
}

function resolvePath(state, pathExpr) {
  const parts = Array.isArray(pathExpr) ? pathExpr : String(pathExpr).split('.');
  let current = state;
  for (const part of parts) {
    if (current === null || current === undefined || typeof current !== 'object') return undefined;
    current = current[part];
  }
  return current;
}

function normalizeResult(raw, fallback) {
  if (typeof raw === 'boolean') return { pass: raw, message: fallback(raw) };
  if (isPlainObject(raw) && typeof raw.pass === 'boolean') {
    return {
      pass: raw.pass,
      message: typeof raw.message === 'string' && raw.message !== '' ? raw.message : fallback(raw.pass),
      details: raw.details !== undefined ? raw.details : undefined,
    };
  }
  return { pass: false, message: 'custom check returned an invalid result (expected boolean or {pass})' };
}

/**
 * Evaluate one check against a state.
 * @param {object} check
 * @param {ReturnType<typeof createState>} state
 * @param {{ goal?: string, meta?: object }} [context]
 * @returns {{ type: string, pass: boolean, message: string, details?: object }}
 */
export function evaluateCheck(check, state, context = {}) {
  if (!isPlainObject(check)) {
    return { type: 'unknown', pass: false, message: 'invalid check: expected an object' };
  }
  const type = check.type;

  if (type === 'final_position') {
    const target = isPlainObject(check.position)
      ? check.position
      : isPlainObject(check.target)
        ? check.target
        : { x: check.x, y: check.y, z: check.z };
    if (!['x', 'y', 'z'].every((axis) => typeof target[axis] === 'number')) {
      return {
        type,
        pass: false,
        message: 'invalid final_position check: needs numeric x, y, z (or position {x,y,z})',
      };
    }
    const tolerance =
      typeof check.tolerance === 'number' && Number.isFinite(check.tolerance) && check.tolerance >= 0
        ? check.tolerance
        : 1e-6;
    if (!state.position) {
      return {
        type,
        pass: false,
        message: `expected position ${fmtCoords(target)}, but the agent never moved`,
        details: { expected: { x: target.x, y: target.y, z: target.z }, actual: null, tolerance },
      };
    }
    const actual = state.position;
    const pass = ['x', 'y', 'z'].every((axis) => Math.abs(actual[axis] - target[axis]) <= tolerance);
    return {
      type,
      pass,
      message: pass
        ? `at ${fmtCoords(actual)}`
        : `expected position ${fmtCoords(target)}, got ${fmtCoords(actual)}`,
      details: {
        expected: { x: target.x, y: target.y, z: target.z },
        actual: { x: actual.x, y: actual.y, z: actual.z },
        tolerance,
      },
    };
  }

  if (type === 'has_item') {
    if (typeof check.item !== 'string' || check.item === '') {
      return { type, pass: false, message: 'invalid has_item check: needs string item' };
    }
    const expected = check.count === undefined ? 1 : Number(check.count);
    if (!Number.isFinite(expected) || expected < 0) {
      return { type, pass: false, message: 'invalid has_item check: count must be a non-negative number' };
    }
    const actual = state.inventory[check.item] ?? 0;
    const pass = actual >= expected;
    return {
      type,
      pass,
      message: pass
        ? `has ${actual} × ${check.item} (needed ${expected})`
        : `missing ${check.item}: has ${actual}, needs ${expected}`,
      details: { item: check.item, expected, actual },
    };
  }

  if (type === 'chat_contains') {
    if (typeof check.text !== 'string' || check.text === '') {
      return { type, pass: false, message: 'invalid chat_contains check: needs non-empty string text' };
    }
    const caseSensitive = check.caseSensitive === true;
    const needle = caseSensitive ? check.text : check.text.toLowerCase();
    const pass = state.chat.some((message) => {
      const haystack = caseSensitive ? message : message.toLowerCase();
      return haystack.includes(needle);
    });
    return {
      type,
      pass,
      message: pass
        ? `chat contains ${JSON.stringify(check.text)}`
        : `no chat message contains ${JSON.stringify(check.text)} (${state.chat.length} message${state.chat.length === 1 ? '' : 's'})`,
      details: { text: check.text, caseSensitive, messages: state.chat.length },
    };
  }

  if (type === 'custom') {
    const ctx = { state, goal: context.goal ?? null, meta: context.meta ?? null, check };
    if (typeof check.judge === 'function' || typeof check.fn === 'function') {
      const fn = typeof check.judge === 'function' ? check.judge : check.fn;
      try {
        const raw = fn(ctx);
        const normalized = normalizeResult(raw, (pass) =>
          pass ? check.label ?? 'custom check passed' : check.label ?? 'custom check failed',
        );
        return { type, pass: normalized.pass, message: normalized.message, ...(normalized.details !== undefined ? { details: normalized.details } : {}) };
      } catch (err) {
        return {
          type,
          pass: false,
          message: `custom check threw: ${err && err.message ? err.message : String(err)}`,
        };
      }
    }
    if (check.path !== undefined && Object.prototype.hasOwnProperty.call(check, 'expect')) {
      if (typeof check.equals === 'function') {
        try {
          const actual = resolvePath(state, check.path);
          const raw = check.equals(actual, ctx);
          const normalized = normalizeResult(raw, (pass) =>
            pass ? check.label ?? 'custom check passed' : check.label ?? 'custom check failed',
          );
          return { type, pass: normalized.pass, message: normalized.message };
        } catch (err) {
          return { type, pass: false, message: `custom check threw: ${err.message}` };
        }
      }
      const actual = resolvePath(state, check.path);
      const pass = deepEqual(actual, check.expect);
      return {
        type,
        pass,
        message: pass
          ? check.label ?? `state.${String(check.path)} equals expected value`
          : check.label ??
            `state.${String(check.path)} is ${JSON.stringify(actual)}, expected ${JSON.stringify(check.expect)}`,
        details: { path: check.path, actual, expected: check.expect },
      };
    }
    return {
      type,
      pass: false,
      message: 'invalid custom check: provide fn/judge, or path + expect',
    };
  }

  return { type: String(type), pass: false, message: `unknown check type: ${JSON.stringify(type)}` };
}

/**
 * Run every check for a task.
 * @param {object[]} checks
 * @param {ReturnType<typeof createState>} state
 * @param {{ goal?: string, meta?: object }} [context]
 */
export function runChecks(checks, state, context = {}) {
  const list = Array.isArray(checks) ? checks : [];
  const results = list.map((check) => evaluateCheck(check, state, context));
  const passed = results.filter((result) => result.pass).length;
  return {
    pass: results.length > 0 && passed === results.length,
    passed,
    total: results.length,
    results,
  };
}
