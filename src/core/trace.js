/**
 * Agent Lens trace format (v1): parsing, strict validation, normalization and
 * serialization of `trace.jsonl` files.
 *
 * A trace file is newline-delimited JSON:
 *   line 1: { "type": "meta", "version": 1, "agent": "...", "task": "...",
 *             "startedAt": "<ISO-8601>", "seed": 42 }
 *   line 2+: { "t": <ms>, "kind": "llm_call" | "llm_response" | "action" |
 *              "observation" | "world_event" | "error", "turn": <int>=0, ... }
 *
 * `t` is elapsed milliseconds since the start of the run and must be
 * non-decreasing. `turn` is optional on input (`record` fills it when missing:
 * each `llm_call` starts a new turn; events before the first `llm_call` get
 * turn 1; explicit `turn` values always win).
 *
 * Action events are normalized from several adapter-friendly shapes into
 * `{ t, kind: "action", turn, name, args, durationMs? }`:
 *   { "action": "move", "args": { "x": 1, "y": 64, "z": 2 } }
 *   { "action": { "name": "move", "args": { "x": 1, "y": 64, "z": 2 } } }
 *   { "name": "move", "x": 1, "y": 64, "z": 2 }          (flat args)
 *   { "name": "move", "args": { "to": { "x": 1, "y": 64, "z": 2 } } }
 */

import fs from 'node:fs';

export const TRACE_VERSION = 1;
export const EVENT_KINDS = ['llm_call', 'llm_response', 'action', 'observation', 'world_event', 'error'];
const EVENT_KIND_SET = new Set(EVENT_KINDS);

/** Error thrown for any malformed trace input. `line` is 1-based when known. */
export class TraceError extends Error {
  /**
   * @param {string} message
   * @param {{ line?: number | null, code?: string }} [options]
   */
  constructor(message, { line = null, code = 'TRACE_ERROR' } = {}) {
    super(line === null || line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'TraceError';
    this.code = code;
    this.line = line ?? null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function looksLikeMeta(obj) {
  if (obj.type === 'meta' || obj.kind === 'meta') return true;
  return obj.kind === undefined && obj.type === undefined && obj.version !== undefined;
}

function parseMeta(obj, line) {
  if (!looksLikeMeta(obj)) {
    throw new TraceError(
      'expected the meta record as the first line, e.g. {"type":"meta","version":1,...}',
      { line },
    );
  }
  if (obj.version !== TRACE_VERSION) {
    throw new TraceError(
      `unsupported trace version ${JSON.stringify(obj.version)} (expected ${TRACE_VERSION})`,
      { line },
    );
  }
  if (typeof obj.agent !== 'string' || obj.agent.trim() === '') {
    throw new TraceError('meta.agent must be a non-empty string', { line });
  }
  if (typeof obj.task !== 'string' || obj.task.trim() === '') {
    throw new TraceError('meta.task must be a non-empty string', { line });
  }
  const startedAtRaw = obj.startedAt;
  if (
    typeof startedAtRaw !== 'string' ||
    startedAtRaw.trim() === '' ||
    Number.isNaN(Date.parse(startedAtRaw))
  ) {
    throw new TraceError('meta.startedAt must be an ISO-8601 date string', { line });
  }
  let seed = obj.seed;
  if (seed === undefined || seed === null) {
    seed = null;
  } else if (typeof seed !== 'number' || !Number.isFinite(seed)) {
    throw new TraceError('meta.seed must be a finite number or null', { line });
  }
  return {
    type: 'meta',
    version: TRACE_VERSION,
    agent: obj.agent,
    task: obj.task,
    startedAt: new Date(startedAtRaw).toISOString(),
    seed,
  };
}

function normalizeActionPayload(obj, line) {
  let name;
  let rawArgs;
  if (typeof obj.action === 'string') {
    name = obj.action;
    rawArgs = obj.args;
  } else if (isPlainObject(obj.action)) {
    name = obj.action.name !== undefined ? obj.action.name : obj.action.type;
    if (obj.action.args !== undefined) {
      rawArgs = obj.action.args;
    } else {
      const { name: _name, type: _type, ...rest } = obj.action;
      rawArgs = rest;
    }
  } else if (typeof obj.name === 'string') {
    name = obj.name;
    rawArgs = obj.args;
  }

  if (typeof name !== 'string' || name.trim() === '') {
    throw new TraceError(
      'action event is missing an action name (use "name" + "args", or "action" as a string)',
      { line },
    );
  }
  name = name.trim();

  let args;
  if (rawArgs === undefined || rawArgs === null) {
    args = {};
  } else if (!isPlainObject(rawArgs)) {
    throw new TraceError('action "args" must be an object', { line });
  } else {
    args = { ...rawArgs };
  }

  // Accept flat top-level arguments, e.g. { name: "move", x: 1, y: 64, z: 2 }.
  if (Object.keys(args).length === 0) {
    const flat = {};
    for (const key of ['x', 'y', 'z', 'item', 'block', 'text', 'message', 'to']) {
      if (obj[key] !== undefined) flat[key] = obj[key];
    }
    if (Object.keys(flat).length > 0) args = flat;
  }

  // { to: { x, y, z } } -> { x, y, z }
  if (isPlainObject(args.to) && args.x === undefined && args.y === undefined && args.z === undefined) {
    const to = args.to;
    if (['x', 'y', 'z'].every((axis) => typeof to[axis] === 'number')) {
      const { to: _to, ...rest } = args;
      args = { ...rest, x: to.x, y: to.y, z: to.z };
    }
  }

  if (name === 'chat') {
    if (args.text === undefined && typeof args.message === 'string') args.text = args.message;
    delete args.message;
    if (typeof args.text !== 'string') {
      throw new TraceError('chat action requires string args.text', { line });
    }
  }

  if (name === 'move') {
    const ok = ['x', 'y', 'z'].every(
      (axis) => typeof args[axis] === 'number' && Number.isFinite(args[axis]),
    );
    if (!ok) {
      throw new TraceError('move action requires numeric args.x, args.y and args.z', { line });
    }
  }

  if (name === 'dig' || name === 'place') {
    for (const axis of ['x', 'y', 'z']) {
      if (
        args[axis] !== undefined &&
        (typeof args[axis] !== 'number' || !Number.isFinite(args[axis]))
      ) {
        throw new TraceError(`${name} action args.${axis} must be a finite number`, { line });
      }
    }
    for (const key of ['item', 'block']) {
      if (args[key] !== undefined && typeof args[key] !== 'string') {
        throw new TraceError(`${name} action args.${key} must be a string`, { line });
      }
    }
  }

  let durationMs;
  if (obj.durationMs !== undefined) {
    if (
      typeof obj.durationMs !== 'number' ||
      !Number.isFinite(obj.durationMs) ||
      obj.durationMs < 0
    ) {
      throw new TraceError('action "durationMs" must be a non-negative number', { line });
    }
    durationMs = obj.durationMs;
  }

  return { name, args, durationMs };
}

function parseEvent(obj, line, prevT) {
  if (obj.type === 'meta' || obj.kind === 'meta') {
    throw new TraceError('meta record may only appear as the first line', { line });
  }
  const kind = obj.kind;
  if (typeof kind !== 'string' || !EVENT_KIND_SET.has(kind)) {
    if (kind === undefined) {
      throw new TraceError(`event is missing "kind"; expected one of: ${EVENT_KINDS.join(', ')}`, {
        line,
      });
    }
    throw new TraceError(
      `event kind ${JSON.stringify(kind)} is not valid; expected one of: ${EVENT_KINDS.join(', ')}`,
      { line },
    );
  }

  const t = obj.t;
  if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) {
    throw new TraceError(
      `event "t" must be a non-negative number in milliseconds (got ${JSON.stringify(t)})`,
      { line },
    );
  }
  if (prevT !== null && t < prevT) {
    throw new TraceError(
      `event t=${t} is earlier than the previous event t=${prevT} (timestamps must be non-decreasing)`,
      { line },
    );
  }

  let turn;
  if (obj.turn !== undefined) {
    if (!Number.isInteger(obj.turn) || obj.turn < 0) {
      throw new TraceError('event "turn" must be a non-negative integer', { line });
    }
    turn = obj.turn;
  }
  const base = { t, kind };
  if (turn !== undefined) base.turn = turn;

  switch (kind) {
    case 'llm_call': {
      const out = { ...base };
      for (const key of ['model', 'prompt']) {
        if (obj[key] !== undefined) {
          if (typeof obj[key] !== 'string') {
            throw new TraceError(`llm_call.${key} must be a string`, { line });
          }
          out[key] = obj[key];
        }
      }
      return out;
    }
    case 'llm_response': {
      let text = obj.text;
      if (text === undefined && obj.content !== undefined) text = obj.content;
      if (text !== undefined && typeof text !== 'string') {
        throw new TraceError('llm_response.text must be a string', { line });
      }
      if (obj.usage !== undefined && !isPlainObject(obj.usage)) {
        throw new TraceError('llm_response.usage must be an object', { line });
      }
      const out = { ...base };
      if (text !== undefined) out.text = text;
      if (obj.usage !== undefined) out.usage = { ...obj.usage };
      return out;
    }
    case 'action': {
      const { name, args, durationMs } = normalizeActionPayload(obj, line);
      const out = { ...base, name, args };
      if (durationMs !== undefined) out.durationMs = durationMs;
      return out;
    }
    case 'observation': {
      let text = obj.text;
      if (text === undefined) text = obj.observation;
      if (text === undefined) text = obj.content;
      if (typeof text !== 'string') {
        throw new TraceError('observation event requires string "text"', { line });
      }
      return { ...base, text };
    }
    case 'world_event': {
      const name = obj.name !== undefined ? obj.name : obj.event;
      if (typeof name !== 'string' || name.trim() === '') {
        throw new TraceError('world_event requires a non-empty string "name"', { line });
      }
      const out = { ...base, name };
      if (obj.data !== undefined) out.data = obj.data;
      if (obj.text !== undefined) {
        if (typeof obj.text !== 'string') {
          throw new TraceError('world_event.text must be a string', { line });
        }
        out.text = obj.text;
      }
      return out;
    }
    case 'error': {
      const message =
        obj.message !== undefined
          ? obj.message
          : typeof obj.error === 'string'
            ? obj.error
            : undefined;
      if (typeof message !== 'string') {
        throw new TraceError('error event requires string "message"', { line });
      }
      const out = { ...base, message };
      if (obj.code !== undefined) {
        if (typeof obj.code !== 'string' && typeof obj.code !== 'number') {
          throw new TraceError('error "code" must be a string or number', { line });
        }
        out.code = obj.code;
      }
      if (obj.data !== undefined) out.data = obj.data;
      return out;
    }
    default:
      throw new TraceError(`unsupported event kind ${JSON.stringify(kind)}`, { line });
  }
}

/**
 * Parse and strictly validate trace JSONL text.
 * @param {string | Buffer} input
 * @param {{ source?: string }} [options]
 * @returns {{ meta: object, events: object[] }}
 */
export function parseTrace(input, { source: _source = 'trace' } = {}) {
  let text = input;
  if (Buffer.isBuffer(text)) text = text.toString('utf8');
  if (typeof text !== 'string') {
    throw new TraceError('trace input must be a string', { code: 'TRACE_INPUT' });
  }
  text = text.replace(/^\uFEFF/, '');

  const { meta, events, firstLine } = parseTraceText(text);
  if (meta === null) {
    if (firstLine === null) {
      throw new TraceError('trace is empty: expected a meta line followed by events', { line: 1 });
    }
    throw new TraceError(
      'expected the meta record as the first line, e.g. {"type":"meta","version":1,...}',
      { line: firstLine },
    );
  }
  return { meta, events };
}

/**
 * Internal: parse JSONL into `{ meta: object | null, events, firstLine }`.
 * When the first non-empty line is a meta record it is consumed; otherwise
 * every line is treated as an event (only valid for callers that synthesize
 * meta, i.e. `coerceTrace` with agent/task overrides).
 */
function parseTraceText(text) {
  let meta = null;
  const events = [];
  let prevT = null;
  const lines = text.split(/\r?\n/);
  let sawContent = false;
  let firstLine = null;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const raw = lines[i];
    if (raw.trim() === '') continue;
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new TraceError(`invalid JSON (${err.message})`, { line: lineNo });
    }
    if (!isPlainObject(obj)) {
      throw new TraceError('expected a JSON object', { line: lineNo });
    }
    if (!sawContent) {
      sawContent = true;
      firstLine = lineNo;
      if (looksLikeMeta(obj)) {
        meta = parseMeta(obj, lineNo);
        continue;
      }
      // Fall through: first line is an event (only valid with synthesized meta).
    }
    const event = parseEvent(obj, lineNo, prevT);
    prevT = event.t;
    events.push(event);
  }
  return { meta, events, firstLine };
}

/**
 * Validate and canonicalize a `{ meta, events }` trace, optionally overriding
 * meta fields (used by `record`). Fills missing `turn` values and re-orders
 * canonical keys (`t`, `kind`, `turn`, payload).
 * @param {{ meta: object, events: object[] }} trace
 * @param {{ agent?: string, task?: string, seed?: number | null, startedAt?: string }} [overrides]
 */
export function normalizeTrace(trace, overrides = {}) {
  if (!isPlainObject(trace) || !isPlainObject(trace.meta) || !Array.isArray(trace.events)) {
    throw new TraceError('normalizeTrace expects a { meta, events } object');
  }
  const mergedMeta = { ...trace.meta, type: 'meta' };
  if (overrides.agent !== undefined) mergedMeta.agent = overrides.agent;
  if (overrides.task !== undefined) mergedMeta.task = overrides.task;
  if (overrides.seed !== undefined) mergedMeta.seed = overrides.seed;
  if (overrides.startedAt !== undefined) mergedMeta.startedAt = overrides.startedAt;
  if (mergedMeta.kind !== undefined) delete mergedMeta.kind;
  const meta = parseMeta(mergedMeta, null);

  let prevT = null;
  const events = trace.events.map((raw, index) => {
    const event = parseEvent(raw, index + 2, prevT);
    prevT = event.t;
    return event;
  });

  let currentTurn = 0;
  let llmCallsSeen = 0;
  const withTurns = events.map((event) => {
    let turn = event.turn;
    if (turn !== undefined) {
      currentTurn = turn;
      if (event.kind === 'llm_call') llmCallsSeen += 1;
    } else if (event.kind === 'llm_call') {
      currentTurn = llmCallsSeen === 0 ? Math.max(1, currentTurn) : currentTurn + 1;
      llmCallsSeen += 1;
      turn = currentTurn;
    } else {
      if (currentTurn === 0) currentTurn = 1;
      turn = currentTurn;
    }
    const { t, kind, ...rest } = event;
    return { t, kind, turn, ...rest };
  });

  return { meta, events: withTurns };
}

/**
 * Serialize a trace to canonical JSONL (meta line first, trailing newline).
 * @param {{ meta: object, events: object[] }} trace
 * @returns {string}
 */
export function stringifyTrace(trace) {
  if (!isPlainObject(trace) || !isPlainObject(trace.meta) || !Array.isArray(trace.events)) {
    throw new TraceError('stringifyTrace expects a { meta, events } object');
  }
  const meta = parseMeta({ ...trace.meta, type: 'meta' }, null);
  const lines = [JSON.stringify(meta)];
  for (const event of trace.events) lines.push(JSON.stringify(event));
  return `${lines.join('\n')}\n`;
}

/**
 * Accept either JSONL text or a `{ meta, events }` object and return a
 * validated, normalized trace.
 *
 * Text input may omit the meta line only when `overrides.agent` and
 * `overrides.task` are both supplied: a meta record is then synthesized from
 * the overrides, `startedAt` (default 1970-01-01T00:00:00.000Z) and `seed`.
 *
 * @param {string | Buffer | { meta: object, events: object[] }} input
 * @param {{ agent?: string, task?: string, seed?: number | null, startedAt?: string }} [overrides]
 */
export function coerceTrace(input, overrides = {}) {
  if (typeof input === 'string' || Buffer.isBuffer(input)) {
    const text = Buffer.isBuffer(input) ? input.toString('utf8') : input;
    const firstLine = text
      .replace(/^\uFEFF/, '')
      .split(/\r?\n/)
      .find((line) => line.trim() !== '');
    let hasMeta = false;
    if (firstLine !== undefined) {
      try {
        const first = JSON.parse(firstLine);
        hasMeta = isPlainObject(first) && looksLikeMeta(first);
      } catch {
        hasMeta = false;
      }
    }
    if (!hasMeta) {
      if (typeof overrides.agent === 'string' && typeof overrides.task === 'string') {
        const parsed = parseTraceText(text);
        return normalizeTrace(
          {
            meta: {
              type: 'meta',
              version: TRACE_VERSION,
              agent: overrides.agent,
              task: overrides.task,
              startedAt: overrides.startedAt ?? '1970-01-01T00:00:00.000Z',
              seed: overrides.seed ?? null,
            },
            events: parsed.events,
          },
          {},
        );
      }
    }
    return normalizeTrace(parseTrace(text), overrides);
  }
  if (isPlainObject(input) && isPlainObject(input.meta) && Array.isArray(input.events)) {
    return normalizeTrace(input, overrides);
  }
  throw new TraceError('trace must be a JSONL string or a { meta, events } object', {
    code: 'TRACE_INPUT',
  });
}

/**
 * Read, parse and normalize a trace file. TraceError messages are prefixed
 * with the file path (and keep their `line` property).
 * @param {string} filePath
 */
export function readTraceFile(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Cannot read trace file "${filePath}": ${err.message}`);
  }
  try {
    return normalizeTrace(parseTrace(text));
  } catch (err) {
    if (err instanceof TraceError) err.message = `${filePath}: ${err.message}`;
    throw err;
  }
}
