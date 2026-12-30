import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { AppServerClient } from '../src/rpc.mjs';

test('real stdio proxy round trip and request timeout', async () => {
  const fixture = fileURLToPath(new URL('./fake-proxy.mjs', import.meta.url));
  let observed;
  const client = new AppServerClient({ socketPath: fileURLToPath(new URL('./fake.sock', import.meta.url)), timeoutMs: 500,
    spawnProcess(command, args, options) { observed = args; return spawn(process.execPath, [fixture], options); } });
  try {
    assert.equal((await client.request('thread/read', { threadId: 'a' })).thread.id, 'a');
    assert.deepEqual(observed.slice(0, 3), ['app-server', 'proxy', '--sock']);
    await assert.rejects(client.request('no-reply', {}), /timed out/);
    assert.equal(client.pending.size, 0);
  } finally { client.close(); }
});

test('missing endpoint does not start a new app-server', async () => {
  const client = new AppServerClient({ spawnProcess() { throw new Error('Must not spawn'); } });
  await assert.rejects(client.connect(), /No endpoint/);
  client.close();
});

test('MCP initialization, tool discovery, malformed input and unavailable backend', async () => {
  const proc = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, COMPACTION_APP_SERVER_SOCKET: '', COMPACTION_ALLOW_ENV_THREAD_ID: '', COMPACTION_BRIDGE_PIPE: '', COMPACTION_BRIDGE_TOKEN: '' }, windowsHide: true });
  const lines = createInterface({ input: proc.stdout });
  const pending = new Map();
  lines.on('line', line => { const message = JSON.parse(line); pending.get(message.id)?.(message); pending.delete(message.id); });
  const send = message => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('MCP test timeout')), 3000);
    pending.set(message.id, result => { clearTimeout(timer); resolve(result); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  });
  try {
    assert.equal((await send({ id: 0, method: 'tools/list' })).error.code, -32002);
    assert.ok((await send({ id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })).result.capabilities.tools);
    const toolList = (await send({ id: 2, method: 'tools/list' })).result.tools;
    assert.equal(toolList.length, 2);
    assert.equal(toolList.find(tool => tool.name === 'request_context_compaction').inputSchema.properties.remainingTasks.maxLength, 12000);
    const reply = await send({ id: 3, method: 'tools/call', params: { name: 'request_context_compaction', arguments: { reason: 'Milestone' }, _meta: { 'x-codex-turn-metadata': { thread_id: 'a' } } } });
    assert.equal(reply.result.isError, true);
    assert.match(reply.result.content[0].text, /No endpoint/);
    const missing = await send({ id: 4, method: 'tools/call', params: { name: 'get_context_compaction_status', arguments: {} } });
    assert.match(missing.result.content[0].text, /metadata missing/);
    assert.equal((await send({ id: 5, method: 'unknown' })).error.code, -32601);
    assert.equal((await send({ id: 6, method: 'tools/call', params: { name: 'request_context_compaction', arguments: { reason: 'x', threadId: 'other' }, _meta: { thread_id: 'a' } } })).result.isError, true);
    const unsupported = await send({ id: 7, method: 'tools/call', params: { name: 'request_context_compaction', arguments: { reason: 'x', remainingTasks: 'Continue testing' }, _meta: { thread_id: 'a' } } });
    assert.equal(unsupported.result.isError, true);
    assert.match(unsupported.result.content[0].text, /stdio bridge/);
  } finally { lines.close(); proc.kill(); }
});
