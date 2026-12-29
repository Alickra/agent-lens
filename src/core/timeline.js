/**
 * Timeline: turn-by-turn aggregation of a trace plus a human-readable
 * formatter shared by the CLI and the MCP server.
 *
 * A "turn" is a group of consecutive events sharing the same `turn` number.
 * `t` is elapsed milliseconds since the run started, so a turn's duration is
 * (last event t - first event t) inside that turn.
 */

import { coerceTrace } from './trace.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareTurns(a, b) {
  return a.turn - b.turn;
}

/**
 * Aggregate a trace into turns and totals.
 * @param {string | Buffer | { meta: object, events: object[] }} traceInput
 */
export function buildTimeline(traceInput) {
  const { meta, events } = coerceTrace(traceInput);

  /** @type {Map<number, object[]>} */
  const groups = new Map();
  for (const event of events) {
    const turn = event.turn ?? 1;
    if (!groups.has(turn)) groups.set(turn, []);
    groups.get(turn).push(event);
  }

  const actionTypes = {};
  let totalActions = 0;
  const allErrors = [];

  const turns = [...groups.entries()]
    .map(([turnNumber, list]) => {
      const startT = list[0].t;
      const endT = list[list.length - 1].t;
      const turn = {
        turn: turnNumber,
        startT,
        endT,
        durationMs: endT - startT,
        llmCall: null,
        llmResponse: null,
        actions: [],
        observations: [],
        worldEvents: [],
        errors: [],
        status: 'ok',
      };

      for (let i = 0; i < list.length; i += 1) {
        const event = list[i];
        switch (event.kind) {
          case 'llm_call': {
            const call = { t: event.t };
            if (event.model !== undefined) call.model = event.model;
            if (event.prompt !== undefined) call.prompt = event.prompt;
            turn.llmCall = call;
            break;
          }
          case 'llm_response': {
            const response = { t: event.t };
            if (event.text !== undefined) response.text = event.text;
            if (event.usage !== undefined) response.usage = event.usage;
            turn.llmResponse = response;
            break;
          }
          case 'action': {
            const action = { t: event.t, name: event.name, args: event.args };
            if (event.durationMs !== undefined) action.durationMs = event.durationMs;
            // The observation immediately following an action (before the next
            // action / llm_response / error) is treated as its result.
            const next = list[i + 1];
            if (next && next.kind === 'observation') action.result = next.text;
            turn.actions.push(action);
            totalActions += 1;
            actionTypes[event.name] = (actionTypes[event.name] ?? 0) + 1;
            break;
          }
          case 'observation': {
            turn.observations.push({ t: event.t, text: event.text });
            break;
          }
          case 'world_event': {
            const worldEvent = { t: event.t, name: event.name };
            if (event.data !== undefined) worldEvent.data = event.data;
            if (event.text !== undefined) worldEvent.text = event.text;
            turn.worldEvents.push(worldEvent);
            break;
          }
          case 'error': {
            const error = { t: event.t, message: event.message };
            if (event.code !== undefined) error.code = event.code;
            turn.errors.push(error);
            const flat = { t: event.t, turn: turnNumber, message: event.message };
            if (event.code !== undefined) flat.code = event.code;
            allErrors.push(flat);
            break;
          }
          default:
            break;
        }
      }

      if (turn.errors.length > 0) turn.status = 'error';
      return turn;
    })
    .sort(compareTurns);

  const firstT = events.length > 0 ? events[0].t : 0;
  const lastT = events.length > 0 ? events[events.length - 1].t : 0;
  const eventCounts = {};
  for (const kind of [
    'llm_call',
    'llm_response',
    'action',
    'observation',
    'world_event',
    'error',
  ]) {
    eventCounts[kind] = events.filter((event) => event.kind === kind).length;
  }

  const sortedActionTypes = {};
  for (const key of Object.keys(actionTypes).sort()) sortedActionTypes[key] = actionTypes[key];

  return {
    meta,
    turns,
    totals: {
      events: events.length,
      turns: turns.length,
      llmCalls: eventCounts.llm_call,
      llmResponses: eventCounts.llm_response,
      actions: totalActions,
      observations: eventCounts.observation,
      worldEvents: eventCounts.world_event,
      errors: allErrors.length,
      durationMs: lastT - firstT,
      actionTypes: sortedActionTypes,
    },
    eventCounts,
    errors: allErrors,
    status: allErrors.length > 0 ? 'error' : events.length === 0 ? 'empty' : 'ok',
  };
}

/* ------------------------------------------------------------------ */
/* Formatting helpers (exported so replay/CLI can reuse them)          */
/* ------------------------------------------------------------------ */

export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return '?';
  const abs = Math.max(0, value);
  if (abs < 1000) return `${Math.round(abs)}ms`;
  if (abs < 60000) return `${(abs / 1000).toFixed(1)}s`;
  const minutes = Math.floor(abs / 60000);
  const seconds = Math.round((abs % 60000) / 1000);
  return `${minutes}m${String(seconds).padStart(2, '0')}s`;
}

function formatNumber(n) {
  if (!Number.isFinite(n)) return String(n);
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100);
}

export function truncateText(text, max = 90) {
  const clean = String(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(0, max - 1))}…`;
}

function argValue(value) {
  if (typeof value === 'string') return /^[\w./:-]+$/.test(value) ? value : JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return String(value);
  return JSON.stringify(value);
}

/**
 * One-line summary of an action, e.g. `move (1.4, 64, 2.4)` or
 * `dig (3, 64, 4) block=oak_log`.
 * @param {{ name: string, args?: Record<string, any> }} action
 */
export function formatActionSummary(action) {
  const name = String(action?.name ?? 'action');
  const args = isPlainObject(action?.args) ? action.args : {};
  const hasCoords = ['x', 'y', 'z'].every((axis) => typeof args[axis] === 'number');
  const coords = hasCoords
    ? `(${formatNumber(args.x)}, ${formatNumber(args.y)}, ${formatNumber(args.z)})`
    : '';
  if (name === 'move') {
    if (hasCoords) return `move ${coords}`;
    const rest = Object.entries(args)
      .map(([key, value]) => `${key}=${argValue(value)}`)
      .join(' ');
    return rest ? `move ${rest}` : 'move';
  }
  if (name === 'dig' || name === 'place') {
    const rest = Object.entries(args)
      .filter(([key]) => !['x', 'y', 'z'].includes(key))
      .map(([key, value]) => `${key}=${argValue(value)}`)
      .join(' ');
    const prefix = `${name} ${coords}`.trim();
    return rest ? `${prefix} ${rest}` : prefix;
  }
  if (name === 'chat' && typeof args.text === 'string') {
    return `chat ${JSON.stringify(truncateText(args.text, 60))}`;
  }
  const rest = Object.entries(args)
    .map(([key, value]) => `${key}=${argValue(value)}`)
    .join(' ');
  return rest ? `${name} ${rest}` : name;
}

/** Plain-text timeline used by `agent-lens timeline` (no ANSI unless color). */
export function formatTimeline(timeline, { color = false } = {}) {
  const style = (code, value) => (color ? `\u001b[${code}m${value}\u001b[0m` : String(value));
  const bold = (value) => style('1', value);
  const dim = (value) => style('2', value);
  const red = (value) => style('31', value);
  const green = (value) => style('32', value);
  const cyan = (value) => style('36', value);
  const yellow = (value) => style('33', value);

  const { meta, turns, totals } = timeline;
  const lines = [];
  lines.push(
    `${bold('Agent Lens timeline')}  ${dim('agent:')} ${meta.agent}  ${dim('task:')} ${meta.task}  ${dim('seed:')} ${meta.seed === null ? '-' : meta.seed}`,
  );
  lines.push(
    dim(
      `Started ${meta.startedAt}  ·  ${totals.turns} turn${totals.turns === 1 ? '' : 's'}  ·  ${totals.events} events  ·  ${formatDuration(totals.durationMs)}`,
    ),
  );
  lines.push('');

  if (turns.length === 0) {
    lines.push(dim('  (no events)'));
  }

  for (const turn of turns) {
    const tags = [];
    if (turn.actions.length > 0) tags.push(`${turn.actions.length} action${turn.actions.length === 1 ? '' : 's'}`);
    if (turn.errors.length > 0) tags.push(red(`${turn.errors.length} error${turn.errors.length === 1 ? '' : 's'}`));
    const turnLabel = bold(`Turn ${turn.turn}`);
    const span = dim(
      `@ ${formatDuration(turn.startT)} – ${formatDuration(turn.endT)}  (${formatDuration(turn.durationMs)})`,
    );
    const statusTag = turn.status === 'error' ? red('ERROR') : green('OK');
    lines.push(`${turnLabel}  ${span}  ${statusTag}${tags.length ? dim(`  [${tags.join(', ')}]`) : ''}`);

    // Merge actions / observations / world events / errors by timestamp so the
    // printed order matches the recorded order inside the turn.
    const items = [];
    if (turn.llmCall) {
      items.push({
        t: turn.llmCall.t,
        order: -2,
        text: () => {
          const model = turn.llmCall.model ? `  ${dim(`(${turn.llmCall.model})`)}` : '';
          const prompt =
            turn.llmCall.prompt !== undefined
              ? `  ${JSON.stringify(truncateText(turn.llmCall.prompt, 100))}`
              : '';
          return `  ${cyan('LLM  call')}${model}${prompt}`;
        },
      });
    }
    if (turn.llmResponse) {
      items.push({
        t: turn.llmResponse.t,
        order: -1,
        text: () => {
          const text =
            turn.llmResponse.text !== undefined
              ? JSON.stringify(truncateText(turn.llmResponse.text, 100))
              : '(no text)';
          return `  ${cyan('LLM  resp')}  ${text}`;
        },
      });
    }
    for (const action of turn.actions) {
      items.push({
        t: action.t,
        order: 0,
        text: () => {
          const summary = formatActionSummary(action);
          const dur = action.durationMs !== undefined ? dim(`  ${formatDuration(action.durationMs)}`) : '';
          return `  ${bold('ACT')}  ${summary}${dur}`;
        },
      });
    }
    for (const obs of turn.observations) {
      items.push({
        t: obs.t,
        order: 1,
        text: () => `  ${dim('OBS')}  ${truncateText(obs.text, 100)}`,
      });
    }
    for (const world of turn.worldEvents) {
      items.push({
        t: world.t,
        order: 2,
        text: () => {
          const extra = world.text ? `: ${truncateText(world.text, 90)}` : '';
          return `  ${yellow('EVT')}  ${world.name}${extra}`;
        },
      });
    }
    for (const error of turn.errors) {
      items.push({
        t: error.t,
        order: 3,
        text: () => {
          const code = error.code !== undefined ? `  ${dim(`[${error.code}]`)}` : '';
          return `  ${red('ERR')}  ${truncateText(error.message, 100)}${code}`;
        },
      });
    }
    items.sort((a, b) => a.t - b.t || a.order - b.order);
    for (const item of items) lines.push(item.text());
    lines.push('');
  }

  lines.push(
    `${bold('Totals')}  ${totals.turns} turn${totals.turns === 1 ? '' : 's'}, ${totals.llmCalls} LLM call${totals.llmCalls === 1 ? '' : 's'}, ${totals.actions} action${totals.actions === 1 ? '' : 's'}, ${totals.observations} observation${totals.observations === 1 ? '' : 's'}, ${totals.worldEvents} world event${totals.worldEvents === 1 ? '' : 's'}, ${totals.errors} error${totals.errors === 1 ? '' : 's'}, ${formatDuration(totals.durationMs)}`,
  );
  const typeEntries = Object.entries(totals.actionTypes ?? {});
  if (typeEntries.length > 0) {
    lines.push(dim(`Actions: ${typeEntries.map(([name, count]) => `${name} ×${count}`).join(', ')}`));
  }
  const statusText =
    timeline.status === 'error'
      ? red('errors present')
      : timeline.status === 'empty'
        ? yellow('empty trace')
        : green('no errors');
  lines.push(`${bold('Status')}  ${statusText}`);
  lines.push('');
  return lines.join('\n');
}
