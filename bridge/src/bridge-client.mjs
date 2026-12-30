import net from 'node:net';

export class BridgeClient {
  constructor({ pipePath = process.env.COMPACTION_BRIDGE_PIPE, token = process.env.COMPACTION_BRIDGE_TOKEN, timeoutMs = 10000 } = {}) {
    this.pipePath = pipePath;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.pending = new Map();
    this.sequence = 0;
  }
  async connect() {
    if (this.closed) throw new Error('Bridge client is closed.');
    if (!this.pipePath || !this.token) throw new Error('Bridge endpoint or session token is missing. Launch the desktop through the bridge launcher.');
    if (!this.connection) this.connection = new Promise((resolve, reject) => {
      const socket = net.createConnection(this.pipePath);
      this.socket = socket;
      let buffer = '';
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Bridge connection timed out.')); }, this.timeoutMs);
      socket.once('connect', () => { clearTimeout(timer); resolve(); });
      const fail = () => {
        clearTimeout(timer);
        if (this.socket !== socket) return;
        this.connection = undefined;
        reject(new Error('Bridge connection closed.'));
        for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Bridge disconnected; result is unknown.')); }
        this.pending.clear();
      };
      socket.on('error', fail); socket.on('close', fail);
      socket.setEncoding('utf8');
      socket.on('data', chunk => {
        buffer += chunk;
        if (buffer.length > 1024 * 1024) { socket.destroy(); return; }
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
          let response;
          try { response = JSON.parse(line); } catch { socket.destroy(); return; }
          const entry = this.pending.get(response.id); if (!entry) continue;
          this.pending.delete(response.id); clearTimeout(entry.timer);
          if (response.error) entry.reject(new Error(response.error.message)); else entry.resolve(response.result);
        }
      });
    }).catch(error => { this.connection = undefined; throw error; });
    return this.connection;
  }
  async request(method, params = {}) {
    await this.connect();
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('Bridge request timed out; result is unknown.')); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ id, method, params, token: this.token }) + '\n');
    });
  }
  close() {
    this.closed = true;
    for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(new Error('Bridge client closed.')); }
    this.pending.clear(); this.socket?.destroy();
  }
}

export class RemoteCompactionManager {
  constructor(client) { this.client = client; }
  request(threadId, reason, remainingTasks) { return this.client.request('compaction/request', { threadId, reason, ...(remainingTasks !== undefined ? { remainingTasks } : {}) }); }
  status(threadId) { return this.client.request('compaction/status', { threadId }); }
  arm(threadId) { void this.client.request('compaction/arm', { threadId }).catch(() => {}); }
  async tick() {} // Scheduling belongs to the host, not the MCP subprocess.
}
