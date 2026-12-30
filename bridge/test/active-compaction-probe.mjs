// Real App Server scheduling probe with a loopback-only synthetic model provider.
// No credentials, remote inference, or existing chats are used.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const settings = JSON.parse(fs.readFileSync(path.join(root, 'bin/bridge-settings.json'), 'utf8'));
const probeHome = fs.mkdtempSync(path.join(tmpdir(), 'codex-active-compact-'));
const events = [], modelRequests = [], pending = new Map(), sockets = new Set();
let sequence = 0, child, firstResponse, compactSentAt, activeTurnId;
const timers = new Set();
const delay = ms => new Promise(resolve => { const timer = setTimeout(() => { timers.delete(timer); resolve(); }, ms); timers.add(timer); });
const event = (kind, detail = {}) => { events.push({ at: Date.now(), kind, ...detail }); };
function stream(res, index, held) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const id = `synthetic-response-${index}`, itemId = `synthetic-message-${index}`;
  const item = { type: 'message', id: itemId, role: 'assistant', status: 'in_progress', content: [] };
  const emit = data => { if (!res.destroyed && !res.writableEnded) res.write(`data: ${JSON.stringify(data)}\n\n`); };
  emit({ type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } });
  emit({ type: 'response.output_item.added', output_index: 0, item });
  emit({ type: 'response.content_part.added', item_id: itemId, output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
  const text = held ? 'Synthetic active stream. ' : 'Synthetic compacted state: continue the probe.';
  emit({ type: 'response.output_text.delta', item_id: itemId, output_index: 0, content_index: 0, delta: text });
  const finish = () => {
    if (res.destroyed || res.writableEnded) return;
    event('synthetic_response_finished', { index });
    const completedItem = { ...item, status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
    emit({ type: 'response.output_text.done', item_id: itemId, output_index: 0, content_index: 0, text });
    emit({ type: 'response.output_item.done', output_index: 0, item: completedItem });
    emit({ type: 'response.completed', response: { id, object: 'response', status: 'completed', output: [completedItem], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } });
    res.end();
  };
  res.on('close', () => event('synthetic_connection_closed', { index, beforeFinish: !res.writableEnded }));
  if (held) firstResponse = { finish, res };
  else finish();
}
const server = http.createServer((req, res) => {
  req.resume(); req.on('end', () => {
    const index = modelRequests.length + 1;
    modelRequests.push({ index, path: req.url, at: Date.now() });
    event('synthetic_model_request', { index, path: req.url });
    stream(res, index, index === 1);
  });
});
server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const port = server.address().port;
const overrides = [
  'model_provider="compaction_probe"', 'model="mock-model"',
  'model_providers.compaction_probe.name="Local synthetic compaction probe"',
  `model_providers.compaction_probe.base_url="http://127.0.0.1:${port}/v1"`,
  'model_providers.compaction_probe.wire_api="responses"',
  'model_providers.compaction_probe.requires_openai_auth=false',
  'model_providers.compaction_probe.supports_websockets=false',
  'model_context_window=1000000', 'model_auto_compact_token_limit=900000',
];
function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 15000);
    pending.set(id, { timer, resolve, reject });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
async function until(predicate, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) { if (Date.now() > deadline) throw new Error('Probe observation timed out'); await delay(25); }
}
try {
  // Spawn the original backend, deliberately bypassing the bridge's idle guard.
  const cleanEnv = { ...process.env, CODEX_HOME: probeHome, CODEX_CLI_PATH: settings.realCodexPath };
  delete cleanEnv.COMPACTION_BRIDGE_PIPE; delete cleanEnv.COMPACTION_BRIDGE_TOKEN;
  child = spawn(settings.realCodexPath, ['app-server', ...overrides.flatMap(value => ['-c', value])], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv });
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message; try { message = JSON.parse(line); } catch { return; }
    if (message.id !== undefined && message.method) {
      child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Probe does not execute tools.' } }) + '\n');
    } else if (message.id !== undefined) {
      const entry = pending.get(message.id); if (!entry) return;
      pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`${message.error.code}: ${message.error.message}`)); else entry.resolve(message.result);
    } else {
      const p = message.params ?? {};
      if (['turn/started', 'turn/completed', 'item/started', 'item/completed', 'item/agentMessage/delta', 'error'].includes(message.method)) {
        event(message.method, { turnId: p.turnId ?? p.turn?.id, status: p.turn?.status, itemType: p.item?.type });
      }
    }
  });
  await request('initialize', { clientInfo: { name: 'active_compaction_probe', version: '0.3.0' }, capabilities: { experimentalApi: true } });
  child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
  const started = await request('thread/start', { cwd: probeHome, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
  const threadId = started.thread.id;
  const turn = await request('turn/start', { threadId, input: [{ type: 'text', text: 'Reply with a synthetic probe sentence. Do not use tools.' }] });
  activeTurnId = turn.turn.id;
  await until(() => firstResponse && events.some(e => e.kind === 'item/agentMessage/delta'));
  const before = await request('thread/read', { threadId, includeTurns: false });
  compactSentAt = Date.now(); event('external_compaction_requested', { runtimeStatus: before.thread.status.type });
  const reply = await request('thread/compact/start', { threadId });
  event('external_compaction_acknowledged', { emptyResult: Object.keys(reply).length === 0 });
  // Keep the original stream unfinished for a bounded observation window.
  await delay(1500);
  firstResponse.finish();
  await until(() => events.some(e => e.kind === 'item/completed' && e.itemType === 'contextCompaction') || events.some(e => e.kind === 'turn/completed' && e.status === 'failed'), 10000);
  await delay(100);
  const originalCompletion = events.find(e => e.kind === 'turn/completed' && e.turnId === activeTurnId);
  const compactionStart = events.find(e => e.kind === 'item/started' && e.itemType === 'contextCompaction');
  const compactionComplete = events.find(e => e.kind === 'item/completed' && e.itemType === 'contextCompaction');
  const report = {
    backend: settings.realCodexPath, isolatedHome: true, syntheticProvider: true, remoteInference: false,
    activeBeforeRequest: before.thread.status.type === 'active',
    originalTurnStatus: originalCompletion?.status ?? 'no_completion_observed',
    compactionStarted: !!compactionStart, compactionCompleted: !!compactionComplete,
    sameTurn: !!compactionStart && compactionStart.turnId === activeTurnId,
    originalStreamCancelled: events.some(e => e.kind === 'synthetic_connection_closed' && e.index === 1 && e.beforeFinish),
    modelRequests: modelRequests.map(({ index, path }) => ({ index, path })),
    events: events.map(({ at, turnId, ...e }) => ({ msFromCompactionRequest: at - compactSentAt, ...e, ...(turnId ? { originalTurn: turnId === activeTurnId } : {}) })),
  };
  console.log(JSON.stringify(report, null, 2));
  if (process.env.COMPACTION_PROBE_REPORT) fs.writeFileSync(process.env.COMPACTION_PROBE_REPORT, JSON.stringify(report, null, 2) + '\n');
} catch (error) {
  console.error(JSON.stringify({ error: error.message, events: events.map(({ at, ...e }) => e), syntheticRequests: modelRequests.length }));
  process.exitCode = 1;
} finally {
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Probe closed')); }
  for (const timer of timers) clearTimeout(timer);
  child?.stdin.end(); child?.kill();
  if (child && child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('close', resolve));
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => server.close(resolve));
  const temporaryRoot = path.resolve(tmpdir());
  if (path.dirname(path.resolve(probeHome)) !== temporaryRoot || !path.basename(probeHome).startsWith('codex-active-compact-')) throw new Error('Unexpected probe cleanup path.');
  fs.rmSync(probeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
