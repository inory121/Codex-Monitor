import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { StdioMultiplexer, startBridge, isStdioAppServer, mcpOverrides } from '../src/bridge-host.mjs';
import { BridgeClient } from '../src/bridge-client.mjs';

test('only stdio app-server is wrapped; other CLI calls pass through', () => {
  assert.equal(isStdioAppServer(['-c', 'features.x=true', 'app-server', '--analytics-default-enabled']), true);
  for (const args of [['--version'], ['app-server', 'proxy'], ['app-server', 'generate-json-schema'], ['app-server', '--help'], ['app-server', '--listen', 'unix://'], ['app-server', '--listen=off'], ['exec', 'app-server'], ['-c', 'app-server', '--version']]) {
    assert.equal(isStdioAppServer(args), false, JSON.stringify(args));
  }
});
test('runtime MCP overrides pass token by environment, never command-line value', () => {
  const args = mcpOverrides('C:/Node Path/node.exe', 'pipe');
  assert.ok(args.some(value => value.includes('COMPACTION_BRIDGE_TOKEN')));
  assert.ok(args.some(value => value.includes('env_vars=')));
  assert.ok(args.some(value => value.includes('enabled=true')));
});
test('desktop and internal responses cannot collide; approvals remain intact', async () => {
  const backend = [], desktop = [];
  const mux = new StdioMultiplexer({ writeBackend: message => backend.push(message), writeDesktop: message => desktop.push(message), idPrefix: 'private_' });
  mux.fromDesktop({ method: 'initialized', params: {} });
  mux.fromDesktop({ id: 1, method: 'thread/read', params: { threadId: 'a' } });
  const internal = mux.request('thread/read', { threadId: 'b' });
  assert.equal(backend.at(-1).id, 'private_1');
  mux.fromBackend({ id: 1, result: { thread: { id: 'a' } } });
  mux.fromBackend({ id: 'private_1', result: { thread: { id: 'b' } } });
  assert.equal((await internal).thread.id, 'b');
  const approval = { id: 900, method: 'item/commandExecution/requestApproval', params: { threadId: 'a' } };
  mux.fromBackend(approval); assert.deepEqual(desktop.at(-1), approval);
  mux.fromDesktop({ id: 900, result: { decision: 'decline' } });
  assert.deepEqual(backend.at(-1), { id: 900, result: { decision: 'decline' } });
  assert.equal(desktop.some(message => message.id === 'private_1'), false);
  mux.close();
});
test('pending desktop turn start blocks compaction', async () => {
  const backend = []; const mux = new StdioMultiplexer({ writeBackend: message => backend.push(message), writeDesktop() {} });
  mux.fromDesktop({ method: 'initialized' }); mux.fromDesktop({ id: 1, method: 'turn/start', params: { threadId: 'a' } });
  await assert.rejects(mux.request('thread/compact/start', { threadId: 'a' }), /turn is starting/);
  assert.equal(backend.length, 2); mux.close();
});

test('active backend turn and pending desktop starts block internal continuation', async () => {
  const backend = []; const mux = new StdioMultiplexer({ writeBackend: message => backend.push(message), writeDesktop() {} });
  mux.fromDesktop({ method: 'initialized' });
  mux.fromBackend({ method: 'turn/started', params: { threadId: 'a', turn: { id: 'active' } } });
  for (const method of ['turn/start', 'thread/compact/start']) await assert.rejects(mux.request(method, { threadId: 'a' }), /active turn/);
  assert.equal(mux.getActiveTurnId('a'), 'active');
  mux.fromBackend({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'stale' } } });
  assert.equal(mux.getActiveTurnId('a'), 'active');
  mux.fromBackend({ method: 'turn/completed', params: { threadId: 'a', turn: { id: 'active' } } });
  mux.fromDesktop({ id: 1, method: 'turn/start', params: { threadId: 'a' } });
  mux.fromDesktop({ id: 2, method: 'turn/start', params: { threadId: 'a' } });
  mux.fromBackend({ id: 1, result: {} });
  await assert.rejects(mux.request('turn/start', { threadId: 'a' }), /pending or active/);
  mux.fromBackend({ id: 2, result: {} });
  const operation = mux.request('turn/start', { threadId: 'a' });
  mux.fromBackend({ id: backend.at(-1).id, result: { turn: { id: 'resume' } } });
  assert.equal((await operation).turn.id, 'resume'); mux.close();
});
test('late internal response is consumed after timeout', async () => {
  const desktop = [], backend = [];
  const mux = new StdioMultiplexer({ writeBackend: message => backend.push(message), writeDesktop: message => desktop.push(message), timeoutMs: 20 });
  mux.fromDesktop({ method: 'initialized' });
  await assert.rejects(mux.request('thread/read', { threadId: 'a' }), /timed out/);
  mux.fromBackend({ id: backend.at(-1).id, result: {} });
  assert.equal(desktop.length, 0); mux.close();
});
test('uninitialized backend cannot receive internal commands', async () => {
  const mux = new StdioMultiplexer({ writeBackend() {}, writeDesktop() {} });
  await assert.rejects(mux.request('thread/read', {}), /not initialized/); mux.close();
});
test('successful initialize reply enables bridge without initialized notification', async () => {
  const backend = [], desktop = [];
  const mux = new StdioMultiplexer({ writeBackend: message => backend.push(message), writeDesktop: message => desktop.push(message) });
  mux.fromDesktop({ id: 'init', method: 'initialize', params: {} });
  assert.equal(mux.ready, false);
  mux.fromBackend({ id: 'init', result: {} });
  assert.equal(mux.ready, true);
  const pending = mux.request('thread/read', { threadId: 'a' });
  mux.fromBackend({ id: backend.at(-1).id, result: { thread: { id: 'a' } } });
  assert.equal((await pending).thread.id, 'a');
  assert.deepEqual(desktop, [{ id: 'init', result: {} }]); mux.close();
});
test('failed initialize does not enable bridge', () => {
  const mux = new StdioMultiplexer({ writeBackend() {}, writeDesktop() {} });
  mux.fromDesktop({ id: 1, method: 'initialize', params: {} });
  mux.fromBackend({ id: 1, error: { code: -1, message: 'Initialization rejected' } });
  assert.equal(mux.ready, false); mux.close();
});
test('full named-pipe bridge: auth, same backend, queue, notifications and MCP injection', async () => {
  const input = new PassThrough(), output = new PassThrough(), stderr = new PassThrough();
  const backendMessages = []; let childEnv;
  const fakeChild = new EventEmitter(); fakeChild.pid = 12345;
  fakeChild.stdout = new PassThrough(); fakeChild.stderr = new PassThrough(); fakeChild.stdin = new PassThrough();
  fakeChild.kill = () => {};
  let status = 'active'; let submitted = 0;
  const replies = createInterface({ input: fakeChild.stdin });
  const emit = message => fakeChild.stdout.write(JSON.stringify(message) + '\n');
  replies.on('line', line => {
    const message = JSON.parse(line); backendMessages.push(message);
    if (message.method === 'initialize') emit({ id: message.id, result: {} });
    if (message.method === 'thread/read') emit({ id: message.id, result: { thread: { id: message.params.threadId, status: { type: status } } } });
    if (message.method === 'thread/compact/start') {
      submitted++; emit({ id: message.id, result: {} });
      emit({ method: 'item/started', params: { threadId: 'a', turnId: 'ct', item: { id: 'ci', type: 'contextCompaction' } } });
      emit({ method: 'item/completed', params: { threadId: 'a', turnId: 'ct', item: { id: 'ci', type: 'contextCompaction' } } });
    }
  });
  const host = await startBridge({ args: ['app-server'], realCodex: process.execPath, input, output, errorOutput: stderr, intervalMs: 20,
    spawnBackend(command, args, options) { childEnv = options.env; assert.ok(args.includes('mcp_servers.context_compact.enabled=true')); return fakeChild; }, onExit() {} });
  const client = new BridgeClient({ pipePath: host.pipePath, token: host.token, timeoutMs: 1000 });
  const wrong = new BridgeClient({ pipePath: host.pipePath, token: 'wrong', timeoutMs: 1000 });
  const outputLines = createInterface({ input: output }); const desktopSeen = [];
  outputLines.on('line', line => desktopSeen.push(JSON.parse(line)));
  try {
    assert.equal(childEnv.CODEX_CLI_PATH, process.execPath);
    assert.equal(childEnv.COMPACTION_BRIDGE_PIPE, host.pipePath);
    input.write(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } } }) + '\n');
    input.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
    await assert.rejects(wrong.request('bridge/info'), /closed|disconnected/);
    assert.equal((await client.request('bridge/info')).backendPid, 12345);
    await assert.rejects(client.request('thread/delete', { threadId: 'a' }), /Unsupported/);
    assert.equal((await client.request('compaction/request', { threadId: 'a', reason: 'Milestone' })).state, 'queued');
    await client.request('compaction/arm', { threadId: 'a' });
    assert.equal(submitted, 0);
    status = 'idle'; await host.manager.tick();
    assert.equal(submitted, 1);
    assert.equal((await client.request('compaction/status', { threadId: 'a' })).job.state, 'completed');
    assert.ok(desktopSeen.some(message => message.method === 'item/completed'));
    assert.equal(desktopSeen.some(message => typeof message.id === 'string' && message.id.startsWith(host.mux.idPrefix)), false);
  } finally { wrong.close(); client.close(); host.close(); replies.close(); outputLines.close(); }
});
