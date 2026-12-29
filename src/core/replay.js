/**
 * Replay: turn a trace into a single self-contained HTML file that plays back
 * LLM calls, actions, observations and world events on a 2D canvas grid.
 *
 * Hard constraint: the generated HTML references NO external resources — no
 * CDN scripts, stylesheets, images or fonts, and no http(s) URLs at all. It
 * must work when opened straight from `file://`.
 *
 * World state is derived deterministically from action payloads:
 *   move  {x,y,z}                -> agent position
 *   dig   {x,y,z, block?, item?} -> block removed at (x,y,z)
 *   place {x,y,z, block?/item?}  -> block placed at (x,y,z)
 *   chat  {text}                 -> chat log entry
 */

import { coerceTrace } from './trace.js';
import { buildTimeline, formatActionSummary, formatDuration, truncateText } from './timeline.js';

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function coordKey(x, y, z) {
  return `${x},${y},${z}`;
}

function validCoords(args) {
  return (
    isPlainObject(args) &&
    ['x', 'y', 'z'].every((axis) => typeof args[axis] === 'number' && Number.isFinite(args[axis]))
  );
}

/**
 * Compute the world state after each event (state[i] = state after events[0..i]).
 * @param {object[]} events canonical trace events
 */
export function computeWorldStates(events) {
  const initial = {
    pos: null,
    inventory: {},
    blocks: {},
    chat: [],
    worldEvents: [],
  };
  const states = [];
  let state = initial;
  for (const event of events) {
    const next = {
      pos: state.pos,
      inventory: { ...state.inventory },
      blocks: { ...state.blocks },
      chat: sliceChat(state.chat),
      worldEvents: sliceWorldEvents(state.worldEvents),
    };
    if (event.kind === 'action') {
      const args = event.args ?? {};
      if (event.name === 'move' && validCoords(args)) {
        next.pos = { x: args.x, y: args.y, z: args.z };
      } else if (event.name === 'dig' && validCoords(args)) {
        next.blocks[coordKey(args.x, args.y, args.z)] = null;
        if (typeof args.item === 'string' && args.item !== '') {
          const count =
            typeof args.count === 'number' && Number.isFinite(args.count) && args.count >= 1
              ? Math.round(args.count)
              : 1;
          next.inventory[args.item] = (next.inventory[args.item] ?? 0) + count;
        }
      } else if (event.name === 'place' && validCoords(args)) {
        const block =
          typeof args.block === 'string'
            ? args.block
            : typeof args.item === 'string'
              ? args.item
              : 'block';
        next.blocks[coordKey(args.x, args.y, args.z)] = block;
        if (typeof args.item === 'string' && (next.inventory[args.item] ?? 0) > 0) {
          next.inventory[args.item] -= 1;
        }
      } else if (event.name === 'collect') {
        const item =
          typeof args.item === 'string'
            ? args.item
            : typeof args.block === 'string'
              ? args.block
              : null;
        if (item) {
          const count =
            typeof args.count === 'number' && Number.isFinite(args.count) && args.count > 0
              ? Math.round(args.count)
              : 1;
          next.inventory[item] = (next.inventory[item] ?? 0) + count;
        }
      } else if (event.name === 'chat' && typeof args.text === 'string') {
        next.chat.push({ t: event.t, turn: event.turn ?? 1, text: args.text });
      }
    } else if (event.kind === 'world_event') {
      if (event.name === 'chat' && typeof event.text === 'string') {
        next.chat.push({ t: event.t, turn: event.turn ?? 1, text: event.text });
      }
      next.worldEvents.push({
        t: event.t,
        turn: event.turn ?? 1,
        name: event.name,
        text: event.text ?? null,
      });
    }
    state = next;
    states.push(state);
  }
  return states;
}

function sliceChat(chat) {
  return chat.slice(-50);
}

function sliceWorldEvents(list) {
  return list.slice(-50);
}

/**
 * Build the JSON payload embedded in the replay HTML.
 * @param {string | Buffer | { meta: object, events: object[] }} traceInput
 */
export function buildReplayData(traceInput) {
  const { meta, events } = coerceTrace(traceInput);
  const timeline = buildTimeline({ meta, events });
  const states = computeWorldStates(events);
  const frames = events.map((event, i) => {
    const state = states[i];
    let label;
    let detail;
    if (event.kind === 'llm_call') {
      label = 'LLM call';
      detail = [event.model, event.prompt].filter((v) => typeof v === 'string' && v !== '').join(' · ');
    } else if (event.kind === 'llm_response') {
      label = 'LLM response';
      detail = event.text ?? '';
    } else if (event.kind === 'action') {
      label = formatActionSummary(event);
      detail = JSON.stringify(event.args ?? {});
    } else if (event.kind === 'observation') {
      label = 'Observation';
      detail = event.text;
    } else if (event.kind === 'world_event') {
      label = `World: ${event.name}`;
      detail = event.text ?? (event.data !== undefined ? JSON.stringify(event.data) : '');
    } else if (event.kind === 'error') {
      label = 'Error';
      detail = event.message;
    } else {
      label = event.kind;
      detail = '';
    }
    return {
      i,
      t: event.t,
      turn: event.turn ?? 1,
      kind: event.kind,
      label,
      detail,
      pos: state.pos ? { x: state.pos.x, y: state.pos.y, z: state.pos.z } : null,
      inventory: state.inventory,
      blocks: state.blocks,
      chatCount: state.chat.length,
    };
  });
  return {
    version: 1,
    meta,
    totals: timeline.totals,
    events,
    frames,
    states,
  };
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** JSON safe to place inside a <script> element (no `</script>` breakout). */
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const STYLE = `
:root { color-scheme: dark; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #0d1117; color: #e6edf3; font: 14px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; }
body { padding: 18px 20px 28px; }
h1 { margin: 0 0 4px; font-size: 20px; letter-spacing: 0.2px; }
.meta { color: #8b949e; font-size: 12px; margin-bottom: 12px; word-break: break-word; }
.stats { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.stat { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 4px 9px; font-size: 12px; color: #c9d1d9; }
.stat b { color: #58a6ff; font-weight: 600; }
.layout { display: grid; grid-template-columns: minmax(320px, 1.4fr) minmax(260px, 1fr); gap: 14px; align-items: start; }
@media (max-width: 900px) { .layout { grid-template-columns: 1fr; } }
.panel { background: #161b22; border: 1px solid #30363d; border-radius: 8px; overflow: hidden; }
canvas { display: block; width: 100%; height: auto; background: #0b1220; }
.controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px; border-top: 1px solid #30363d; }
button, select { background: #21262d; color: #e6edf3; border: 1px solid #30363d; border-radius: 6px; padding: 5px 10px; font: inherit; font-size: 12px; cursor: pointer; }
button:hover, select:hover { background: #30363d; }
button:disabled { opacity: 0.4; cursor: default; }
input[type=range] { flex: 1 1 160px; min-width: 120px; accent-color: #58a6ff; }
.clock { font-size: 12px; color: #8b949e; min-width: 120px; text-align: right; }
.detail { padding: 10px 12px; border-top: 1px solid #30363d; min-height: 54px; }
.detail .tag { display: inline-block; font-size: 11px; text-transform: uppercase; letter-spacing: 0.6px; padding: 1px 6px; border-radius: 4px; margin-right: 6px; background: #30363d; color: #c9d1d9; }
.detail .tag.action { background: #1f6feb33; color: #79c0ff; }
.detail .tag.llm_call, .detail .tag.llm_response { background: #8957e533; color: #d2a8ff; }
.detail .tag.observation { background: #2ea04333; color: #7ee787; }
.detail .tag.world_event { background: #d2992233; color: #e3b341; }
.detail .tag.error { background: #f8514933; color: #ff7b72; }
.detail .body { margin-top: 4px; color: #c9d1d9; white-space: pre-wrap; word-break: break-word; }
.side { display: flex; flex-direction: column; max-height: 640px; }
.side h2 { margin: 0; padding: 9px 12px; font-size: 12px; text-transform: uppercase; letter-spacing: 0.8px; color: #8b949e; border-bottom: 1px solid #30363d; }
.timeline { overflow-y: auto; flex: 1; }
.row { display: flex; gap: 7px; padding: 6px 12px; border-bottom: 1px solid #21262d; cursor: pointer; font-size: 12px; }
.row:hover { background: #1c2129; }
.row.active { background: #1f6feb2b; }
.row .idx { color: #6e7681; min-width: 24px; text-align: right; }
.row .turn { color: #8b949e; min-width: 34px; }
.row .kind { border-radius: 3px; padding: 0 4px; font-size: 10px; line-height: 16px; height: 16px; margin-top: 2px; background: #30363d; color: #c9d1d9; white-space: nowrap; }
.row .kind.action { background: #1f6feb33; color: #79c0ff; }
.row .kind.llm_call, .row .kind.llm_response { background: #8957e533; color: #d2a8ff; }
.row .kind.observation { background: #2ea04333; color: #7ee787; }
.row .kind.world_event { background: #d2992233; color: #e3b341; }
.row .kind.error { background: #f8514933; color: #ff7b72; }
.row .text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #c9d1d9; }
.row.error .text { color: #ff7b72; }
.legend { padding: 8px 12px; font-size: 11px; color: #8b949e; border-top: 1px solid #30363d; line-height: 1.6; }
.swatch { display: inline-block; width: 9px; height: 9px; border-radius: 2px; margin-right: 4px; vertical-align: -1px; }
footer { margin-top: 14px; color: #6e7681; font-size: 11px; }
`;

const SCRIPT = `
(function () {
  'use strict';
  var DATA = window.__AGENT_LENS__;
  var canvas = document.getElementById('stage');
  var ctx = canvas.getContext('2d');
  var W = canvas.width;
  var H = canvas.height;
  var SCALE = 30;
  var frames = DATA.frames || [];
  var states = DATA.states || [];
  var total = frames.length;

  function $(id) { return document.getElementById(id); }
  var btnPlay = $('play');
  var btnPrev = $('prev');
  var btnNext = $('next');
  var btnRestart = $('restart');
  var speedSel = $('speed');
  var slider = $('scrub');
  var clock = $('clock');
  var detail = $('detail');
  var list = $('timeline');
  var rows = [];

  var current = -1;
  var playing = false;
  var playStart = 0;
  var playBase = 0;
  var rafId = 0;

  slider.max = String(Math.max(0, total - 1));

  function fmtMs(ms) {
    if (ms < 1000) return Math.round(ms) + 'ms';
    if (ms < 60000) return (ms / 1000).toFixed(1) + 's';
    var m = Math.floor(ms / 60000);
    var s = Math.round((ms % 60000) / 1000);
    return m + 'm' + (s < 10 ? '0' : '') + s + 's';
  }

  function fmtNum(n) {
    return Math.abs(n - Math.round(n)) < 1e-9 ? String(Math.round(n)) : (Math.round(n * 100) / 100).toString();
  }

  function truncate(text, max) {
    var clean = String(text == null ? '' : text).replace(/\\s+/g, ' ').trim();
    if (clean.length <= max) return clean;
    return clean.slice(0, max - 1) + '\\u2026';
  }

  function buildList() {
    var frag = document.createDocumentFragment();
    for (var i = 0; i < frames.length; i++) {
      var f = frames[i];
      var row = document.createElement('div');
      row.className = 'row' + (f.kind === 'error' ? ' error' : '');
      row.setAttribute('data-i', String(i));
      var idx = document.createElement('span');
      idx.className = 'idx';
      idx.textContent = String(i + 1);
      var turn = document.createElement('span');
      turn.className = 'turn';
      turn.textContent = 'T' + f.turn;
      var kind = document.createElement('span');
      kind.className = 'kind ' + f.kind;
      kind.textContent = f.kind;
      var text = document.createElement('span');
      text.className = 'text';
      text.textContent = f.kind === 'world_event' ? f.label : truncate(f.detail || f.label, 120);
      if (f.kind === 'action') text.textContent = f.label;
      if (f.kind === 'observation') text.textContent = truncate(f.detail, 120);
      row.appendChild(idx);
      row.appendChild(turn);
      row.appendChild(kind);
      row.appendChild(text);
      (function (index) {
        row.addEventListener('click', function () { pause(); show(index); });
      })(i);
      frag.appendChild(row);
      rows.push(row);
    }
    list.appendChild(frag);
  }

  function worldToScreen(wx, wz, center) {
    return {
      x: W / 2 + (wx - center.x) * SCALE,
      y: H / 2 + (wz - center.z) * SCALE
    };
  }

  function blockColor(name) {
    var palette = ['#f0883e', '#db6d28', '#3fb950', '#2ea043', '#58a6ff', '#a371f7', '#e3b341', '#f778ba'];
    var hash = 0;
    for (var i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
    return palette[hash % palette.length];
  }

  function draw(state, frame) {
    var center = state && state.pos ? { x: state.pos.x, z: state.pos.z } : { x: 0, z: 0 };
    var g = ctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0b1220');
    g.addColorStop(1, '#101827');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);

    // Grid lines centred on the agent.
    var minX = Math.floor((center.x * SCALE - W / 2) / SCALE) - 1;
    var maxX = Math.ceil((center.x * SCALE + W / 2) / SCALE) + 1;
    var minZ = Math.floor((center.z * SCALE - H / 2) / SCALE) - 1;
    var maxZ = Math.ceil((center.z * SCALE + H / 2) / SCALE) + 1;
    ctx.lineWidth = 1;
    ctx.strokeStyle = '#1f2937';
    ctx.beginPath();
    for (var gx = minX; gx <= maxX; gx++) {
      var a = worldToScreen(gx, minZ, center);
      var b = worldToScreen(gx, maxZ, center);
      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
    }
    for (var gz = minZ; gz <= maxZ; gz++) {
      var c = worldToScreen(minX, gz, center);
      var d = worldToScreen(maxX, gz, center);
      ctx.moveTo(c.x, c.y);
      ctx.lineTo(d.x, d.y);
    }
    ctx.stroke();

    // Origin marker.
    var origin = worldToScreen(0, 0, center);
    ctx.strokeStyle = '#475569';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(origin.x - 7, origin.y);
    ctx.lineTo(origin.x + 7, origin.y);
    ctx.moveTo(origin.x, origin.y - 7);
    ctx.lineTo(origin.x, origin.y + 7);
    ctx.stroke();

    // Placed / dug blocks.
    if (state && state.blocks) {
      Object.keys(state.blocks).forEach(function (key) {
        var name = state.blocks[key];
        if (!name) return;
        var parts = key.split(',');
        var bx = Number(parts[0]);
        var bz = Number(parts[2]);
        var p = worldToScreen(bx, bz, center);
        var size = SCALE - 4;
        ctx.fillStyle = blockColor(name);
        ctx.globalAlpha = 0.85;
        ctx.fillRect(p.x - size / 2, p.y - size / 2, size, size);
        ctx.globalAlpha = 1;
        ctx.strokeStyle = '#0d1117';
        ctx.lineWidth = 1;
        ctx.strokeRect(p.x - size / 2, p.y - size / 2, size, size);
        ctx.fillStyle = '#0d1117';
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(truncate(name, 8), p.x, p.y);
      });
    }

    // Agent marker.
    if (state && state.pos) {
      var pos = state.pos;
      var p = worldToScreen(pos.x, pos.z, center);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = frame && frame.kind === 'error' ? '#f85149' : (frame && frame.kind === 'action' ? '#58a6ff' : '#3fb950');
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#e6edf3';
      ctx.stroke();
      ctx.fillStyle = '#e6edf3';
      ctx.font = 'bold 11px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('(' + fmtNum(pos.x) + ', ' + fmtNum(pos.y) + ', ' + fmtNum(pos.z) + ')', p.x, p.y - 13);
    } else {
      ctx.fillStyle = '#8b949e';
      ctx.font = '12px ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('no move action yet', W / 2, H / 2 + 22);
    }

    // HUD: event counter.
    ctx.fillStyle = '#8b949e';
    ctx.font = '11px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText('event ' + (frame ? frame.i + 1 : 0) + ' / ' + total + '  ·  turn ' + (frame ? frame.turn : '-') + '  ·  ' + (frame ? fmtMs(frame.t) : '0ms'), 12, 10);

    // Chat overlay (last 3 messages).
    if (state && state.chat && state.chat.length > 0) {
      var recent = state.chat.slice(-3);
      ctx.font = '11px ui-monospace, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'bottom';
      for (var k = 0; k < recent.length; k++) {
        var y = H - 12 - (recent.length - 1 - k) * 17;
        var msg = '< ' + truncate(recent[k].text, 70);
        var tw = ctx.measureText(msg).width;
        ctx.fillStyle = 'rgba(13, 17, 23, 0.72)';
        ctx.fillRect(8, y - 13, Math.min(W - 16, tw + 12), 16);
        ctx.fillStyle = '#79c0ff';
        ctx.fillText(msg, 14, y);
      }
    }
  }

  function setDetail(frame) {
    detail.textContent = '';
    if (!frame) {
      detail.textContent = 'Press play or pick an event from the list.';
      return;
    }
    var tag = document.createElement('span');
    tag.className = 'tag ' + frame.kind;
    tag.textContent = frame.kind;
    detail.appendChild(tag);
    var head = document.createElement('span');
    head.style.color = '#e6edf3';
    head.textContent = frame.label;
    detail.appendChild(head);
    if (frame.detail && frame.detail !== frame.label) {
      var body = document.createElement('div');
      body.className = 'body';
      body.textContent = truncate(frame.detail, 400);
      detail.appendChild(body);
    }
  }

  function show(index) {
    if (total === 0) {
      draw(null, null);
      setDetail(null);
      clock.textContent = '0 / 0';
      return;
    }
    var i = Math.max(0, Math.min(total - 1, index));
    if (i === current) return;
    if (rows[current]) rows[current].classList.remove('active');
    current = i;
    if (rows[current]) {
      rows[current].classList.add('active');
      if (typeof rows[current].scrollIntoView === 'function') {
        rows[current].scrollIntoView({ block: 'nearest' });
      }
    }
    var frame = frames[i];
    var state = states[i];
    draw(state, frame);
    setDetail(frame);
    slider.value = String(i);
    clock.textContent = fmtMs(frame.t) + '  (' + (i + 1) + ' / ' + total + ')';
    updateButtons();
  }

  function updateButtons() {
    btnPrev.disabled = current <= 0;
    btnNext.disabled = current >= total - 1;
    btnPlay.textContent = playing ? 'Pause' : 'Play';
    btnPlay.disabled = total === 0;
  }

  function pause() {
    playing = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    updateButtons();
  }

  function tick() {
    if (!playing) return;
    var now = performance.now();
    var speed = Number(speedSel.value) || 1;
    var elapsed = playBase + (now - playStart) * speed;
    var baseT = frames[0].t;
    var target = baseT + elapsed;
    var next = current;
    while (next + 1 < total && frames[next + 1].t <= target) next++;
    if (next !== current) show(next);
    if (next >= total - 1) {
      pause();
      return;
    }
    rafId = requestAnimationFrame(tick);
  }

  function play() {
    if (total === 0) return;
    if (current >= total - 1) show(0);
    playing = true;
    playBase = frames[Math.max(0, current)].t - frames[0].t;
    playStart = performance.now();
    updateButtons();
    rafId = requestAnimationFrame(tick);
  }

  function jumpTo(index) {
    if (index < 0 || index >= total) return;
    show(index);
    if (playing) {
      playBase = frames[index].t - frames[0].t;
      playStart = performance.now();
    }
  }

  btnPlay.addEventListener('click', function () { if (playing) pause(); else play(); });
  btnPrev.addEventListener('click', function () { pause(); jumpTo(current - 1); });
  btnNext.addEventListener('click', function () { pause(); jumpTo(current + 1); });
  btnRestart.addEventListener('click', function () { pause(); show(0); });
  slider.addEventListener('input', function () { pause(); jumpTo(Number(slider.value)); });
  speedSel.addEventListener('change', function () { if (playing) { playBase = current >= 0 ? frames[current].t - frames[0].t : 0; playStart = performance.now(); } });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === ' ') { ev.preventDefault(); if (playing) pause(); else play(); }
    else if (ev.key === 'ArrowLeft') { pause(); jumpTo(current - 1); }
    else if (ev.key === 'ArrowRight') { pause(); jumpTo(current + 1); }
  });

  buildList();
  if (total > 0) show(0); else { draw(null, null); setDetail(null); clock.textContent = '0 / 0'; updateButtons(); }
})();
`;

/**
 * Render the standalone replay HTML for a trace.
 * @param {string | Buffer | { meta: object, events: object[] }} traceInput
 * @param {{ title?: string }} [options]
 * @returns {string}
 */
export function renderReplayHtml(traceInput, { title } = {}) {
  const data = buildReplayData(traceInput);
  const { meta, totals } = data;
  const pageTitle = title ?? `Agent Lens replay — ${meta.agent} · ${meta.task}`;
  const stat = (label, value) => `<span class="stat">${escapeHtml(label)} <b>${escapeHtml(value)}</b></span>`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(pageTitle)}</title>
<style>${STYLE}</style>
</head>
<body>
<h1>Agent Lens Replay</h1>
<div class="meta">agent <b>${escapeHtml(meta.agent)}</b> · task <b>${escapeHtml(meta.task)}</b> · seed ${escapeHtml(meta.seed === null ? '-' : String(meta.seed))} · started ${escapeHtml(meta.startedAt)}</div>
<div class="stats">
${stat('turns', String(totals.turns))}
${stat('events', String(totals.events))}
${stat('LLM calls', String(totals.llmCalls))}
${stat('actions', String(totals.actions))}
${stat('observations', String(totals.observations))}
${stat('world events', String(totals.worldEvents))}
${stat('errors', String(totals.errors))}
${stat('duration', formatDuration(totals.durationMs))}
</div>
<div class="layout">
  <div>
    <div class="panel">
      <canvas id="stage" width="720" height="480" aria-label="Trace playback canvas"></canvas>
      <div class="controls">
        <button id="play" type="button">Play</button>
        <button id="prev" type="button">Prev</button>
        <button id="next" type="button">Next</button>
        <button id="restart" type="button">Restart</button>
        <select id="speed" aria-label="Playback speed">
          <option value="0.5">0.5x</option>
          <option value="1" selected>1x</option>
          <option value="2">2x</option>
          <option value="4">4x</option>
        </select>
        <input id="scrub" type="range" min="0" max="0" value="0" aria-label="Scrub timeline">
        <span id="clock" class="clock">0 / 0</span>
      </div>
      <div id="detail" class="detail">Press play or pick an event from the list.</div>
    </div>
    <footer>Self-contained replay · zero network requests · generated by Agent Lens</footer>
  </div>
  <div class="panel side">
    <h2>Timeline (${data.frames.length} events)</h2>
    <div id="timeline" class="timeline"></div>
    <div class="legend">
      <span class="swatch" style="background:#3fb950"></span>agent position &nbsp;
      <span class="swatch" style="background:#58a6ff"></span>action frame &nbsp;
      <span class="swatch" style="background:#f85149"></span>error frame<br>
      Canvas maps x (east) → right and z (south) → down; y is shown in the coordinate label. Keyboard: Space play/pause, ←/→ step.
    </div>
  </div>
</div>
<script>window.__AGENT_LENS__ = ${jsonForScript(data)};</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/**
 * Render and write the replay HTML file (creates parent directories).
 * @param {string | Buffer | { meta: object, events: object[] }} traceInput
 * @param {string} outPath
 * @param {{ title?: string }} [options]
 * @returns {{ outPath: string, bytes: number, events: number }}
 */
export async function writeReplayFile(traceInput, outPath, options = {}) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const html = renderReplayHtml(traceInput, options);
  const abs = path.resolve(outPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, html, 'utf8');
  return { outPath: abs, bytes: Buffer.byteLength(html, 'utf8'), events: buildReplayData(traceInput).events.length };
}
