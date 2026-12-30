import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CompactionManager } from '../src/compaction.mjs';

function fixture() {
  let now = 1000;
  const rpc = new EventEmitter(); rpc.calls = []; rpc.status = 'active';
  rpc.getActiveTurnId = () => 'source';
  const notify = (method, params) => rpc.emit('notification', { method, params: { threadId: 'a', ...params } });
  rpc.request = async (method, params) => {
    rpc.calls.push({ method, params });
    if (method === 'thread/read') { await rpc.onRead?.(); return { thread: { id: params.threadId, status: { type: rpc.status } } }; }
    if (method === 'turn/start') {
      if (rpc.startError) throw new Error('Continuation acknowledgement lost');
      notify('turn/started', { turn: { id: 'resume', status: 'inProgress' } });
      if (rpc.fastCompletion) notify('turn/completed', { turn: { id: 'resume', status: 'completed' } });
      return { turn: { id: 'resume', status: 'inProgress' } };
    }
    return {};
  };
  const manager = new CompactionManager(rpc, { allowContinuation: true, now: () => now });
  const calls = method => rpc.calls.filter(call => call.method === method);
  const compactItem = (method, id = 'compact-item', turnId = 'compact') => notify(method, { turnId, item: { id, type: 'contextCompaction' } });
  async function queued() { await manager.request('a', 'Milestone', 'Goal: finish the change. Remaining: run tests.'); manager.arm('a'); }
  async function submitted() { await queued(); rpc.status = 'idle'; await manager.tick(); compactItem('item/started'); }
  async function ready() { await submitted(); compactItem('item/completed'); notify('turn/completed', { turn: { id: 'compact', status: 'completed' } }); }
  return { rpc, manager, notify, calls, compactItem, queued, submitted, ready, advance: ms => { now += ms; } };
}

test('checkpoint is returned, saved and used for one continuation after verified compaction', async () => {
  const f = fixture(); await f.queued();
  assert.match((await f.manager.status('a')).job.continuation.remainingTasks, /run tests/);
  await f.manager.tick(); assert.equal(f.calls('thread/compact/start').length, 0);
  f.rpc.status = 'idle'; await f.manager.tick();
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  f.compactItem('item/started'); f.compactItem('item/completed');
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  f.notify('turn/completed', { turn: { id: 'compact', status: 'completed' } });
  f.rpc.status = 'active'; await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  f.rpc.status = 'idle'; await f.manager.tick(); await f.manager.tick();
  assert.equal(f.calls('turn/start').length, 1);
  assert.deepEqual(Object.keys(f.calls('turn/start')[0].params).sort(), ['input', 'threadId']);
  assert.match(f.calls('turn/start')[0].params.input[0].text, /Remaining: run tests/);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'running');
  f.notify('turn/completed', { turn: { id: 'other', status: 'completed' } });
  assert.equal((await f.manager.status('a')).job.continuation.state, 'running');
  f.notify('turn/completed', { turn: { id: 'resume', status: 'completed' } });
  assert.equal((await f.manager.status('a')).job.continuation.state, 'completed');
});

test('compaction turn failure after item completion prevents continuation', async () => {
  const f = fixture(); await f.submitted(); f.compactItem('item/completed');
  f.notify('turn/completed', { turn: { id: 'compact', status: 'failed' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  assert.equal((await f.manager.status('a')).job.state, 'failed');
});

test('unmatched compaction item completion cannot start a continuation', async () => {
  const f = fixture(); await f.submitted();
  f.compactItem('item/completed', 'wrong');
  f.notify('turn/completed', { turn: { id: 'compact', status: 'completed' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
});

test('new desktop operations cancel queued continuation and compaction', async () => {
  for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/archive', 'thread/compact/start', 'review/start']) {
    const f = fixture(); await f.queued();
    f.rpc.emit('desktop-request', { method, params: { threadId: 'a' } });
    f.rpc.status = 'idle'; await f.manager.tick();
    assert.equal(f.calls('thread/compact/start').length, 0, method);
    assert.equal((await f.manager.status('a')).job.continuation.state, 'cancelled', method);
  }
});

test('new user turn after compaction cancels saved continuation, other chat and reads do not', async () => {
  const f = fixture(); await f.ready();
  f.rpc.emit('desktop-request', { method: 'turn/start', params: { threadId: 'other' } });
  f.rpc.emit('desktop-request', { method: 'thread/read', params: { threadId: 'a' } });
  assert.equal((await f.manager.status('a')).job.continuation.state, 'waiting_for_idle');
  f.rpc.emit('desktop-request', { method: 'turn/start', params: { threadId: 'a' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
});

test('desktop request arriving during continuation preflight cancels the operation', async () => {
  const f = fixture(); await f.ready();
  f.rpc.onRead = () => f.rpc.emit('desktop-request', { method: 'turn/start', params: { threadId: 'a' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
});

test('desktop request arriving during compaction preflight cancels the queued job', async () => {
  const f = fixture(); await f.queued(); f.rpc.status = 'idle';
  f.rpc.onRead = () => f.rpc.emit('desktop-request', { method: 'turn/start', params: { threadId: 'a' } });
  await f.manager.tick(); assert.equal(f.calls('thread/compact/start').length, 0);
});

test('continuation start timeout is not retried', async () => {
  const f = fixture(); await f.ready(); f.rpc.startError = true;
  await f.manager.tick(); await f.manager.tick();
  assert.equal(f.calls('turn/start').length, 1);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'start_failed_or_unknown');
});

test('fast continuation completion survives a later RPC acknowledgement', async () => {
  const f = fixture(); await f.ready(); f.rpc.fastCompletion = true;
  await f.manager.tick(); await f.manager.tick();
  assert.equal(f.calls('turn/start').length, 1);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'completed');
});

test('duplicate requests keep the original checkpoint and do not create a second continuation', async () => {
  const f = fixture(); await f.ready(); f.advance(120001);
  const previous = (await f.manager.status('a')).job;
  const duplicate = await f.manager.request('a', 'Again', 'Different checkpoint');
  assert.equal(duplicate.requestId, previous.requestId);
  assert.equal(duplicate.continuation.remainingTasks, previous.continuation.remainingTasks);
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 1);
});

test('checkpoint validation and bridge-only continuation', async () => {
  const f = fixture();
  for (const value of ['', ' ', 'x'.repeat(12001), null, 3]) await assert.rejects(f.manager.request('a', 'Reason', value), /remainingTasks/);
  const socketManager = new CompactionManager(f.rpc);
  await assert.rejects(socketManager.request('a', 'Reason', 'Remaining task'), /stdio bridge/);
});

test('failed or interrupted requesting turn cancels its checkpoint', async () => {
  const f = fixture(); await f.queued();
  f.notify('turn/completed', { turn: { id: 'source', status: 'interrupted' } });
  f.rpc.status = 'idle'; await f.manager.tick();
  assert.equal(f.calls('thread/compact/start').length, 0);
});

test('idle wait has a deadline and expiry does not start the model', async () => {
  const f = fixture(); await f.ready(); f.advance(600001);
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'expired');
});

test('failed continuation is terminal without an automatic retry', async () => {
  const f = fixture(); await f.ready(); await f.manager.tick();
  f.notify('turn/completed', { turn: { id: 'resume', status: 'failed' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 1);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'failed');
});

test('missing compaction turn completion expires without starting the model', async () => {
  const f = fixture(); await f.submitted(); f.compactItem('item/completed');
  f.advance(600001); await f.manager.tick();
  assert.equal(f.calls('turn/start').length, 0);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'expired');
});

test('unverified compaction cannot leave a pending checkpoint indefinitely', async () => {
  const f = fixture(); await f.submitted(); f.advance(600001); await f.manager.tick();
  assert.equal((await f.manager.status('a')).job.continuation.state, 'expired');
  assert.equal(f.calls('turn/start').length, 0);
});

test('a backend turn from another client supersedes the saved continuation', async () => {
  const f = fixture(); await f.ready();
  f.notify('turn/started', { turn: { id: 'remote-user-turn', status: 'inProgress' } });
  await f.manager.tick(); assert.equal(f.calls('turn/start').length, 0);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'cancelled');
});

test('an observed continuation survives a lost acknowledgement without being started twice', async () => {
  const f = fixture(); await f.ready();
  const original = f.rpc.request;
  f.rpc.request = async (method, params) => {
    if (method !== 'turn/start') return original(method, params);
    f.rpc.calls.push({ method, params });
    f.notify('turn/started', { turn: { id: 'resume', status: 'inProgress' } });
    throw new Error('Acknowledgement lost');
  };
  await f.manager.tick(); await f.manager.tick();
  assert.equal(f.calls('turn/start').length, 1);
  assert.equal((await f.manager.status('a')).job.continuation.state, 'running');
  f.notify('turn/completed', { turn: { id: 'resume', status: 'completed' } });
  assert.equal((await f.manager.status('a')).job.continuation.state, 'completed');
});
