import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CompactionManager, currentThread } from '../src/compaction.mjs';

class FakeRpc extends EventEmitter {
  constructor() { super(); this.calls = []; this.status = 'active'; }
  async request(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: this.status } } };
    if (this.submitError) throw new Error('Submission timed out.');
    return {};
  }
}
const submissions = rpc => rpc.calls.filter(call => call.method === 'thread/compact/start');
function fixture() {
  let time = 1000;
  const rpc = new FakeRpc();
  return { rpc, manager: new CompactionManager(rpc, { now: () => time }), advance: ms => { time += ms; } };
}

test('caller metadata overrides process environment and supports JSON turn metadata', () => {
  assert.equal(currentThread({ 'x-codex-turn-metadata': '{"thread_id":"current"}' },
    { CODEX_THREAD_ID: 'stale', COMPACTION_ALLOW_ENV_THREAD_ID: 'true' }), 'current');
});
test('missing or conflicting metadata is rejected', () => {
  assert.throws(() => currentThread({}, { CODEX_THREAD_ID: 'stale' }), /missing/);
  assert.throws(() => currentThread({ threadId: 'a', thread_id: 'b' }), /Conflicting/);
});
test('process thread fallback requires explicit opt-in', () => {
  assert.equal(currentThread({}, { CODEX_THREAD_ID: 'a', COMPACTION_ALLOW_ENV_THREAD_ID: 'true' }), 'a');
});
test('active caller can return without waiting; no compaction while active', async () => {
  const { rpc, manager } = fixture();
  assert.equal((await manager.request('a', 'Completed inspection')).state, 'queued');
  manager.arm('a'); await manager.tick();
  assert.equal(submissions(rpc).length, 0);
});
test('idle requests still wait until tool response is delivered', async () => {
  const { rpc, manager } = fixture(); rpc.status = 'idle';
  await manager.request('a', 'Milestone'); await manager.tick();
  assert.equal(submissions(rpc).length, 0);
  manager.arm('a'); await manager.tick();
  assert.equal(submissions(rpc).length, 1);
  assert.equal((await manager.status('a')).job.state, 'submitted');
});
test('not-loaded chats are rejected without resume', async () => {
  const { rpc, manager } = fixture(); rpc.status = 'notLoaded';
  await assert.rejects(manager.request('a', 'Milestone'), /not loaded/);
  assert.deepEqual(rpc.calls.map(call => call.method), ['thread/read']);
});
test('a mismatched thread is rejected', async () => {
  const { rpc, manager } = fixture();
  rpc.request = async () => ({ thread: { id: 'other', status: { type: 'idle' } } });
  await assert.rejects(manager.request('a', 'Milestone'), /different thread/);
});
test('duplicate requests submit only once after the turn becomes idle', async () => {
  const { rpc, manager } = fixture();
  const first = await manager.request('a', 'Milestone');
  assert.equal((await manager.request('a', 'Milestone again')).requestId, first.requestId);
  manager.arm('a'); rpc.status = 'idle'; await manager.tick(); await manager.tick();
  assert.equal(submissions(rpc).length, 1);
});
test('only matching compaction lifecycle events confirm completion', async () => {
  const { rpc, manager } = fixture(); rpc.status = 'idle';
  await manager.request('a', 'Milestone'); manager.arm('a'); await manager.tick();
  rpc.emit('notification', { method: 'item/completed', params: { threadId: 'a', turnId: 't', item: { id: 'i', type: 'contextCompaction' } } });
  assert.equal((await manager.status('a')).job.state, 'submitted');
  rpc.emit('notification', { method: 'item/started', params: { threadId: 'a', turnId: 't', item: { id: 'i', type: 'contextCompaction' } } });
  rpc.emit('notification', { method: 'item/completed', params: { threadId: 'other', turnId: 't', item: { id: 'i', type: 'contextCompaction' } } });
  assert.equal((await manager.status('a')).job.state, 'submitted');
  rpc.emit('notification', { method: 'item/completed', params: { threadId: 'a', turnId: 't', item: { id: 'i', type: 'contextCompaction' } } });
  assert.equal((await manager.status('a')).job.state, 'completed');
});
test('unobserved completion is unverified even if the thread is idle', async () => {
  const { rpc, manager, advance } = fixture(); rpc.status = 'idle';
  await manager.request('a', 'Milestone'); manager.arm('a'); await manager.tick();
  advance(180001); await manager.tick();
  assert.equal((await manager.status('a')).job.state, 'submitted_unverified');
});
test('an interrupted compaction is reported as failed', async () => {
  const { rpc, manager } = fixture(); rpc.status = 'idle';
  await manager.request('a', 'Milestone'); manager.arm('a'); await manager.tick();
  rpc.emit('notification', { method: 'item/started', params: { threadId: 'a', turnId: 't', item: { id: 'i', type: 'contextCompaction' } } });
  rpc.emit('notification', { method: 'turn/completed', params: { threadId: 'a', turn: { id: 't', status: 'interrupted' } } });
  assert.equal((await manager.status('a')).job.state, 'failed');
});
test('submission timeout is not automatically retried', async () => {
  const { rpc, manager } = fixture(); rpc.status = 'idle'; rpc.submitError = true;
  await manager.request('a', 'Milestone'); manager.arm('a'); await manager.tick(); await manager.tick();
  assert.equal((await manager.status('a')).job.state, 'submission_failed_or_unknown');
  assert.equal(submissions(rpc).length, 1);
  assert.equal((await manager.request('a', 'Retry')).state, 'cooldown');
});
test('long-running caller requests expire without interrupting a turn', async () => {
  const { rpc, manager, advance } = fixture();
  await manager.request('a', 'Milestone'); manager.arm('a'); advance(600001); await manager.tick();
  assert.equal((await manager.status('a')).job.state, 'expired');
  assert.equal(submissions(rpc).length, 0);
});
test('reasons are required and bounded', async () => {
  const { manager } = fixture();
  await assert.rejects(manager.request('a', ' '), /reason/);
  await assert.rejects(manager.request('a', 'x'.repeat(1001)), /reason/);
});
