import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import { isAbsolute } from 'node:path';

// Attach to an existing server. Never spawn a second app-server or resume a thread.
export class AppServerClient extends EventEmitter {
  constructor({ socketPath, command = process.env.CODEX_CLI_PATH || 'codex', timeoutMs = 10000, spawnProcess = spawn } = {}) {
    super();
    this.socketPath = socketPath;
    this.command = command;
    this.timeoutMs = timeoutMs;
    this.spawnProcess = spawnProcess;
    this.pending = new Map();
    this.sequence = 0;
    this.closed = false;
  }

  async connect() {
    if (this.closed) throw new Error('Client is closed.');
    if (!this.socketPath || !isAbsolute(this.socketPath)) {
      throw new Error('COMPACTION_APP_SERVER_SOCKET must be an absolute socket path belonging to the desktop\'s running app-server. No endpoint is configured.');
    }
    if (!this.connection) {
      this.connection = this.open().catch(error => {
        this.proc?.kill();
        this.connection = undefined;
        throw error;
      });
    }
    return this.connection;
  }

  async open() {
    const proc = this.spawnProcess(this.command, ['app-server', 'proxy', '--sock', this.socketPath], {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.proc = proc;
    const fail = error => {
      if (this.proc !== proc) return;
      for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
      this.pending.clear();
      this.proc = undefined;
      this.connection = undefined;
      this.emit('disconnect', error);
    };
    proc.on('error', () => fail(new Error('Cannot launch codex app-server proxy. Verify CODEX_CLI_PATH.')));
    proc.on('exit', () => fail(new Error('App-server proxy disconnected.')));
    // Do not echo stderr: server diagnostics can include sensitive local data.
    proc.stderr.on('data', () => {});
    proc.stdin.on('error', () => fail(new Error('App-server proxy input closed.')));
    const lines = createInterface({ input: proc.stdout, crlfDelay: Infinity });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { fail(new Error('Invalid app-server JSON.')); proc.kill(); return; }
      if (this.proc !== proc) return;
      if (message.id !== undefined && message.method) {
        // This observer never grants permissions or executes dynamic tools.
        proc.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Observer client does not handle server requests.' } }) + '\n');
      } else if (message.id !== undefined) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        if (message.error) entry.reject(new Error(`App-server rejected ${entry.method} (code ${message.error.code}).`));
        else entry.resolve(message.result);
      } else if (message.method) this.emit('notification', message);
    });
    await this.rawRequest('initialize', {
      clientInfo: { name: 'codex_context_compact', title: 'Context Compaction Observer', version: '0.1.0' },
    });
    proc.stdin.write(JSON.stringify({ method: 'initialized', params: {} }) + '\n');
  }

  rawRequest(method, params) {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`App-server ${method} timed out; its result is unknown.`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.proc.stdin.write(JSON.stringify({ id, method, params }) + '\n'); }
      catch { clearTimeout(timer); this.pending.delete(id); reject(new Error('App-server transport unavailable.')); }
    });
  }

  async request(method, params) { await this.connect(); return this.rawRequest(method, params); }

  close() {
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Client closed.')); }
    this.pending.clear();
    this.proc?.kill(); // Only kill our proxy, never the existing app-server.
  }
}
