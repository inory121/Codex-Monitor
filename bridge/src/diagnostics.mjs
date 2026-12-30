import fs from 'node:fs';
import path from 'node:path';

// Store protocol headers only: no params, results, IDs, error text or credentials.
export function protocolHeader(direction, message, correlatedMethod) {
  return { at: new Date().toISOString(), direction,
    method: typeof message.method === 'string' ? message.method : correlatedMethod || 'response',
    kind: message.method ? message.id === undefined ? 'notification' : 'request' : 'response',
    error: !!message.error, ...(Number.isInteger(message.error?.code) ? { errorCode: message.error.code } : {}) };
}
export function createDiagnostics(directory, pid = process.pid) {
  if (!directory || !path.isAbsolute(directory)) return () => {};
  try {
    fs.mkdirSync(directory, { recursive: true });
    const output = fs.createWriteStream(path.join(directory, `bridge-${pid}-${Date.now()}.jsonl`), { flags: 'wx' });
    output.on('error', () => {});
    let count = 0;
    return (direction, message, method) => { if (count++ < 5000 && !output.destroyed) output.write(JSON.stringify(protocolHeader(direction, message, method)) + '\n'); };
  } catch { return () => {}; }
}
