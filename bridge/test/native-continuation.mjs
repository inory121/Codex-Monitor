// Exercise the real CLI, native launcher, bridge and MCP with synthetic inference.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const home = fs.mkdtempSync(path.join(tmpdir(), 'codex-continuation-smoke-'));
const checkpoint = 'Goal: validate automatic continuation. Completed: recorded this checkpoint. Remaining: report CONTINUATION_OK. Constraint: use no tools after continuation.';
const pending = new Map(), events = [], sockets = new Set();
let child, lines, sequence = 0, inferenceCount = 0, checkpointReturned = false, checkpointReceived = false;
let providerError, unexpectedResponses = 0;
const send = message => child.stdin.write(JSON.stringify(message) + '\n');
function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 15000);
    pending.set(id, { timer, resolve, reject }); send({ id, method, params });
  });
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (providerError) throw providerError;
    if (Date.now() > deadline) throw new Error('Continuation smoke observation timed out');
    await delay(50);
  }
}
function respond(res, item, id) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const emit = data => res.write(`data: ${JSON.stringify(data)}\n\n`);
  emit({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit({ type: 'response.output_item.added', output_index: 0, item });
  if (item.type === 'message') {
    emit({ type: 'response.content_part.added', item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
    emit({ type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: item.content[0].text });
    emit({ type: 'response.output_text.done', item_id: item.id, output_index: 0, content_index: 0, text: item.content[0].text });
  }
  emit({ type: 'response.output_item.done', output_index: 0, item });
  emit({ type: 'response.completed', response: { id, object: 'response', status: 'completed', output: [item], usage: { input_tokens: 20, output_tokens: 10, total_tokens: 30 } } });
  res.end();
}
function textItem(text, index) {
  return { type: 'message', id: `message_${index}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
}
const provider = http.createServer((req, res) => {
  let body = ''; req.setEncoding('utf8');
  req.on('data', chunk => { body += chunk; if (body.length > 4 * 1024 * 1024) req.destroy(); });
  req.on('end', () => {
    try {
      const input = JSON.parse(body); const index = ++inferenceCount;
      if (index === 1) {
        const tool = input.tools?.flatMap(group => group.type === 'namespace' ? group.tools.map(tool => ({ ...tool, namespace: group.name })) : [group])
          .find(tool => (tool.name ?? tool.function?.name ?? '').includes('request_context_compaction'));
        assert.ok(tool, 'Compaction MCP tool was not exposed to the model provider');
        respond(res, { type: 'function_call', id: 'checkpoint_item', call_id: 'checkpoint_call',
          name: tool.name ?? tool.function.name, ...(tool.namespace ? { namespace: tool.namespace } : {}),
          arguments: JSON.stringify({ reason: 'Synthetic milestone', remainingTasks: checkpoint }) }, `response_${index}`);
      } else if (index === 2) {
        const output = input.input?.find(item => item.type === 'function_call_output' && item.call_id === 'checkpoint_call');
        assert.ok(output, 'Model did not receive the MCP result');
        checkpointReturned = JSON.stringify(output).includes('queued') && JSON.stringify(output).includes(checkpoint);
        assert.ok(checkpointReturned, 'Queued result did not preserve the checkpoint');
        respond(res, textItem('Checkpoint saved. Ending this turn for compaction.', index), `response_${index}`);
      } else if (index === 3) {
        respond(res, textItem('The original task is to validate automatic continuation. The remaining task is to report CONTINUATION_OK.', index), `response_${index}`);
      } else if (index === 4) {
        checkpointReceived = JSON.stringify(input.input).includes(checkpoint) && JSON.stringify(input.input).includes('自动续跑');
        assert.ok(checkpointReceived, 'Automatic continuation did not receive the saved task');
        respond(res, textItem('CONTINUATION_OK', index), `response_${index}`);
      } else throw new Error('Unexpected extra model request');
    } catch (error) { providerError = error; res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":{"message":"Synthetic provider validation failed"}}'); }
  });
});
provider.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise((resolve, reject) => { provider.once('error', reject); provider.listen(0, '127.0.0.1', resolve); });
try {
  const overrides = ['features.code_mode_host=false', 'model_provider="continuation_probe"', 'model="mock-model"',
    'model_providers.continuation_probe.name="Local continuation probe"',
    `model_providers.continuation_probe.base_url="http://127.0.0.1:${provider.address().port}/v1"`,
    'model_providers.continuation_probe.wire_api="responses"', 'model_providers.continuation_probe.requires_openai_auth=false',
    'model_providers.continuation_probe.supports_websockets=false', 'model_context_window=1000000', 'model_auto_compact_token_limit=900000'];
  const env = { ...process.env, CODEX_HOME: home };
  for (const key of ['COMPACTION_BRIDGE_PIPE', 'COMPACTION_BRIDGE_TOKEN', 'COMPACTION_BRIDGE_DIAGNOSTICS_DIR']) delete env[key];
  child = spawn(path.join(root, 'bin/bridge-cli.exe'), ['app-server', ...overrides.flatMap(value => ['-c', value])], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
  child.stderr.resume();
  lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && message.method) send({ id: message.id, error: { code: -32601, message: 'Probe does not approve tools.' } });
    else if (message.id !== undefined) {
      const entry = pending.get(message.id);
      if (!entry) { unexpectedResponses++; return; }
      clearTimeout(entry.timer); pending.delete(message.id);
      if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`)); else entry.resolve(message.result);
    } else {
      const p = message.params ?? {};
      events.push({ method: message.method, turnId: p.turnId ?? p.turn?.id, status: p.turn?.status, itemType: p.item?.type });
    }
  });
  await request('initialize', { clientInfo: { name: 'continuation_smoke', version: '0.3.0' }, capabilities: { experimentalApi: true } });
  send({ method: 'initialized' });
  const thread = await request('thread/start', { cwd: home, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
  const threadId = thread.thread.id;
  const original = await request('turn/start', { threadId, input: [{ type: 'text', text: 'Exercise the synthetic checkpoint and continuation flow.' }] });
  await until(() => events.some(e => e.method === 'turn/completed' && e.turnId === original.turn.id));
  assert.equal(events.find(e => e.method === 'turn/completed' && e.turnId === original.turn.id).status, 'completed');
  let status;
  const deadline = Date.now() + 15000;
  do {
    const result = await request('mcpServer/tool/call', { threadId, server: 'context_compact', tool: 'get_context_compaction_status', arguments: {} });
    assert.ok(!result.isError, 'Status tool failed'); status = JSON.parse(result.content[0].text);
    if (status.job?.continuation?.state === 'completed') break;
    if (providerError) throw providerError;
    if (Date.now() > deadline) throw new Error('Automatic continuation did not complete: ' + JSON.stringify(status.job));
    await delay(100);
  } while (true);
  const compactStarted = events.findIndex(e => e.method === 'item/started' && e.itemType === 'contextCompaction');
  const compactTurnId = events[compactStarted]?.turnId;
  const compactEnded = events.findIndex(e => e.method === 'turn/completed' && e.turnId === compactTurnId && e.status === 'completed');
  const resumeStarted = events.findIndex(e => e.method === 'turn/started' && e.turnId === status.job.continuation.turnId);
  const sourceEnded = events.findIndex(e => e.method === 'turn/completed' && e.turnId === original.turn.id);
  assert.ok(sourceEnded >= 0 && compactStarted > sourceEnded && compactEnded > compactStarted && resumeStarted > compactEnded);
  assert.equal(events.filter(e => e.method === 'turn/started' && e.turnId === status.job.continuation.turnId).length, 1);
  assert.equal(status.job.state, 'completed'); assert.equal(inferenceCount, 4); assert.equal(unexpectedResponses, 0);
  console.log(JSON.stringify({ syntheticProvider: true, remoteInference: false, checkpointReturned, checkpointReceived,
    originalTurnCompleted: true, compactionCompleted: true, continuationCompleted: true,
    orderedLifecycle: true, automaticContinuationTurns: 1, inferenceRequests: inferenceCount,
    privateResponsesLeaked: unexpectedResponses }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ error: error.message, syntheticRequests: inferenceCount, providerError: providerError?.message,
    events: events.filter(e => ['turn/started', 'turn/completed', 'error'].includes(e.method)) }));
  process.exitCode = 1;
} finally {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  lines?.close(); child?.stdin.end(); child?.kill();
  if (child && child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('close', resolve));
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => provider.close(resolve));
  if (path.dirname(path.resolve(home)) !== path.resolve(tmpdir()) || !path.basename(home).startsWith('codex-continuation-smoke-')) throw new Error('Unexpected smoke cleanup path.');
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
