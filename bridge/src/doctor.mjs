import { AppServerClient } from './rpc.mjs';
const client = new AppServerClient({ socketPath: process.env.COMPACTION_APP_SERVER_SOCKET });
try {
  await client.connect();
  const result = await client.request('thread/loaded/list', { limit: 100 });
  const index = process.argv.indexOf('--thread-id');
  if (index >= 0) {
    const threadId = process.argv[index + 1];
    if (!threadId) throw new Error('--thread-id requires a value.');
    const detail = await client.request('thread/read', { threadId, includeTurns: false });
    if (detail?.thread?.id !== threadId || !['idle', 'active'].includes(detail.thread.status?.type)) {
      throw new Error('The requested chat is not loaded and healthy on this server.');
    }
  }
  console.log(JSON.stringify({ connected: true, loadedThreadCountOnFirstPage: result.data.length,
    note: 'Connection verified only. Ensure this endpoint is the desktop chat owner. No compaction was requested.' }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ connected: false, error: error.message }, null, 2));
  process.exitCode = 1;
} finally { client.close(); }
