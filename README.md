# Agent Lens

**Trace recorder, replayer and tiny regression benchmark for LLM Minecraft agents — one CLI, zero dependencies, fully offline.**

Long-horizon Minecraft agents (Mineflayer + an LLM) are expensive and hard to debug: there is no shared trace of LLM calls, actions, observations and world events, no way to replay a failed run, and no regression suite that tells you whether a prompt or model change made things worse. Agent Lens is that missing lens.

```
record  →  timeline  →  replay (self-contained HTML)  →  run  →  compare
```

> 中文简介：Agent Lens 是给 LLM Minecraft 智能体用的**轨迹记录 / 回放 / 微型回归基准**工具。零依赖、纯离线：把适配器产生的 JSONL 事件流校验成 `trace.jsonl`，生成逐回合时间线，导出单文件自包含的 HTML 回放（内联 canvas + 内嵌数据，`file://` 直接打开），用确定性的 mock agent 跑 `tasks.json` 基准产出 `report.json`，并对比两份报告找出 pass→fail 回归、fail→pass 修复和分数变化。v0.1 **不含 LLM 调用、不连真实 Minecraft 服务器**——适配器接口见 [`src/adapters/README.md`](src/adapters/README.md)。

## Quick start

Node >= 20, no install needed (zero runtime dependencies, pure ESM).

```bash
git clone https://github.com/Alickra/agent-lens && cd agent-lens

# 1. Ingest / validate an adapter event stream into a canonical trace
node bin/agent-lens.js record --from session.raw.jsonl --out trace.jsonl

# 2. Human-readable timeline (turn, actions, observations, errors, durations)
node bin/agent-lens.js timeline examples/demo.trace.jsonl
node bin/agent-lens.js timeline examples/demo.trace.jsonl --json

# 3. Self-contained replay HTML (open offline from file://)
node bin/agent-lens.js replay examples/demo.trace.jsonl --out replay.html

# 4. Deterministic benchmark: mock agent, seed 0 (4/5 pass, tight-04 fails)
node bin/agent-lens.js run examples/tasks.json --agent mock --out report.json

# 5. Replay agent: re-check a recorded trace against the task checks
node bin/agent-lens.js run examples/tasks.json --agent replay --trace examples/demo.trace.jsonl

# 6. Regression diff between two reports
node bin/agent-lens.js compare report.json examples/demo-report.json

# 7. Stdio MCP server (newline-delimited JSON-RPC 2.0)
node bin/agent-lens.js mcp
```

Or install the binary: `npm link` → `agent-lens timeline examples/demo.trace.jsonl`.

Run the tests:

```bash
node --test
```

### CLI commands

| Command | What it does |
|---|---|
| `agent-lens record --from <script.jsonl> --out <trace.jsonl> [--agent name] [--task id] [--seed n] [--json]` | Strictly validate and normalize an adapter event stream. Fills missing `turn`s, normalizes action payloads, rejects bad JSON/kinds/timestamps with `line N: ...`. |
| `agent-lens timeline <trace.jsonl> [--json] [--no-color]` | Turn-by-turn timeline: turn #, elapsed span/duration, LLM call/response, actions (with args and durations), observations, world events, errors; totals and status. Exit 1 when the trace contains error events. |
| `agent-lens replay <trace.jsonl> --out <replay.html> [--json]` | Single-file HTML replay: canvas 2D grid playback of `move`/`dig`/`place`/`chat`, embedded trace, timeline list, play/pause/step/scrub. Zero network requests. |
| `agent-lens run <tasks.json> --agent <mock\|replay\|name=module> [--out <report.json>] [--seed n] [--trace <file>] [--json]` | Run the benchmark: evaluate each task's checks against the agent's final world state. Exit 0 when every task passes, 1 when any fails/errors. |
| `agent-lens compare <report-a.json> <report-b.json> [--json] [--fail-on-regression]` | Regression diff: pass→fail, fail→pass, score deltas per task, check-level messages, added/removed tasks, summary deltas. `--fail-on-regression` exits 1 on any pass→fail. |
| `agent-lens mcp` | Start the stdio MCP server exposing `agentlens_timeline`, `agentlens_run`, `agentlens_compare`. |
| `agent-lens --help` / `--version` | Usage / version. |

**Exit codes:** `0` success; `1` bad trace, failed benchmark, IO/validation error, timeline with errors, or regression with `--fail-on-regression`; `2` usage error. With `--json`, stdout carries only JSON (errors become `{ "ok": false, "error": "...", "line"?: n }`) and diagnostics go to stderr.

## Trace format (`trace.jsonl`, v1)

One JSON object per line, UTF-8, `\n`-separated. Line 1 is the `meta` record; every following line is an event.

```jsonl
{"type":"meta","version":1,"agent":"demo-agent","task":"wood-01","startedAt":"2026-01-01T00:00:00.000Z","seed":7}
{"t":0,"kind":"llm_call","turn":1,"model":"demo-llm","prompt":"Collect 2 oak_log and go to (4, 64, 3)."}
{"t":80,"kind":"llm_response","turn":1,"text":"Surveying nearby trees first."}
{"t":120,"kind":"action","turn":1,"name":"move","args":{"x":0,"y":64,"z":0},"durationMs":100}
{"t":220,"kind":"observation","turn":1,"text":"Surveyed the area around (0, 64, 0)."}
{"t":240,"kind":"world_event","turn":1,"name":"time_change","data":{"time":"day"}}
{"t":950,"kind":"action","turn":4,"name":"dig","args":{"x":4,"y":64,"z":3,"item":"oak_log","count":2},"durationMs":160}
{"t":1400,"kind":"error","turn":5,"message":"path blocked","code":"MOVE_BLOCKED"}
```

### `meta` (line 1, required)

| Field | Type | Notes |
|---|---|---|
| `type` | `"meta"` | optional marker; a first line with `version` and no `kind` is also recognized |
| `version` | `1` | only version 1 is accepted |
| `agent` | non-empty string | adapter / agent name |
| `task` | non-empty string | task id or free-form label |
| `startedAt` | ISO-8601 string | normalized to UTC (`...Z`) |
| `seed` | finite number or `null` | agent seed, if any |

`record` can synthesize `meta` from `--agent` / `--task` / `--seed` (and `startedAt` defaults to `1970-01-01T00:00:00.000Z`) when the input has no meta line.

### Events (line 2+)

Common fields:

| Field | Type | Notes |
|---|---|---|
| `t` | number >= 0 | **elapsed milliseconds since run start**; must be non-decreasing across the file |
| `kind` | enum | `llm_call`, `llm_response`, `action`, `observation`, `world_event`, `error` |
| `turn` | integer >= 0 | optional on input; `record` fills it (see below) |

| `kind` | Payload |
|---|---|
| `llm_call` | optional `model` (string), `prompt` (string) |
| `llm_response` | optional `text` (string; or `content`), optional `usage` (object) |
| `action` | `name` (non-empty string) + `args` (object), optional `durationMs` >= 0. Adapter-friendly input shapes are normalized by `record`: `{"action":"move","args":{...}}`, `{"action":{"name":"move","args":{...}}}`, flat `{"name":"move","x":1,"y":64,"z":2}`, and `{"to":{"x","y","z"}}` for moves; `chat` accepts `message` as an alias for `text`. |
| `observation` | `text` (string; aliases `observation`, `content`) |
| `world_event` | `name` (non-empty string; alias `event`), optional `data` (any), optional `text` (string) |
| `error` | `message` (string; alias string `error`), optional `code` (string/number), optional `data` |

Validation rules enforced by `record` and every reader: invalid JSON, non-object lines, wrong/missing `kind`, negative/non-numeric `t`, decreasing `t`, invalid `turn`, missing payload fields, and meta on a non-first line all fail with a `TraceError` whose message starts with `line N:`.

**Turn numbering** when `turn` is omitted: each `llm_call` starts a new turn (the first `llm_call` is turn 1); events before the first `llm_call` belong to turn 1; an explicit `turn` value always wins and becomes the new current turn. The mock agent emits exactly one `llm_call` per turn, so turns map 1:1 to agent steps.

### Canonical action vocabulary

These actions drive world-state checks, replay and the replay agent:

| `name` | Required `args` | Effect on world state |
|---|---|---|
| `move` | numeric `x`, `y`, `z` | sets `position` |
| `dig` | numeric `x`, `y`, `z`; optional `item`, positive `count` (default 1) | removes placed block; adds `count` of `item` to `inventory` |
| `place` | numeric `x`, `y`, `z`; optional `block`/`item` (default `"block"`) | records `placedBlocks[x,y,z]`; consumes 1 owned `item` if present |
| `collect` | `item`; optional positive `count` (default 1) | adds `count` to `inventory` |
| `chat` | string `text` | appends to `chat` |

A `world_event` named `chat` with `text` also appends to the chat log. Other action names are accepted in traces (shown in timeline/replay) but do not change state.

## Task checks (`tasks.json`)

```json
{
  "defaultMaxTurns": 8,
  "tasks": [
    {
      "id": "wood-01",
      "goal": "Walk to (4, 64, 3), collect 2 oak_log and say \"logs collected\" in chat.",
      "maxTurns": 8,
      "checks": [
        { "type": "final_position", "x": 4, "y": 64, "z": 3, "tolerance": 0.75 },
        { "type": "has_item", "item": "oak_log", "count": 2 },
        { "type": "chat_contains", "text": "logs collected" }
      ]
    },
    {
      "id": "custom-05",
      "goal": "Walk to (0, 65, 0) and take 1 coal.",
      "maxTurns": 6,
      "checks": [
        { "type": "custom", "path": "inventory.coal", "expect": 1 }
      ]
    }
  ]
}
```

The file is a JSON array of tasks or `{ "tasks": [...], "defaultMaxTurns"?: n }`. Each task: `id` (non-empty string, unique — duplicates get `#2`, `#3`), `goal` (string), `maxTurns` (positive integer, default 8), `checks` (non-empty array). Invalid tasks become `status: "error"` entries; they do not abort the run.

| Check | Fields | Passes when |
|---|---|---|
| `final_position` | `x`, `y`, `z` (or `position: {x,y,z}` / `target: {x,y,z}`), optional `tolerance` (default 1e-6) | final `position` is within tolerance on all three axes of the target; fails if the agent never moved |
| `has_item` | `item`, optional `count` (default 1) | `inventory[item] >= count` |
| `chat_contains` | `text`, optional `caseSensitive` (default `false`) | any chat message contains `text` |
| `custom` | `path` + `expect` (deep equality on dot-path into state), or a `judge`/`fn` function in programmatic API usage | resolved value deep-equals `expect`, or the judge returns `true` / `{ pass, message? }` |

A task passes only when **all** its checks pass. Task `score` = checks passed / checks total (4 decimals); report `summary.score` = mean of task scores.

## Agents

| Agent | Use | Behaviour |
|---|---|---|
| `mock` | `run ... --agent mock [--seed n]` | Pure function of `(task, seed)`. Parses `goal` heuristically (coordinate triple, target item/count, quoted chat text; falls back to `final_position` / `has_item` / `chat_contains` checks). Turn 1 surveys; remaining turns do one step each: move (two legs when budget >= 5 turns), gather 2 items per turn, chat. Same seed => byte-identical report; seeds only change jitter/timings, never pass/fail. |
| `replay` | `run ... --agent replay --trace <trace.jsonl>` | Re-checks a recorded trace against every task, ignoring events with `turn > task.maxTurns`. One recorded trace is replayed against all tasks in v0.1. |
| `name=./module.mjs` | custom adapter | Module default-exports a function or `{ run(task, { seed }) }` returning a canonical trace or JSONL text. See [`src/adapters/README.md`](src/adapters/README.md) for the full adapter interface. |

Seed determinism uses **mulberry32** (`src/agents/mock.js`).

### Report (`report.json`)

`{ version: 1, generatedAt: null, agent, seed, tasksFile, traceFile, summary: { total, passed, failed, score, checksPassed, checksTotal, turns, llmCalls, actions, errors }, tasks: [{ id, goal, seed, agent, status: "pass"|"fail"|"error", pass, turns, maxTurns, llmCalls, actions, durationMs, errors, checks, checksPassed, checksTotal, score, trace: { meta, events }, error? }] }`.

`examples/demo-report.json` is the exact output of `node bin/agent-lens.js run examples/tasks.json --agent mock --seed 0` (4/5 pass: `tight-04` fails on a 2-turn budget; mock's `--seed` does not change pass/fail).

## MCP server

```json
{
  "mcpServers": {
    "agent-lens": { "command": "node", "args": ["/abs/path/to/agent-lens/bin/agent-lens.js", "mcp"] }
  }
}
```

Newline-delimited JSON-RPC 2.0 over stdio; stdout carries protocol messages only, logs go to stderr. Protocol methods: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`. Errors: parse error `-32700`, invalid request `-32600`, unknown method `-32601`, invalid params `-32602`.

| Tool | Arguments | Returns |
|---|---|---|
| `agentlens_timeline` | `{ path }` | `{ ok, file, meta, turns, totals, eventCounts, errors, status }` |
| `agentlens_run` | `{ path, agent?: "mock", seed?: integer }` | `{ ok, ...report }` (mock only; same determinism as the CLI) |
| `agentlens_compare` | `{ a, b }` | `{ ok, a, b, summary, regressions, fixes, scoreChanges, tasks }` |

## Replay HTML

`agent-lens replay` produces a **single self-contained HTML file**: inlined CSS + JavaScript, the trace JSON embedded in a `<script>` block, and a `<canvas>` 2D grid that plays back `move` (agent marker, camera follows), `dig`/`place` (cells), `chat` (overlay), observations, world events and errors. Controls: Play/Pause, Prev/Next, Restart, speed (0.5x–4x), scrubber, clickable event list, keyboard (Space, ←/→). The output contains **no `http://` or `https://` URLs**, no `<script src>`, no `<link href>`, no images, and no network APIs — it opens offline from `file://`.

## Adapter interface

v0.1 does not ship a Mineflayer adapter. To connect a real agent, emit the trace format above (the `record` command validates and normalizes it) or export a `run(task, options)` benchmark adapter. Full contract, accepted payload shapes and examples: [`src/adapters/README.md`](src/adapters/README.md).

## Limits (v0.1)

- **Not an LLM and not a Minecraft client.** No LLM calls, API keys, prompt logic, Mineflayer dependency, or live server connection. All tests and examples are offline.
- **Deterministic mock only.** The mock agent is a keyword-heuristic simulation for testing the harness, not a model of agent capability.
- **Replay is 2D.** The canvas maps `x` → right and `z` → down; `y` is shown in the coordinate label. No 3D view, no textures, no block physics — only `move`/`dig`/`place`/`collect`/`chat` change state.
- **Replay agent uses one trace for all tasks.** Each task applies its own checks and `maxTurns` cut-off to that trace; there is no per-task trace selection yet.
- **Turn counting is structural.** It is derived from `llm_call` events / explicit `turn`, not token or cost accounting.
- **No streaming.** `record` and all readers take complete JSONL files; the MCP server is request/response (no notifications/progress, resources or prompts).
- **Durations are trusted from the trace.** For `agent-lens record`, `t` is whatever the adapter recorded; Agent Lens does not re-time events.

## Development

```
bin/agent-lens.js          CLI entry
src/cli.js                 argument parsing, output, exit codes
src/core/trace.js          trace schema, validation, normalization
src/core/timeline.js       turn aggregation + text formatter
src/core/replay.js         world-state reducer + self-contained HTML
src/core/checks.js         world state + check types
src/core/runner.js         task loading, benchmark runner, report
src/core/compare.js        report diff (pass→fail / fail→pass / score deltas)
src/agents/mock.js         deterministic seeded mock agent
src/agents/replay.js       replay agent
src/adapters/README.md     adapter contract
src/mcp/server.js          stdio MCP server
src/index.js               library exports
examples/                  demo.trace.jsonl, tasks.json, demo-report.json
test/*.test.js             node:test suites (offline)
```

Zero runtime dependencies; Node builtins only. Tests use `node:test` with injected fakes (handlers, agents, streams) and never touch the network.

## License

MIT — see [`LICENSE`](LICENSE).
