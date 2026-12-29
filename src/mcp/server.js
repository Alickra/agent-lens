/**
 * Agent Lens stdio MCP server.
 *
 * Transport: newline-delimited JSON-RPC 2.0 on stdin/stdout.
 * stdout carries protocol messages only; diagnostics go to stderr.
 *
 * Tools:
 *   agentlens_timeline  { path }                         → timeline summary
 *   agentlens_run       { path, agent?: "mock", seed? }  → benchmark report (mock only in v0.1)
 *   agentlens_compare   { a, b }                         → regression diff of two reports
 *
 * `createMcpServer({ handlers })` accepts injected tool handlers keyed by tool
 * name (for tests). `handleMessage(msg)` resolves to a JSON-RPC response object,
 * or `null` for notifications.
 */

import path from 'node:path';

const SERVER_NAME = 'agent-lens';
const SERVER_VERSION = '0.1.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'agentlens_timeline',
    description:
      'Read a trace.jsonl and return its turn-by-turn timeline: turns, LLM calls, actions, observations, world events, errors and durations.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to a trace.jsonl file' },
      },
      required: ['path'],
    },
  },
  {
    name: 'agentlens_run',
    description:
      'Run the offline benchmark over tasks.json with the deterministic mock agent (v0.1 only supports agent "mock") and return the JSON report.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path to tasks.json' },
        agent: {
          type: 'string',
          description: 'Agent name. Only "mock" runs without a recorded trace in v0.1 (default: mock)',
          enum: ['mock'],
        },
        seed: { type: 'integer', description: 'Seed for the mock agent (default: 0)' },
      },
      required: ['path'],
    },
  },
  {
    name: 'agentlens_compare',
    description:
      'Compare two report JSON files and return pass→fail regressions, fail→pass fixes and per-task score deltas.',
    inputSchema: {
      type: 'object',
      properties: {
        a: { type: 'string', description: 'Path to the baseline report.json' },
        b: { type: 'string', description: 'Path to the candidate report.json' },
      },
      required: ['a', 'b'],
    },
  },
];

const TOOL_NAMES = new Set(TOOLS.map((tool) => tool.name));

/** Default handlers lazily import core modules so import stays side-effect free. */
const DEFAULT_HANDLERS = {
  async agentlens_timeline(args) {
    const { readTraceFile } = await import('../core/trace.js');
    const { buildTimeline } = await import('../core/timeline.js');
    const file = path.resolve(String(args.path));
    const trace = await readTraceFile(file);
    const timeline = buildTimeline(trace);
    return { ok: true, file, ...timeline };
  },
  async agentlens_run(args) {
    const agent = args.agent === undefined ? 'mock' : String(args.agent);
    if (agent !== 'mock' && agent !== 'replay') {
      throw new Error(`Unsupported agent "${agent}" (v0.1 MCP server supports "mock" and "replay")`);
    }
    if (agent === 'replay') {
      throw new Error('The replay agent needs a recorded trace; use the CLI: agent-lens run <tasks.json> --agent replay --trace <trace.jsonl>');
    }
    const { readTasksFile, runBenchmark } = await import('../core/runner.js');
    const tasksPath = String(args.path);
    const { tasks, defaultMaxTurns } = await readTasksFile(path.resolve(tasksPath));
    let seed = 0;
    if (args.seed !== undefined) {
      const n = Number(args.seed);
      if (!Number.isFinite(n) || !Number.isInteger(n)) throw new Error('seed must be an integer');
      seed = n;
    }
    const report = await runBenchmark(
      { tasks, defaultMaxTurns },
      { agent: 'mock', seed, tasksFile: tasksPath, generatedAt: null },
    );
    return { ok: report.summary.failed === 0, ...report };
  },
  async agentlens_compare(args) {
    const { compareReportFiles } = await import('../core/compare.js');
    const a = path.resolve(String(args.a));
    const b = path.resolve(String(args.b));
    const diff = compareReportFiles(a, b);
    return { ok: true, a, b, ...diff };
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorResponse(id, code, message, data) {
  const response = { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
  if (data !== undefined) response.error.data = data;
  return response;
}

function errorText(err) {
  if (err instanceof Error && typeof err.message === 'string' && err.message) return err.message;
  return String(err);
}

/**
 * Create an MCP server instance with JSON-RPC message handling and a stdio loop.
 * @param {{ handlers?: Record<string, (args: Record<string, any>) => any> }} [options]
 * @returns {{ handleMessage(msg: string | object): Promise<object | null>, start(stdin: NodeJS.ReadableStream, stdout: NodeJS.WritableStream): Promise<void>, tools: typeof TOOLS }}
 */
export function createMcpServer({ handlers = {} } = {}) {
  /** @type {Record<string, (args: Record<string, any>) => any>} */
  const resolvedHandlers = { ...DEFAULT_HANDLERS };
  if (handlers && typeof handlers === 'object') {
    for (const [name, handler] of Object.entries(handlers)) {
      if (typeof handler === 'function') resolvedHandlers[name] = handler;
    }
  }

  async function handleMessage(raw) {
    let msg = raw;
    if (typeof raw === 'string') {
      try {
        msg = JSON.parse(raw);
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    } else if (typeof Buffer !== 'undefined' && Buffer.isBuffer(raw)) {
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch (err) {
        return errorResponse(null, -32700, `Parse error: ${errorText(err)}`);
      }
    }

    if (!isPlainObject(msg)) {
      return errorResponse(null, -32600, 'Invalid Request: expected a JSON object');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const id = hasId ? msg.id : null;
    const method = msg.method;
    const params = isPlainObject(msg.params) ? msg.params : {};

    if (typeof method !== 'string' || method.length === 0) {
      return errorResponse(id, -32600, 'Invalid Request: missing method');
    }

    if (method === 'notifications/initialized') return null;
    if (!hasId) return null;

    try {
      switch (method) {
        case 'initialize':
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
                  ? params.protocolVersion
                  : DEFAULT_PROTOCOL_VERSION,
              capabilities: { tools: {} },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
            },
          };

        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };

        case 'tools/list':
          return { jsonrpc: '2.0', id, result: { tools: TOOLS } };

        case 'tools/call': {
          const name = params.name;
          if (typeof name !== 'string' || name.length === 0) {
            return errorResponse(id, -32602, 'Invalid params: tools/call requires a tool name');
          }
          if (!TOOL_NAMES.has(name)) return errorResponse(id, -32602, `Unknown tool: ${name}`);
          const handler = resolvedHandlers[name];
          if (typeof handler !== 'function') {
            return errorResponse(id, -32601, `Tool handler not available: ${name}`);
          }
          const args = isPlainObject(params.arguments) ? params.arguments : {};
          // Parameter-shape errors are JSON-RPC invalid-params errors; failures
          // inside the handler itself become tool results with isError: true.
          const required = name === 'agentlens_compare' ? ['a', 'b'] : ['path'];
          for (const key of required) {
            if (typeof args[key] !== 'string' || args[key].trim() === '') {
              return errorResponse(id, -32602, `Invalid params: missing required "${key}" string`);
            }
          }
          try {
            const result = await handler(args);
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(result === undefined ? null : result) }],
                isError: false,
              },
            };
          } catch (err) {
            return {
              jsonrpc: '2.0',
              id,
              result: { content: [{ type: 'text', text: `Error: ${errorText(err)}` }], isError: true },
            };
          }
        }

        default:
          return errorResponse(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      return errorResponse(id, -32603, `Internal error: ${errorText(err)}`);
    }
  }

  function start(stdin, stdout) {
    return new Promise((resolve) => {
      let buffer = '';
      let queue = Promise.resolve();
      let finished = false;

      const finish = () => {
        if (finished) return;
        finished = true;
        queue.then(
          () => resolve(),
          () => resolve(),
        );
      };

      const writeResponse = (response) => {
        if (!response) return;
        try {
          stdout.write(`${JSON.stringify(response)}\n`);
        } catch (err) {
          process.stderr.write(`agent-lens mcp: failed to write response: ${errorText(err)}\n`);
        }
      };

      const enqueueLine = (rawLine) => {
        const line = rawLine.replace(/\r$/, '').trim();
        if (!line) return;
        queue = queue.then(async () => {
          let response = null;
          try {
            response = await handleMessage(line);
          } catch (err) {
            response = errorResponse(null, -32603, `Internal error: ${errorText(err)}`);
          }
          writeResponse(response);
        });
        queue = queue.catch((err) => {
          process.stderr.write(`agent-lens mcp: line processing failed: ${errorText(err)}\n`);
        });
      };

      const drainBuffer = () => {
        let idx = buffer.indexOf('\n');
        while (idx !== -1) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 1);
          enqueueLine(line);
          idx = buffer.indexOf('\n');
        }
      };

      const onData = (chunk) => {
        buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        drainBuffer();
      };

      const flushLeftover = () => {
        if (buffer.length > 0) {
          const leftover = buffer;
          buffer = '';
          enqueueLine(leftover);
        }
        finish();
      };

      if (typeof stdin.setEncoding === 'function') {
        try {
          stdin.setEncoding('utf8');
        } catch {
          // Some custom streams are not encodable; fall back to Buffer#toString.
        }
      }
      stdin.on('data', onData);
      stdin.once('end', flushLeftover);
      stdin.once('close', flushLeftover);
      stdin.once('error', (err) => {
        process.stderr.write(`agent-lens mcp: stdin error: ${errorText(err)}\n`);
        finish();
      });
    });
  }

  return { handleMessage, start, tools: TOOLS };
}

/**
 * Start the MCP server on the process's stdin/stdout.
 * Diagnostic output goes to stderr only.
 */
export async function startMcpServer() {
  const server = createMcpServer();
  process.stderr.write(`agent-lens mcp: listening on stdio (${TOOLS.length} tools)\n`);
  await server.start(process.stdin, process.stdout);
}
