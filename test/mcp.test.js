import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const __dirname = fileURLToPath(new URL('.', import.meta.url));
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createMcpServer, startMcpServer } from '../src/mcp/server.js';

const EXAMPLES = path.join(__dirname, '..', 'examples');
const SERVER = path.join(__dirname, '..', 'src', 'mcp', 'server.js');

function parseLine(line) {
  return JSON.parse(line);
}

test('initialize returns protocol version, tools capability and server info', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', clientInfo: { name: 't', version: '1' } },
  });
  assert.deepEqual(res, {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: { name: 'agent-lens', version: '0.1.0' },
    },
  });
  const fallback = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'initialize' });
  assert.equal(fallback.result.protocolVersion, '2024-11-05');
  // Accepts string and Buffer input too.
  const viaString = await server.handleMessage(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }));
  assert.deepEqual(viaString.result, {});
  const viaBuffer = await server.handleMessage(Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' })));
  assert.equal(viaBuffer.id, 4);
});

test('notifications/initialized and id-less notifications produce no response', async () => {
  const server = createMcpServer();
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'tools/list' }), null, 'id-less tools/list is a notification');
});

test('tools/list exposes agentlens_timeline, agentlens_run and agentlens_compare with schemas', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 'list', method: 'tools/list' });
  const tools = res.result.tools;
  assert.equal(tools.length, 3);
  assert.deepEqual(tools.map((t) => t.name), ['agentlens_timeline', 'agentlens_run', 'agentlens_compare']);
  for (const tool of tools) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, undefined);
    assert.ok(tool.description.length > 20);
  }
  const timeline = tools.find((t) => t.name === 'agentlens_timeline');
  assert.deepEqual(timeline.inputSchema.required, ['path']);
  assert.equal(timeline.inputSchema.properties.path.type, 'string');
  const run = tools.find((t) => t.name === 'agentlens_run');
  assert.deepEqual(run.inputSchema.required, ['path']);
  assert.equal(run.inputSchema.properties.agent.enum[0], 'mock');
  assert.equal(run.inputSchema.properties.seed.type, 'integer');
  const compare = tools.find((t) => t.name === 'agentlens_compare');
  assert.deepEqual(compare.inputSchema.required, ['a', 'b']);
  assert.deepEqual(Object.keys(compare.inputSchema.properties).sort(), ['a', 'b']);
});

test('tools/call agentlens_timeline returns the timeline JSON as text content', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'agentlens_timeline', arguments: { path: path.join(EXAMPLES, 'demo.trace.jsonl') } },
  });
  assert.equal(res.result.isError, false);
  assert.equal(res.result.content[0].type, 'text');
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.meta.agent, 'demo-agent');
  assert.equal(payload.turns.length, 5);
  assert.equal(payload.totals.actions, 5);
  assert.equal(payload.status, 'ok');
});

test('tools/call agentlens_run runs the deterministic mock benchmark', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: path.join(EXAMPLES, 'tasks.json'), seed: 0 } },
  });
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.ok, false, 'tight-04 fails for the mock agent');
  assert.equal(payload.summary.passed, 4);
  assert.equal(payload.summary.total, 5);
  assert.equal(payload.agent, 'mock');
  assert.equal(payload.seed, 0);
  assert.equal(payload.tasks.length, 5);
  const demo = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo-report.json'), 'utf8'));
  assert.deepEqual(payload.tasks, demo.tasks);
  assert.deepEqual(payload.summary, demo.summary);

  // Same seed → identical text output.
  const again = await server.handleMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: path.join(EXAMPLES, 'tasks.json'), seed: 0 } },
  });
  assert.equal(again.result.content[0].text, res.result.content[0].text);
});

test('tools/call agentlens_run rejects unsupported agents as a tool error', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: path.join(EXAMPLES, 'tasks.json'), agent: 'gpt' } },
  });
  assert.equal(res.result.isError, true);
  assert.match(res.result.content[0].text, /Unsupported agent "gpt"/);
  const replay = await server.handleMessage({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: path.join(EXAMPLES, 'tasks.json'), agent: 'replay' } },
  });
  assert.equal(replay.result.isError, true);
  assert.match(replay.result.content[0].text, /replay agent needs a recorded trace/);
  const badSeed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 15,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: path.join(EXAMPLES, 'tasks.json'), seed: 1.5 } },
  });
  assert.equal(badSeed.result.isError, true);
  assert.match(badSeed.result.content[0].text, /seed must be an integer/);
});

test('tools/call agentlens_compare returns regressions and fixes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-lens-mcp-'));
  const a = path.join(dir, 'a.json');
  const b = path.join(dir, 'b.json');
  const base = JSON.parse(fs.readFileSync(path.join(EXAMPLES, 'demo-report.json'), 'utf8'));
  fs.writeFileSync(a, JSON.stringify(base), 'utf8');
  const changed = structuredClone(base);
  changed.tasks[0].pass = false;
  changed.tasks[0].status = 'fail';
  changed.tasks[0].checks[0].pass = false;
  changed.tasks[3].pass = true;
  changed.tasks[3].status = 'pass';
  changed.tasks[3].checks = changed.tasks[3].checks.map((check) => ({ ...check, pass: true }));
  fs.writeFileSync(b, JSON.stringify(changed), 'utf8');

  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 20,
    method: 'tools/call',
    params: { name: 'agentlens_compare', arguments: { a, b } },
  });
  assert.equal(res.result.isError, false);
  const payload = JSON.parse(res.result.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.regressions.length, 1);
  assert.equal(payload.regressions[0].id, 'wood-01');
  assert.equal(payload.fixes.length, 1);
  assert.equal(payload.fixes[0].id, 'tight-04');
});

test('tools/call validates params and turns handler exceptions into isError results', async () => {
  const server = createMcpServer({
    handlers: {
      agentlens_timeline: () => {
        throw new Error('boom');
      },
    },
  });
  const missing = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'agentlens_timeline', arguments: {} },
  });
  assert.equal(missing.error.code, -32602);
  assert.match(missing.error.message, /missing required "path"/);

  const compareMissing = await server.handleMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'agentlens_compare', arguments: { a: 'x' } },
  });
  assert.equal(compareMissing.error.code, -32602);
  assert.match(compareMissing.error.message, /missing required "b"/);

  const thrown = await server.handleMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'agentlens_timeline', arguments: { path: 'x' } },
  });
  assert.equal(thrown.result.isError, true);
  assert.match(thrown.result.content[0].text, /Error: boom/);

  const unknownTool = await server.handleMessage({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'nope', arguments: {} },
  });
  assert.equal(unknownTool.error.code, -32602);
  assert.match(unknownTool.error.message, /Unknown tool: nope/);

  const noName = await server.handleMessage({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: {} });
  assert.equal(noName.error.code, -32602);
});

test('injected handlers replace default implementations and receive arguments', async () => {
  const calls = [];
  const server = createMcpServer({
    handlers: {
      agentlens_timeline: (args) => {
        calls.push(args);
        return { ok: true, custom: 'timeline', path: args.path };
      },
      agentlens_run: (args) => ({ ok: true, custom: 'run', args }),
    },
  });
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: { name: 'agentlens_timeline', arguments: { path: 'somewhere.jsonl' } },
  });
  assert.deepEqual(JSON.parse(res.result.content[0].text), { ok: true, custom: 'timeline', path: 'somewhere.jsonl' });
  assert.deepEqual(calls, [{ path: 'somewhere.jsonl' }]);
  const run = await server.handleMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: { name: 'agentlens_run', arguments: { path: 'tasks.json', seed: 3 } },
  });
  assert.deepEqual(JSON.parse(run.result.content[0].text), { ok: true, custom: 'run', args: { path: 'tasks.json', seed: 3 } });
});

test('JSON-RPC errors: parse error -32700, invalid request -32600, unknown method -32601', async () => {
  const server = createMcpServer();
  const parse = await server.handleMessage('{not json');
  assert.equal(parse.jsonrpc, '2.0');
  assert.equal(parse.id, null);
  assert.equal(parse.error.code, -32700);
  assert.match(parse.error.message, /Parse error/);

  const notObject = await server.handleMessage('42');
  assert.equal(notObject.error.code, -32600);
  const noMethod = await server.handleMessage({ jsonrpc: '2.0', id: 1 });
  assert.equal(noMethod.error.code, -32600);
  const unknown = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/list' });
  assert.equal(unknown.error.code, -32601);
  assert.match(unknown.error.message, /Method not found: resources\/list/);
});

test('stdio loop handles chunked lines, blank lines, CRLF and a final unterminated line', async () => {
  const server = createMcpServer();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const received = [];
  stdout.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() !== '') received.push(parseLine(line));
    }
  });
  const done = server.start(stdin, stdout);

  // Write one message in two chunks (split inside JSON), then blank line,
  // then a second message with CRLF, then a final message without newline.
  const first = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  stdin.write(first.slice(0, 12));
  stdin.write(`${first.slice(12)}\n\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\r\n`);
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
  stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })); // no trailing newline
  stdin.end();
  await done;

  assert.equal(received.length, 3, 'notification and blank lines produce no response');
  assert.equal(received[0].id, 1);
  assert.equal(received[0].result.serverInfo.name, 'agent-lens');
  assert.equal(received[1].id, 2);
  assert.equal(received[1].result.tools.length, 3);
  assert.equal(received[2].id, 3);
  assert.deepEqual(received[2].result, {});
});

test('stdio loop responds with -32700 to a malformed line and keeps processing', async () => {
  const server = createMcpServer();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const received = [];
  stdout.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) if (line.trim() !== '') received.push(parseLine(line));
  });
  const done = server.start(stdin, stdout);
  stdin.write('not json at all\n');
  stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
  stdin.end();
  await done;
  assert.equal(received.length, 2);
  assert.equal(received[0].error.code, -32700);
  assert.equal(received[1].id, 7);
  assert.deepEqual(received[1].result, {});
});

test('mcp server module starts as a real stdio child process and answers initialize + tools/list', async () => {
  const { spawn } = await import('node:child_process');
  const BIN = path.join(__dirname, '..', 'bin', 'agent-lens.js');
  const child = spawn(process.execPath, [BIN, 'mcp'], { stdio: ['pipe', 'pipe', 'pipe'] });
  void SERVER;
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => {
    stdout += c;
  });
  child.stderr.on('data', (c) => {
    stderr += c;
  });
  const lines = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  ];
  child.stdin.write(`${lines.join('\n')}\n`);
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 0);
  assert.match(stderr, /agent-lens mcp: listening on stdio \(3 tools\)/);
  const responses = stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
  assert.equal(responses.length, 2);
  assert.equal(responses[0].result.serverInfo.name, 'agent-lens');
  assert.deepEqual(
    responses[1].result.tools.map((t) => t.name),
    ['agentlens_timeline', 'agentlens_run', 'agentlens_compare'],
  );
  // stdout must contain JSON-RPC only (no log lines).
  for (const line of stdout.split('\n').filter((l) => l.trim() !== '')) {
    assert.equal(typeof JSON.parse(line).jsonrpc, 'string');
  }
});

test('startMcpServer resolves after stdin ends', async () => {
  // Exercise startMcpServer against a mock stdio by replacing process streams temporarily.
  const originalIn = process.stdin;
  const originalOut = process.stdout;
  const originalWrite = process.stderr.write;
  const errChunks = [];
  const outChunks = [];
  const fakeIn = new PassThrough();
  const fakeOut = new PassThrough();
  fakeOut.on('data', (c) => outChunks.push(String(c)));
  Object.defineProperty(process, 'stdin', { value: fakeIn, configurable: true });
  Object.defineProperty(process, 'stdout', { value: fakeOut, configurable: true });
  process.stderr.write = (chunk) => {
    errChunks.push(String(chunk));
    return true;
  };
  try {
    const running = startMcpServer();
    fakeIn.write(`${JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'sing' })}\n`);
    fakeIn.end();
    await running;
  } finally {
    Object.defineProperty(process, 'stdin', { value: originalIn, configurable: true });
    Object.defineProperty(process, 'stdout', { value: originalOut, configurable: true });
    process.stderr.write = originalWrite;
  }
  assert.match(errChunks.join(''), /agent-lens mcp: listening on stdio/);
  const response = parseLine(outChunks.join('').trim());
  assert.equal(response.id, 99);
  assert.equal(response.error.code, -32601);
});
