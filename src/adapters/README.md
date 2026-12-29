# Agent Lens adapters (v0.1 interface)

Agent Lens v0.1 ships **no real network / LLM / Minecraft connection**. An
adapter is the small glue layer between a real Minecraft agent (for example a
Mineflayer bot driven by an LLM) and Agent Lens' trace files. You run your
agent with the adapter, it writes a `trace.jsonl`, and then everything else
(`timeline`, `replay`, `run --agent replay`, `compare`) works offline on that
file.

## 1. Trace format the adapter must emit

`trace.jsonl` is one JSON object per line (UTF-8, `\n` separated):

```jsonl
{"type":"meta","version":1,"agent":"mineflayer-llm","task":"wood-01","startedAt":"2026-01-01T00:00:00.000Z","seed":7}
{"t":0,"kind":"llm_call","turn":1,"model":"your-model","prompt":"..."}
{"t":42,"kind":"llm_response","turn":1,"text":"I will walk to the tree.","usage":{"prompt_tokens":120,"completion_tokens":18}}
{"t":45,"kind":"action","turn":1,"name":"move","args":{"x":1.5,"y":64,"z":2.5},"durationMs":210}
{"t":255,"kind":"observation","turn":1,"text":"Arrived at (1.5, 64, 2.5)."}
{"t":260,"kind":"world_event","turn":1,"name":"time_change","data":{"time":"day"}}
{"t":300,"kind":"error","turn":1,"message":"path blocked","code":"MOVE_BLOCKED"}
```

Rules enforced by `agent-lens record` (`src/core/trace.js`):

- Line 1 must be the `meta` record: `version: 1`, non-empty `agent` and `task`,
  ISO-8601 `startedAt`, finite numeric `seed` or `null`.
- Every later line: `t` (number, milliseconds since run start, **non-decreasing**),
  `kind` one of `llm_call | llm_response | action | observation | world_event | error`.
- `turn` is optional; `record` fills it: every `llm_call` starts a new turn,
  events before the first `llm_call` belong to turn 1. Explicit `turn` wins.
- Action payloads accepted by `record` (all normalized to `{name, args}`):
  - `{"action":"move","args":{"x":1,"y":64,"z":2}}`
  - `{"action":{"name":"move","args":{"x":1,"y":64,"z":2}}}`
  - `{"name":"move","x":1,"y":64,"z":2}`
  - `{"action":"move","args":{"to":{"x":1,"y":64,"z":2}}}` → `{x,y,z}`
  - `chat` needs `args.text` (an `args.message` string is renamed to `text`).
  - `move` needs numeric `x,y,z`; `dig`/`place` accept optional numeric `x,y,z`
    and optional string `item` / `block` (plus optional positive `count`).
- `observation` needs `text` (aliases: `observation`, `content`).
- `world_event` needs `name` (alias: `event`), optional `data` / `text`.
- `error` needs `message` (alias: string `error`), optional `code` / `data`.
- Bad input fails with `line N: <reason>` and exit code 1 (the CLI also returns
  `{ "ok": false, "error": "...", "line": N }` with `--json`).

Normalized action names understood by `replay`, `checks` and the `replay`
agent:

| action | args | effect on world state |
|---|---|---|
| `move` | `{x, y, z}` numbers | sets agent position |
| `dig` | `{x?, y?, z?, item?, count?}` | removes a placed block; with `item` adds `count` (default 1) to inventory |
| `place` | `{x?, y?, z?, block?, item?}` | places `block` (or `item`), consumes 1 owned `item` if present |
| `collect` | `{item, count?}` | adds `count` (default 1) to inventory |
| `chat` | `{text}` | appends to chat log (checked by `chat_contains`) |

Also accepted: `world_event` named `chat` with `text` appends to the chat log
(matches `chat_contains`).

## 2. Adapter JS interface

An adapter module defaults to an object (or function) with these optional
members. Only `record` is required for a real agent today; `run` enables
`agent-lens run tasks.json --agent name=./my-adapter.js`.

```js
// my-adapter.mjs
export default {
  name: 'mineflayer-llm',

  // Optional. Called by `agent-lens run` for one benchmark task.
  // Return a canonical trace ({ meta, events }) or JSONL text.
  // Agent Lens checks that trace against task.checks.
  async run(task, { seed }) {
    // task = { id, goal, maxTurns, checks }
    // ... drive your bot + LLM for at most task.maxTurns turns ...
    return { meta: {...}, events: [...] };
  },

  // Optional. Called when you want the adapter to write a trace for an
  // interactive session (your own script can also just write JSONL).
  async record({ task, seed, out }) { /* write JSONL to `out` */ },
};
```

Run it:

```bash
node bin/agent-lens.js record --from session.raw.jsonl --out trace.jsonl
node bin/agent-lens.js run tasks.json --agent mineflayer-llm=./my-adapter.mjs --out report.json
node bin/agent-lens.js run tasks.json --agent replay --trace trace.jsonl
```

### What a real adapter needs to do

1. **Record** the raw event stream while the agent runs. The cheapest approach
   is to write the shapes from section 1 directly (the `record` command accepts
   them and fills in `turn`), or write already-canonical events.
2. **Use wall-clock millisecond deltas** for `t` (relative to run start) so
   `timeline` durations and the replay scrubber are meaningful.
3. **Map bot actions** to the action names above; unknown action names are
   allowed in traces (they show up in the timeline/replay list) but do not
   change the world state checked by `has_item` / `final_position`.
4. **Emit errors as `error` events** (e.g. pathfinding failures) instead of
   throwing: a trace with an error event is still replayable and gets
   `status: "error"` in the timeline.

### Turn budget and replay

A recorded trace replayed with `agent-lens run tasks.json --agent replay --trace trace.jsonl`
re-checks the switch `turn <= task.maxTurns` for each task, so one recorded
solution can be tested against tighter or looser turn budgets. Each task uses
its own `{checks}` against the same recorded state; label the trace's meta
with a descriptive `task` so you know what it was recorded from.

## 3. Testing your adapter offline

- Replay a hand-written trace with `agent-lens timeline`, `replay` and
  `run --agent replay --trace` before wiring any live connection.
- `agent-lens compare old-report.json new-report.json` shows pass→fail
  regressions, fail→pass fixes and score deltas.
- The mock agent (`src/agents/mock.js`) is the reference implementation of a
  deterministic `run(task, { seed })` adapter; the replay agent
  (`src/agents/replay.js`) shows how to adapt a recorded trace.

## 4. Out of scope for v0.1

- No bundled Mineflayer / mineflayer-pathfinder dependency and no live
  Minecraft server connection.
- No LLM client, API keys or prompt tooling.
- No multi-trace replay: one trace is evaluated against every task in a run.
