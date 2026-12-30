import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../', import.meta.url));
const smokeHome = fs.mkdtempSync(path.join(tmpdir(), 'codex-bridge-smoke-'));
const child = spawn(path.join(root, 'bin/bridge-cli.exe'), ['app-server', '-c', 'features.code_mode_host=false'], {
  windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODEX_HOME: smokeHome },
});
const pending = new Map(); let sequence = 0;
const lines = createInterface({ input: child.stdout });
const diagnostic = [];
child.stderr.on('data', chunk => diagnostic.push(chunk));
lines.on('line', line => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.id !== undefined && message.method) {
    child.stdin.write(JSON.stringify({ id: message.id, error: { code: -32601, message: 'Smoke observer cannot approve or execute tools.' } }) + '\n');
  } else if (message.id !== undefined) pending.get(message.id)?.(message);
});
function request(method, params) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')); }, 15000);
    pending.set(id, message => { clearTimeout(timer); pending.delete(id); message.error ? reject(new Error(method + ' error: ' + message.error.message)) : resolve(message.result); });
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
  });
}
try {
  const init = await request('initialize', { clientInfo: { name: 'compaction_bridge_smoke', version: '0.3.0' }, capabilities: { experimentalApi: true } });
  // Match clients that proceed directly after initialize succeeds.
  const thread = await request('thread/start', { cwd: smokeHome, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true });
  const mcp = await request('mcpServerStatus/list', { limit: 100, threadId: thread.thread.id });
  const target = mcp.data?.find(entry => entry.name === 'context_compact');
  const statusReply = await request('mcpServer/tool/call', { threadId: thread.thread.id, server: 'context_compact', tool: 'get_context_compaction_status', arguments: {} });
  const status = JSON.parse(statusReply.content[0].text);
  console.log(JSON.stringify({ initialized: !!init, threadStartedWithoutModelCall: !!thread.thread?.id,
    compactionMcp: target ? { name: target.name, authStatus: target.authStatus, toolNames: Object.keys(target.tools ?? {}) } : null,
    statusTool: { isError: statusReply.isError ?? false, available: status.available, runtimeStatus: status.runtimeStatus, error: status.error },
    note: 'Isolated CODEX_HOME. No model turn or actual compaction requested.' }, null, 2));
  if (!target || Object.keys(target.tools ?? {}).length !== 2 || statusReply.isError || !status.available) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  // Emit diagnostic category only; no arbitrary stderr or credentials.
  const detail = Buffer.concat(diagnostic).toString('utf8');
  console.error(JSON.stringify({ backendErrorPresent: detail.length > 0, bridgeStartupError: /bridge startup failed|launcher failed|invalid protocol/i.test(detail) }));
  process.exitCode = 1;
} finally {
  lines.close(); child.stdin.end(); child.kill();
  if (child.exitCode === null && child.signalCode === null) await new Promise(resolve => child.once('close', resolve));
  const temporaryRoot = path.resolve(tmpdir());
  if (path.dirname(path.resolve(smokeHome)) !== temporaryRoot || !path.basename(smokeHome).startsWith('codex-bridge-smoke-')) throw new Error('Unexpected smoke cleanup path.');
  fs.rmSync(smokeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
