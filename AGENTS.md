# AGENTS.md

> 维护协议：本文件由 AI 在每次任务收尾时自动更新（无需用户提醒）——新修 bug、未修问题、新踩的坑、状态变化写回对应章节。规则：稳定编号只追加不覆盖、已废弃标日期、合并重复、不贴大段日志、总行数 ≤400。

## 项目
Agent Lens：面向 LLM Minecraft 智能体的轨迹记录 / 回放 / 微型回归基准 CLI + MCP server（Node 20+ ESM，零运行时依赖，全离线）。
技术栈：Node.js 20+ ESM，仅内置模块，`node --test`。运行环境：Node 24.22（本机）/ CI Node 20、22。包管理器：npm（无第三方依赖）。

## 常用命令
| 场景 | 命令 |
|---|---|
| 安装依赖 | 无需安装（零依赖） |
| 全量测试 | `node --test`（`agent-lens/` 目录下，101 用例） |
| 单测 | `node --test test/<name>.test.js` |
| 时间线 | `node bin/agent-lens.js timeline examples/demo.trace.jsonl [--json]` |
| 回放 HTML | `node bin/agent-lens.js replay examples/demo.trace.jsonl --out replay.html` |
| 基准运行 | `node bin/agent-lens.js run examples/tasks.json --agent mock --out report.json`（exit 1：tight-04 失败） |
| 报告对比 | `node bin/agent-lens.js compare examples/demo-report.json report.json [--fail-on-regression]` |
| 重新生成 demo 报告 | `node bin/agent-lens.js run examples/tasks.json --agent mock --seed 0 --out examples/demo-report.json` |
| MCP server | `node bin/agent-lens.js mcp`（newline-delimited JSON-RPC 2.0） |

## 完成定义（DoD）
1. `node --test` 全绿（离线）
2. replay HTML 无任何 `http://`/`https://` 外链、无 `<script src>`/`<link href>`/`<img src>`
3. 改动 `examples/` 或 mock 行为后重新生成 `examples/demo-report.json` 并保持测试 100% 通过
4. 改 CLI 行为同步更新 `README.md` 与 `src/adapters/README.md`

## 目录地图
- `bin/agent-lens.js` CLI 入口（薄壳）
- `src/cli.js` 参数解析、输出、退出码（0/1/2）、`--json` 纯 JSON
- `src/core/trace.js` trace schema 校验/归一化（`TraceError` 带 `line`）
- `src/core/timeline.js` 回合聚合 + 文本格式化
- `src/core/replay.js` 世界状态 reducer + 自包含 HTML 生成
- `src/core/checks.js` 世界状态 + 四种 check
- `src/core/runner.js` tasks 加载、基准运行、report 构建
- `src/core/compare.js` report diff（pass→fail / fail→pass / score delta）
- `src/agents/mock.js` seeded mock agent（mulberry32）；`src/agents/replay.js` replay agent
- `src/adapters/README.md` 适配器接口契约
- `src/mcp/server.js` stdio MCP server（3 个工具），`createMcpServer({handlers})` 可注入
- `src/index.js` 库导出；`examples/` 演示数据；`test/*.test.js`
- 禁止修改：根目录（上级 `../AGENTS.md`）与其它项目目录

## 代码约定
- 零运行时依赖，纯 ESM；只用 `node:` 内置模块。
- 核心模块不 `console.log`，返回结构化对象；CLI 负责格式化。
- 测试离线：MCP 用注入 handlers / PassThrough；CLI 用注入 `deps` 与内存流；不访问网络。
- 固定时间戳：`meta.startedAt` 用 `2026-01-01T00:00:00.000Z`，`generatedAt: null`，保证跨时区/日期可复现。
- `examples/demo-report.json` 必须与 `run examples/tasks.json --agent mock --seed 0` 输出逐字节一致（测试断言）。
- mock 的 seed 只影响抖动/耗时，不影响 pass/fail（同 seed 同报告，不同 seed 同结果）。

## 禁止事项
- 不得让 replay HTML 出现任何外链或网络 API（测试断言 `https?://`、`fetch`、`XMLHttpRequest` 等一律不存在）。
- 不得修改上级目录或其它项目；不得改根 `AGENTS.md`。
- 不得伪造测试通过数或示例报告；报告数字必须由实际运行生成。

## 流程（Workflows）

### W-01 本地开发与测试
1. `cd agent-lens`
2. 改 `src/**` + 对应 `test/*.test.js`
3. `node --test test/<module>.test.js` 单跑 → `node --test` 全跑
4. 若影响示例：重跑 `run examples/tasks.json --agent mock --seed 0 --out examples/demo-report.json`
5. 冒烟：`timeline`、`replay`、`run`、`compare`、`mcp`（见「常用命令」）

### W-02 重新生成 demo 报告
1. `node bin/agent-lens.js run examples/tasks.json --agent mock --seed 0 --out examples/demo-report.json`
2. 预期 exit 1（tight-04 2 回合预算失败）；`node --test` 验证 `test/runner.test.js` demo 一致性用例

## Bug 台账

### 已修复
| 编号 | 现象 | 根因 | 修复位置 | 验证方式 | 日期 |
|---|---|---|---|---|---|
| BUG-001 | `dig {item,count:2}` 只给 1 个物品，mock 任务 wood-01/stone-02 误失败 | 世界状态 reducer 的 dig 忽略 `args.count`（replay.js 与 checks.js 都是 +1） | `src/core/checks.js` applyEvent、`src/core/replay.js` computeWorldStates 按 `count` 累加 | `test/checks.test.js`、`test/replay.test.js`、`test/runner.test.js`（101/101） | 2026-12-29 |
| BUG-002 | 无 `turn` 且首个事件是显式 `turn:3` 的 llm_call 时，后续自动 turn 变成 2 而不是 4 | `normalizeTrace` 用 `currentTurn===0 ? 1 : +1`，没区分 llm_call 是否已出现 | `src/core/trace.js` normalizeTrace 增加 `llmCallsSeen` 计数 | `test/trace.test.js`「keeps explicit turns and resets the counter」 | 2026-12-29 |
| BUG-003 | `agent=./adapter.mjs` 在 Windows 上 `Cannot load agent module`（`ERR_UNSUPPORTED_ESM_URL_SCHEME c:`） | 把 `C:\...` 当 URL scheme 直接 `import()` | `src/core/runner.js` resolveAgentSpec 用 `pathToFileURL(path.resolve(cwd, modulePath))`，仅 `file:/data:/node:` 视为 URL | `test/cli.test.js` custom adapter 用例 | 2026-12-29 |
| BUG-004 | MCP tools/call 缺参数返回 `isError:true` 结果而非 JSON-RPC -32602 | 参数校验放在 handler try/catch 内 | `src/mcp/server.js` 将必填参数校验移到 try 之前 | `test/mcp.test.js`「validates params…」 | 2026-12-29 |
| BUG-005 | `record --from <无 meta 行> --agent --task` 仍报 `expected the meta record` | `parseTrace` 强制首行 meta，`coerceTrace` 没有合成路径 | `src/core/trace.js` 新增 `parseTraceText`，coerceTrace 在有 agent+task 覆盖时合成 meta | `test/cli.test.js`「record writes canonical JSONL」 | 2026-12-29 |
| BUG-006 | compare 的 `identical` 抛 `added is not defined`；`record --json` 错误丢 `line` | 模板里引用未定义局部变量；catch 包装时丢掉 `err.line` | `src/core/compare.js` 改用 `addedCount/removedCount`；`src/cli.js` runRecord 原样传递 `err.line` | `test/compare.test.js`、`test/cli.test.js`（101/101） | 2026-12-29 |

### 已知未修复
| 编号 | 现象 | 影响范围 | 当前绕过方式 | 阻塞原因 |
|---|---|---|---|---|
| ISSUE-001 | replay agent 用同一条 trace 对全部任务求值，不能按任务选 trace | 多任务基准 | 每个任务单独跑一次 `--trace` | 待确认（v0.1 范围外） |
| ISSUE-002 | replay 画布只用 x/z 平面，`y` 仅显示在坐标标签中 | 回放可视化 | 看 detail 面板 | 待确认（v0.1 2D 设计限制） |
| ISSUE-003 | `agent-lens run` 对 `--agent replay` 只支持单 trace，MCP `agentlens_run` 仅允许 `mock` | MCP 调用方 | 用 CLI 跑 replay | 待确认 |
| ISSUE-004 | 真实 Mineflayer/LLM 适配器未实现，仅定义接口 | 接入真实 agent | 按 `src/adapters/README.md` 自行实现并产出 trace | v0.1 范围外 |

## 踩过的坑
- `node:test` 的 `assert.throws(fn, (err) => err instanceof X && ...)` 失败时会把整个 TraceError 打出来，不容易定位；先 `grep -A` 看 `test at` 行号再改 → 为什么踩：用例里事件 payload 先抛了别的错 → 正确做法：错误用例逐条构造最小输入（PIT-001）
- `import()` 对 Windows 绝对路径报 `ERR_UNSUPPORTED_ESM_URL_SCHEME` → 为什么踩：以为 import 接受绝对路径 → 正确做法：统一 `pathToFileURL(path.resolve(...)).href`，且不要把 `C:` 当 URL scheme（PIT-002）
- 在 Git Bash / Node 里写 `/tmp/...` 会落到 `C:\tmp\...`（不是 `%TEMP%`）→ 为什么踩：Windows 路径语义 → 正确做法：测试里用 `os.tmpdir()` + `fs.mkdtempSync`（PIT-003）
- `--out /dev/null` 在 Windows 上会生成名为 `nul` 的普通文件 → 为什么踩：Git Bash 不拦截 → 正确做法：不要用 `/dev/null` 作输出目标，测试用临时目录；发现后已删除 `nul`（PIT-004）
- 用 bash `node -e "...replace(...)"` 批量改测试文件可行，但先检查是否已存在相同的 import 行避免重复 → 为什么踩：编辑脚本无幂等检查 → 正确做法：改完 `grep` 确认（PIT-005）
- `--json` 错误响应判断用 `args.includes('--json')` 会把 `--json timeline` 误判为 JSON 请求 → 为什么踩：没看首个 token 是否为合法命令 → 正确做法：`COMMAND_OPTIONS[args[0]]` 有 `json` 才启用 JSON 错误（PIT-006）
- Node 20 没有 `import.meta.dirname`（Node 20.11+ 才有，20.0 没有）→ 为什么踩：以为 Node 20 全支持 → 正确做法：测试里用 `fileURLToPath(new URL('.', import.meta.url))`（PIT-007）
- mock 的 `place` 会消耗刚采集的 item 导致 `has_item` 自败 → 为什么踩：把“更真实”当成默认 → 正确做法：mock 只做 move/gather/chat；place 覆盖放 checks/replay 单测（PIT-008）

## 当前状态
- [x] `src/core/trace.js` 严格校验 + 归一化 + `record`
- [x] `src/core/timeline.js` 回合聚合 + 文本/JSON 输出
- [x] `src/core/replay.js` 自包含 HTML（canvas + 内嵌 trace，无外链；内联脚本通过语法与 DOM shim 冒烟）
- [x] `src/core/checks.js` 4 种 check + 状态 reducer
- [x] `src/core/runner.js` + `src/agents/mock.js` + `src/agents/replay.js`（seeded、确定性）
- [x] `src/core/compare.js` pass→fail / fail→pass / score delta / check 级变化
- [x] `src/cli.js` + `bin/agent-lens.js`（0/1/2 退出码、`--json`）
- [x] `src/mcp/server.js`（initialize / tools/list 3 工具 / tools/call / 错误码）
- [x] `examples/demo.trace.jsonl`（23 事件/5 回合）、`examples/tasks.json`（5 任务）、`examples/demo-report.json`
- [x] `README.md`（中英）、`src/adapters/README.md`、`LICENSE`、`.gitignore`、`.github/workflows/ci.yml`
- [x] `node --test` **101/101 通过**（2026-12-29）
- [ ] 未建 git 仓库、未推送 GitHub（任务未要求）

**下一步（按优先级）**
1. 真实 Mineflayer + LLM 适配器按 `src/adapters/README.md` 接入并产出真实 `trace.jsonl`
2. 扩展 replay agent 支持多 trace / 按 task 选择
3. 补齐 `src/mcp/server.js` 对 `replay` 的只读工具（若 MCP 调用方需要）
