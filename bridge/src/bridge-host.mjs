// Modified for Codex Monitor: local endpoint discovery and manual-only bridge mode.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CompactionManager } from './compaction.mjs';
import { createDiagnostics } from './diagnostics.mjs';

const serverFile = fileURLToPath(new URL('./server.mjs', import.meta.url));
const passthroughCommands = new Set(['daemon', 'proxy', 'generate-ts', 'generate-json-schema', 'help']);

export function isStdioAppServer(args) {
  let command = -1;
  for (let i = 0; i < args.length; i++) {
    if (['-c', '--config', '--enable', '--disable'].includes(args[i])) { i++; continue; }
    if (!args[i].startsWith('-')) { command = i; break; }
  }
  if (command < 0 || args[command] !== 'app-server' || args.includes('--help') || args.includes('-h')) return false;
  if (passthroughCommands.has(args[command + 1])) return false;
  const listen = args.findIndex(item => item === '--listen');
  if (listen >= 0 && args[listen + 1] !== 'stdio://') return false;
  if (args.some(item => item.startsWith('--listen=') && item !== '--listen=stdio://')) return false;
  return true;
}

export function mcpOverrides(nodePath, pipePath) {
  return [
    `mcp_servers.context_compact.command=${JSON.stringify(nodePath)}`,
    `mcp_servers.context_compact.args=${JSON.stringify([serverFile])}`,
    'mcp_servers.context_compact.enabled=true',
    'mcp_servers.context_compact.env_vars=["COMPACTION_BRIDGE_PIPE","COMPACTION_BRIDGE_TOKEN"]',
    'mcp_servers.context_compact.startup_timeout_sec=10',
    'mcp_servers.context_compact.tool_timeout_sec=20',
  ].flatMap(value => ['-c', value]);
}

// One backend connection: desktop IDs stay unchanged, bridge IDs use a private namespace.
export class StdioMultiplexer extends EventEmitter {
  constructor({ writeBackend, writeDesktop, timeoutMs = 10000, idPrefix = `compact_bridge_${randomUUID()}_` }) {
    super(); this.writeBackend = writeBackend; this.writeDesktop = writeDesktop;
    this.timeoutMs = timeoutMs; this.idPrefix = idPrefix; this.sequence = 0;
    this.pending = new Map(); this.retired = new Set(); this.ready = false;
    this.turnStarts = new Set(); this.desktopRequests = new Map();
    this.activeTurns = new Map();
  }
  fromDesktop(message) {
    if (typeof message.id === 'string' && message.id.startsWith(this.idPrefix)) {
      throw new Error('Desktop request uses the reserved bridge ID namespace.');
    }
    if (message.method === 'initialized') this.ready = true;
    if (message.id !== undefined && message.method) this.desktopRequests.set(message.id, { method: message.method, threadId: message.params?.threadId });
    if (message.method === 'turn/start') this.turnStarts.add(message.params?.threadId);
    if (message.method) this.emit('desktop-request', message);
    this.writeBackend(message);
  }
  fromBackend(message) {
    if (message.id !== undefined && !message.method && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id); this.pending.delete(message.id); clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(`App-server rejected ${entry.method} (code ${message.error.code}).`)); else entry.resolve(message.result);
      return;
    }
    if (typeof message.id === 'string' && message.id.startsWith(this.idPrefix) && !message.method) {
      // A late internal response must never leak into the desktop's request table.
      this.retired.delete(message.id); return;
    }
    if (message.id !== undefined && !message.method) {
      const entry = this.desktopRequests.get(message.id);
      // Desktop builds can start normal requests after initialize succeeds without
      // sending an initialized notification. The successful reply is sufficient.
      if (entry?.method === 'initialize' && !message.error) this.ready = true;
      if (entry?.method === 'turn/start' && ![...this.desktopRequests].some(([id, other]) => id !== message.id && other.method === 'turn/start' && other.threadId === entry.threadId)) this.turnStarts.delete(entry.threadId);
      this.desktopRequests.delete(message.id);
    }
    if (message.method === 'turn/started' && message.params?.threadId) this.activeTurns.set(message.params.threadId, message.params.turn?.id);
    if (message.method === 'turn/completed' && this.activeTurns.get(message.params?.threadId) === message.params?.turn?.id) this.activeTurns.delete(message.params.threadId);
    this.writeDesktop(message); // Server approvals and requests are forwarded intact.
    if (message.id === undefined && message.method) this.emit('notification', message);
  }
  async request(method, params) {
    if (!this.ready || this.closed) throw new Error('Desktop App Server is not initialized or has closed.');
    if (method === 'thread/compact/start' && this.turnStarts.has(params.threadId)) throw new Error('A desktop turn is starting; compaction was not submitted.');
    if (['thread/compact/start', 'turn/start'].includes(method) && (this.turnStarts.has(params.threadId) || this.activeTurns.has(params.threadId))) throw new Error('Chat has a pending or active turn; internal operation was not submitted.');
    const id = this.idPrefix + ++this.sequence;
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id); this.retired.add(id);
        if (this.retired.size > 1000) this.retired.delete(this.retired.values().next().value);
        reject(new Error(`App-server ${method} timed out; result is unknown.`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.writeBackend({ id, method, params }); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error('App-server transport unavailable.')); }
    });
    if (method === 'thread/read' && (this.turnStarts.has(params.threadId) || this.activeTurns.has(params.threadId)) && result?.thread) {
      return { ...result, thread: { ...result.thread, status: { type: 'active', activeFlags: [] } } };
    }
    return result;
  }
  getActiveTurnId(threadId) { return this.activeTurns.get(threadId); }
  close() {
    this.closed = true; this.ready = false;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('App-server closed; result is unknown.')); }
    this.pending.clear();
  }
}

export async function startBridge({ args, realCodex, nodePath = process.execPath, input = process.stdin,
  output = process.stdout, errorOutput = process.stderr, env = process.env, spawnBackend = spawn,
  pipePath, token = randomBytes(32).toString('base64url'), intervalMs = 2000, onExit = code => { process.exitCode = code; } }) {
  if (!isAbsolute(realCodex)) throw new Error('The real Codex executable must have an absolute path.');
  if (!isStdioAppServer(args)) throw new Error('Bridge requires a stdio app-server invocation.');
  pipePath ??= process.platform === 'win32' ? `\\\\.\\pipe\\codex-context-compact-${randomUUID()}` : `/tmp/codex-context-compact-${randomUUID()}.sock`;
  const childEnv = { ...env, CODEX_CLI_PATH: realCodex, COMPACTION_BRIDGE_PIPE: pipePath, COMPACTION_BRIDGE_TOKEN: token };
  const monitorDir = env.CODEX_MONITOR_BRIDGE_DIR;
  if (monitorDir) { delete childEnv.COMPACTION_BRIDGE_TOKEN; delete childEnv.COMPACTION_BRIDGE_PIPE; delete childEnv.CODEX_MONITOR_BRIDGE_DIR; }
  const clients = new Set(); let child; let closing = false; let interval;
  const trace = createDiagnostics(env.COMPACTION_BRIDGE_DIAGNOSTICS_DIR);
  const mux = new StdioMultiplexer({ writeBackend: message => child.stdin.write(JSON.stringify(message) + '\n'),
    writeDesktop: message => output.write(JSON.stringify(message) + '\n') });
  const manager = new CompactionManager(mux, { allowContinuation: !monitorDir });
  const expectedToken = Buffer.from(token);
  const server = net.createServer(socket => {
    if (clients.size >= 32) { socket.destroy(); return; }
    clients.add(socket); socket.on('close', () => clients.delete(socket)); socket.on('error', () => {});
    socket.setEncoding('utf8'); let buffer = ''; let authenticated = false; let chain = Promise.resolve();
    const authTimer = setTimeout(() => { if (!authenticated) socket.destroy(); }, 5000);
    authTimer.unref(); socket.on('close', () => clearTimeout(authTimer));
    socket.on('data', chunk => {
      buffer += chunk;
      if (buffer.length > 64 * 1024) { socket.destroy(); return; }
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        let message; try { message = JSON.parse(line); } catch { socket.destroy(); return; }
        const supplied = typeof message?.token === 'string' ? Buffer.from(message.token) : Buffer.alloc(0);
        if (supplied.length !== expectedToken.length || !timingSafeEqual(supplied, expectedToken)) { socket.destroy(); return; }
        authenticated = true; clearTimeout(authTimer);
        chain = chain.then(async () => {
          if (socket.destroyed) return;
          let result;
          try {
            const params = message.params ?? {};
            if (message.method === 'bridge/info') {
              if (Object.keys(params).length) throw new Error('bridge/info takes no arguments.');
              result = { mode: 'stdio-bridge', ready: mux.ready, backendPid: child.pid, bridgePid: process.pid, version: '0.3.0' };
            } else {
              if (typeof params.threadId !== 'string' || !params.threadId.trim() || params.threadId.length > 200) throw new Error('Caller thread ID is required.');
              const keys = message.method === 'compaction/request' ? ['threadId', 'reason', 'remainingTasks'] : ['threadId'];
              if (Object.keys(params).some(key => !keys.includes(key))) throw new Error('Unexpected bridge arguments.');
              if (message.method === 'compaction/request') result = await manager.request(params.threadId, params.reason, params.remainingTasks);
              else if (message.method === 'compaction/status') result = await manager.status(params.threadId);
              else if (message.method === 'compaction/arm') { manager.arm(params.threadId); result = {}; }
              else throw new Error('Unsupported bridge method.');
            }
            socket.write(JSON.stringify({ id: message.id, result }) + '\n');
          } catch (error) { socket.write(JSON.stringify({ id: message.id, error: { message: error.message } }) + '\n'); }
        }).catch(() => socket.destroy());
      }
    });
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(pipePath, resolve); });
  server.on('error', () => close(1));
  child = spawnBackend(realCodex, monitorDir ? args : [...args, ...mcpOverrides(nodePath, pipePath)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: childEnv });
  if (monitorDir) {
    mkdirSync(monitorDir, {recursive:true});
    writeFileSync(join(monitorDir,"endpoint.json"),JSON.stringify({name:pipePath.split("\\").pop(),token,pid:process.pid}),{mode:0o600});
  }
  const desktopLines = createInterface({ input, crlfDelay: Infinity });
  const backendLines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const parse = (line, handler) => { try { const message = JSON.parse(line); if (!message || typeof message !== 'object') throw new Error(); handler(message); }
    catch { errorOutput.write('Compaction bridge received invalid protocol data.\n'); close(1); } };
  desktopLines.on('line', line => parse(line, message => { trace('desktop_to_backend', message); mux.fromDesktop(message); }));
  backendLines.on('line', line => parse(line, message => {
    trace('backend_to_desktop', message, mux.desktopRequests.get(message.id)?.method ?? mux.pending.get(message.id)?.method);
    mux.fromBackend(message);
  }));
  // Match normal CLI stderr behavior. No extra stdout or transcript logging.
  child.stderr.pipe(errorOutput, { end: false });
  child.on('error', () => { errorOutput.write('Compaction bridge could not launch the real Codex executable.\n'); close(1); });
  child.stdin.on('error', () => close(1));
  child.on('close', code => close(code ?? 1));
  desktopLines.on('close', () => { if (!closing) child.stdin.end(); });
  interval = setInterval(() => { void manager.tick().catch(() => {}); }, intervalMs);
  function close(code = 0) {
    if (closing) return; closing = true; clearInterval(interval); mux.close();
    desktopLines.close(); backendLines.close(); for (const socket of clients) socket.destroy();
    server.close(); child.kill(); onExit(code);
  }
  return { pipePath, token, child, mux, manager, close };
}

async function main() {
  const args = process.argv.slice(2).filter((value, index) => !(index === 0 && value === '--'));
  const realCodex = process.env.COMPACTION_REAL_CODEX;
  if (!realCodex || !isAbsolute(realCodex)) throw new Error('COMPACTION_REAL_CODEX is missing or not absolute. Use the prepared native launcher.');
  if (isStdioAppServer(args)) {
    const host = await startBridge({ args, realCodex, nodePath: process.env.COMPACTION_NODE_PATH || process.execPath });
    process.on('SIGINT', () => host.close(130)); process.on('SIGTERM', () => host.close(143));
  } else {
    const child = spawn(realCodex, args, { stdio: 'inherit', windowsHide: true, env: { ...process.env, CODEX_CLI_PATH: realCodex } });
    child.on('error', () => { process.stderr.write('Cannot launch the real Codex executable.\n'); process.exitCode = 1; });
    child.on('close', code => { process.exitCode = code ?? 1; });
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => { process.stderr.write('Compaction bridge startup failed. Check launcher settings.\n'); process.exitCode = 1; });
}


