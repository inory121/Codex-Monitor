import { createInterface } from 'node:readline';
const lines = createInterface({ input: process.stdin });
lines.on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'no-reply') return;
  const result = message.method === 'initialize' ? { userAgent: 'fake' } :
    message.method === 'thread/read' ? { thread: { id: message.params.threadId, status: { type: 'idle' } } } : {};
  process.stdout.write(JSON.stringify({ id: message.id, result }) + '\n');
});
