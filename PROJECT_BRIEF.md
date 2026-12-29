# Project brief: Agent Lens (`agent-lens`)

## Product
Agent Lens is an open-source **trace recorder, replayer and tiny regression benchmark for LLM Minecraft agents** (Node 20+ ESM, zero deps). Problem: long-horizon MC agents (Mineflayer-based) are expensive and hard to debug; no open unified trace of LLM calls + actions + observations + world events, no replay, no regression suite.

## v0.1 scope (deterministic, offline, no real LLM/network)
- **Trace format** (`trace.jsonl`, one JSON object per line): `{t, kind:"llm_call"|"llm_response"|"action"|"observation"|"world_event"|"error", ...payload}`; plus a `meta` first line `{version:1, agent, task, startedAt, seed}`.
- `agent-lens record --from <script.jsonl> --out <trace.jsonl>` — ingest a provided event stream (from an adapter) and validate/normalize it.
- `agent-lens timeline <trace.jsonl> [--json]` — human-readable timeline (turn number, actions, observations, errors, durations).
- `agent-lens replay <trace.jsonl> --out <replay.html>` — self-contained single-file HTML (no CDN, no network) showing timeline + a 2D canvas grid playback of movement/actions (parse simple action payloads like `move {x,y,z}`, `dig`, `place`, `chat`). Must work from `file://`.
- `agent-lens run <tasks.json> --agent <mock|...> --out <report.json>` — tiny benchmark runner: tasks have `{id, goal, maxTurns, checks:[{type:"final_position"|"has_item"|"chat_contains"|"custom", ...}]}`; ships a **mock agent** (deterministic, seeded) and a **replay agent** (runs a recorded trace against task checks). Real Mineflayer adapter is out of scope for v0.1 but define the adapter interface in `src/adapters/README.md`.
- `agent-lens compare <report-a.json> <report-b.json>` — regression diff: pass→fail / fail→pass / score deltas per task.
- `agent-lens mcp` — stdio MCP server exposing `agentlens_timeline`, `agentlens_compare`, `agentlens_run` (with `agent:"mock"`).
- Sample: `examples/demo.trace.jsonl` (hand-written 15-25 events), `examples/tasks.json`, `examples/demo-report.json`.

## Deliverable (repo root)
- `bin/agent-lens.js`, `src/cli.js`, `src/core/{trace,timeline,replay,runner,compare,checks}.js`, `src/agents/{mock,replay}.js`, `src/mcp/server.js`, `src/index.js`, `package.json` (type module; `test`: `node --test`), `README.md` (中文 + English, quick start, trace schema, adapter interface, limits: not an LLM, no real MC connection in v0.1), `LICENSE` (MIT), `.gitignore`, `.github/workflows/ci.yml`.
- Zero runtime deps. Tests `test/*.test.js` with `node:test`: schema validation errors, timeline formatting, replay HTML contains canvas + embedded trace data and no external URLs (assert no `http://`/`https://` script/link), runner mock determinism (same seed → same report), checks pass/fail, compare diffs, CLI exit codes 0/1/2 + `--json`, MCP initialize/tools/list/tools/call.
- Determinism: seeded RNG (mulberry32 or similar), fixed timestamps in examples.
- Report back: files, test command + counts, open issues.
