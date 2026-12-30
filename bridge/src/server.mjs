import { createInterface } from 'node:readline';
import { AppServerClient } from './rpc.mjs';
import { CompactionManager, currentThread } from './compaction.mjs';
import { BridgeClient, RemoteCompactionManager } from './bridge-client.mjs';

const bridgeMode = !!process.env.COMPACTION_BRIDGE_PIPE;
const rpc = bridgeMode ? new BridgeClient() : new AppServerClient({ socketPath: process.env.COMPACTION_APP_SERVER_SOCKET });
const manager = bridgeMode ? new RemoteCompactionManager(rpc) : new CompactionManager(rpc);
const noArgs = { type: 'object', properties: {}, additionalProperties: false };
const tools = [
  { name: 'request_context_compaction', description: 'Request actual Codex context compaction after this turn ends. To continue unfinished authorized work automatically, include remainingTasks with the goal, completed work, remaining steps, relevant paths and constraints. The desktop bridge saves this checkpoint, waits for verified compaction completion, then starts one continuation turn. Omit remainingTasks for compaction only. On queued, finish this turn normally; never poll for your own turn to end. On cooldown, continue the current work. New desktop user operations cancel pending continuation. Automatic continuation requires the stdio bridge.',
    inputSchema: { type: 'object', properties: { reason: { type: 'string', minLength: 1, maxLength: 1000 }, remainingTasks: { type: 'string', minLength: 1, maxLength: 12000, description: 'Checkpoint for automatic continuation of the current authorized task after compaction.' } }, required: ['reason'], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false } },
  { name: 'get_context_compaction_status', description: 'Read backend availability, compaction state and automatic continuation state for the caller chat. Compaction completed does not imply the remaining task is finished; inspect continuation separately. Check on a later turn if needed.', inputSchema: noArgs,
    annotations: { readOnlyHint: true, openWorldHint: false } },
];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const content = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
let initialized = false;

async function handle(message) {
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    initialized = true;
    send({ id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} },
      serverInfo: { name: 'codex-context-compact', version: '0.3.0' },
      instructions: 'This service uses the owning stdio bridge or a configured existing Codex app-server. Missing endpoint means unavailable. To hand off unfinished authorized work, pass remainingTasks with the compaction request and end the turn on queued. The stdio host starts one continuation after verified compaction. Compaction and continuation have separate completion states.' } });
    return;
  }
  if (!initialized) { send({ id: message.id, error: { code: -32002, message: 'Not initialized' } }); return; }
  if (message.method === 'ping') { send({ id: message.id, result: {} }); return; }
  if (message.method === 'tools/list') { send({ id: message.id, result: { tools } }); return; }
  if (message.method !== 'tools/call') { send({ id: message.id, error: { code: -32601, message: 'Method not found' } }); return; }
  try {
    const { name, arguments: args = {}, _meta = {} } = message.params || {};
    if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object.');
    const threadId = currentThread(_meta);
    let result;
    if (name === 'request_context_compaction') {
      if (Object.keys(args).some(key => !['reason', 'remainingTasks'].includes(key))) throw new Error('Only reason and remainingTasks are allowed. The target thread comes from caller metadata.');
      result = await manager.request(threadId, args.reason, args.remainingTasks);
    } else if (name === 'get_context_compaction_status') {
      if (Object.keys(args).length) throw new Error('This tool takes no arguments.');
      result = await manager.status(threadId);
    } else throw new Error('Unknown tool.');
    send({ id: message.id, result: content(result) });
    if (name === 'request_context_compaction') manager.arm(threadId);
  } catch (error) {
    send({ id: message.id, result: { ...content({ available: false, error: error.message }), isError: true } });
  }
}

const interval = setInterval(() => { void manager.tick().catch(() => {}); }, 2000);
let chain = Promise.resolve();
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
  if (line.length > 1024 * 1024) { send({ id: null, error: { code: -32600, message: 'Message too large' } }); return; }
  let message;
  try { message = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  if (!message || typeof message !== 'object' || Array.isArray(message) || typeof message.method !== 'string') {
    send({ id: message?.id ?? null, error: { code: -32600, message: 'Invalid request' } }); return;
  }
  chain = chain.then(() => handle(message)).catch(() => send({ id: message.id, error: { code: -32603, message: 'Internal error' } }));
});
function close() { clearInterval(interval); rpc.close(); lines.close(); }
lines.on('close', close);
process.on('SIGINT', () => { close(); process.exit(0); });
process.on('SIGTERM', () => { close(); process.exit(0); });
