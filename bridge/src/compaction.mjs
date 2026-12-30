import { randomUUID } from 'node:crypto';

export function currentThread(meta = {}, env = process.env) {
  let turn = meta['x-codex-turn-metadata'];
  if (typeof turn === 'string') { try { turn = JSON.parse(turn); } catch { turn = undefined; } }
  const candidates = [turn?.thread_id, meta['openai/threadId'], meta['openai/thread_id'],
    meta.codexThreadId, meta.codex_thread_id, meta.threadId, meta.thread_id, meta.thread?.id];
  const ids = [...new Set(candidates.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim()))];
  if (ids.length > 1) throw new Error('Conflicting caller thread metadata. Refusing to guess.');
  if (ids.length === 1) return ids[0];
  if (env.COMPACTION_ALLOW_ENV_THREAD_ID === 'true' && env.CODEX_THREAD_ID?.trim()) return env.CODEX_THREAD_ID.trim();
  throw new Error('Caller thread metadata missing. A shared MCP process must not guess the current chat.');
}

const pendingStates = new Set(['queued', 'submitting', 'submitted']);
const waitingContinuationStates = new Set(['waiting_for_compaction', 'waiting_for_idle', 'starting']);
const userControlMethods = new Set(['turn/start', 'turn/steer', 'turn/interrupt', 'thread/compact/start',
  'thread/rollback', 'thread/archive', 'thread/delete', 'thread/unsubscribe', 'review/start']);

export class CompactionManager {
  constructor(rpc, { now = Date.now, cooldownMs = 120000, queueTimeoutMs = 600000, completionTimeoutMs = 180000,
    continuationTimeoutMs = 600000, allowContinuation = false, maxEntries = 100 } = {}) {
    this.rpc = rpc;
    this.now = now;
    this.cooldownMs = cooldownMs;
    this.queueTimeoutMs = queueTimeoutMs;
    this.completionTimeoutMs = completionTimeoutMs;
    this.continuationTimeoutMs = continuationTimeoutMs;
    this.allowContinuation = allowContinuation;
    this.maxEntries = maxEntries;
    this.jobs = new Map();
    this.lastSubmitted = new Map();
    rpc.on('notification', message => this.onNotification(message));
    rpc.on('desktop-request', message => this.onDesktopRequest(message));
  }

  async read(threadId) {
    const result = await this.rpc.request('thread/read', { threadId, includeTurns: false });
    if (result?.thread?.id !== threadId) throw new Error('App-server returned a different thread.');
    const status = result.thread.status?.type;
    if (status !== 'active' && status !== 'idle') {
      throw new Error('Target chat is not loaded and healthy in this app-server. No resume or alternate process will be attempted.');
    }
    return status;
  }

  async request(threadId, reason, remainingTasks) {
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 1000) throw new Error('reason must contain 1–1000 characters.');
    if (remainingTasks !== undefined) {
      if (typeof remainingTasks !== 'string' || !remainingTasks.trim() || remainingTasks.length > 12000) throw new Error('remainingTasks must contain 1–12000 characters.');
      if (!this.allowContinuation) throw new Error('Automatic continuation requires the owning desktop stdio bridge.');
    }
    const existing = this.jobs.get(threadId);
    if (existing && (pendingStates.has(existing.state) || waitingContinuationStates.has(existing.continuation?.state))) return this.view(existing);
    const elapsed = this.now() - (this.lastSubmitted.get(threadId) ?? -Infinity);
    if (elapsed < this.cooldownMs) return { state: 'cooldown', retryAfterMs: this.cooldownMs - elapsed };
    if (!existing && this.jobs.size >= this.maxEntries) throw new Error('Compaction job capacity reached. Restart the MCP service to clear old status records.');
    // Reserve before awaiting preflight to deduplicate simultaneous calls.
    const job = { id: randomUUID(), threadId, reason: reason.trim(), state: 'queued', createdAt: this.now(), armed: false,
      sourceTurnId: this.rpc.getActiveTurnId?.(threadId),
      ...(remainingTasks !== undefined ? { remainingTasks: remainingTasks.trim(), continuation: { state: 'waiting_for_compaction' } } : {}) };
    this.jobs.set(threadId, job);
    try { await this.read(threadId); }
    catch (error) { this.jobs.delete(threadId); throw error; }
    return this.view(job);
  }

  // Arm only AFTER the MCP response is written, so this call never waits on itself.
  arm(threadId) { const job = this.jobs.get(threadId); if (job?.state === 'queued') job.armed = true; }

  view(job) {
    return { requestId: job.id, state: job.state, requestedAt: new Date(job.createdAt).toISOString(),
      ...(job.continuation ? { continuation: { ...job.continuation, remainingTasks: job.remainingTasks } } : {}),
      ...(job.error ? { error: job.error } : {}),
      note: job.state === 'queued' ? 'Request queued. Finish the current turn normally. Compaction has not started.' :
        job.state === 'completed' ? 'A contextCompaction completion event was observed.' :
        job.state.startsWith('submitted') ? 'App-server submission is not proof of successful compaction.' : undefined };
  }

  async status(threadId) {
    const runtimeStatus = await this.read(threadId);
    return { available: true, runtimeStatus, job: this.jobs.has(threadId) ? this.view(this.jobs.get(threadId)) : null };
  }

  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const job of this.jobs.values()) {
        if (job.continuation?.state === 'waiting_for_compaction' &&
            this.now() - (job.compactionCompletedAt ?? job.submittedAt ?? job.createdAt) > this.continuationTimeoutMs) {
          job.continuation.state = 'expired'; job.continuation.error = 'Verified compaction completion was not observed before the continuation deadline.';
        }
        if (job.state === 'completed' && job.continuation?.state === 'waiting_for_idle') {
          await this.continueJob(job);
          continue;
        }
        if (job.state === 'submitted' && this.now() - job.submittedAt > this.completionTimeoutMs) {
          job.state = 'submitted_unverified';
        }
        if (job.state !== 'queued' || !job.armed) continue;
        if (this.now() - job.createdAt > this.queueTimeoutMs) { job.state = 'expired'; this.cancelContinuation(job, 'Compaction request expired.'); continue; }
        try {
          if (await this.read(job.threadId) !== 'idle') continue;
          // A desktop request may have cancelled this job while thread/read awaited.
          if (job.state !== 'queued') continue;
          job.state = 'submitting';
          job.submittedAt = this.now();
          this.lastSubmitted.set(job.threadId, job.submittedAt);
          await this.rpc.request('thread/compact/start', { threadId: job.threadId });
          if (job.state === 'submitting') job.state = 'submitted';
        } catch (error) {
          // A lost response can hide a successful submission: never automatically retry it.
          job.state = job.state === 'submitting' ? 'submission_failed_or_unknown' : 'failed';
          job.error = error.message;
          this.cancelContinuation(job, 'Compaction submission failed or is unknown.');
        }
      }
    } finally { this.ticking = false; }
  }

  cancelContinuation(job, reason) {
    if (!job.continuation || ['completed', 'failed', 'cancelled', 'start_failed_or_unknown', 'expired'].includes(job.continuation.state)) return;
    job.continuation.state = 'cancelled'; job.continuation.error = reason;
  }

  onDesktopRequest({ method, params }) {
    if (!userControlMethods.has(method)) return;
    const job = this.jobs.get(params?.threadId);
    if (!job?.continuation) return;
    this.cancelContinuation(job, 'A newer desktop operation superseded the saved continuation.');
    if (job.state === 'queued') job.state = 'cancelled';
  }

  async continueJob(job) {
    const continuation = job.continuation;
    if (this.now() - job.compactionCompletedAt > this.continuationTimeoutMs) {
      continuation.state = 'expired'; continuation.error = 'Chat did not become idle before the continuation deadline.'; return;
    }
    try {
      if (await this.read(job.threadId) !== 'idle' || continuation.state !== 'waiting_for_idle') return;
      continuation.state = 'starting';
      const result = await this.rpc.request('turn/start', { threadId: job.threadId, input: [{ type: 'text', text:
        '这是宿主在上下文压缩完成后发起的自动续跑。请继续此前用户已授权的任务，并遵循当前会话的最新指令。\n\n' +
        '上一轮模型记录的剩余任务：\n' + job.remainingTasks +
        '\n\n完成剩余任务后正常结束；如需用户补充信息，请说明阻碍。仅在确有必要时再次请求压缩。' }] });
      if (typeof result?.turn?.id !== 'string' || !result.turn.id) throw new Error('Continuation turn/start did not return a turn ID; result is unknown.');
      if (continuation.turnId && continuation.turnId !== result.turn.id) throw new Error('Continuation turn ID did not match observed events.');
      continuation.turnId = result.turn.id;
      // Fast turns can complete before the RPC acknowledgement is handled.
      if (continuation.state === 'starting') continuation.state = 'running';
    } catch (error) {
      if (continuation.state === 'cancelled' || continuation.state === 'completed' || continuation.state === 'failed') return;
      if (continuation.state === 'running') { continuation.acknowledgementError = error.message; return; }
      continuation.state = 'start_failed_or_unknown'; continuation.error = error.message;
      // Never retry: a lost response can hide a successfully started model turn.
    }
  }

  onNotification({ method, params }) {
    const job = this.jobs.get(params?.threadId);
    if (!job) return;
    const continuation = job.continuation;
    if (method === 'turn/started' && params.turn?.id && continuation &&
        (job.state === 'queued' && params.turn.id !== job.sourceTurnId ||
         job.compactionTurnId && params.turn.id !== job.compactionTurnId && waitingContinuationStates.has(continuation.state) && continuation.state !== 'starting')) {
      this.cancelContinuation(job, 'A newer backend turn superseded the saved continuation.');
      if (job.state === 'queued') job.state = 'cancelled';
    }
    if (method === 'turn/completed' && job.sourceTurnId && params.turn?.id === job.sourceTurnId && ['failed', 'interrupted'].includes(params.turn.status) && job.state === 'queued') {
      job.state = 'cancelled'; this.cancelContinuation(job, 'The requesting model turn failed or was interrupted.');
    }
    if (method === 'turn/started' && continuation?.state === 'starting' && params.turn?.id) {
      continuation.turnId = params.turn.id; continuation.state = 'running';
    }
    if (method === 'turn/completed' && continuation?.state === 'running' && params.turn?.id === continuation.turnId) {
      continuation.state = params.turn.status === 'completed' ? 'completed' : params.turn.status === 'interrupted' ? 'cancelled' : 'failed';
      if (continuation.state !== 'completed') continuation.error = 'Continuation turn failed or was interrupted.';
    }
    const observingCompaction = ['submitting', 'submitted', 'submitted_unverified', 'completed'].includes(job.state);
    if (!observingCompaction) return;
    if (method === 'item/started' && params.item?.type === 'contextCompaction' && !job.compactionItemId) {
      job.compactionItemId = params.item.id;
      job.compactionTurnId = params.turnId;
    }
    if (method === 'item/completed' && params.item?.type === 'contextCompaction' &&
        job.compactionItemId && params.item.id === job.compactionItemId && params.turnId === job.compactionTurnId) {
      job.state = 'completed';
      job.compactionCompletedAt ??= this.now();
      if (continuation?.state === 'waiting_for_compaction' && job.compactionTurnCompleted) continuation.state = 'waiting_for_idle';
    }
    if (method === 'turn/completed' && job.compactionTurnId && job.compactionTurnId === params.turn?.id &&
        ['failed', 'interrupted'].includes(params.turn.status)) {
      job.state = 'failed'; job.error = 'Compaction turn failed or was interrupted.';
      this.cancelContinuation(job, job.error);
    }
    if (method === 'turn/completed' && job.compactionTurnId && job.compactionTurnId === params.turn?.id && params.turn.status === 'completed') {
      job.compactionTurnCompleted = true;
      if (job.state === 'completed' && continuation?.state === 'waiting_for_compaction') continuation.state = 'waiting_for_idle';
    }
  }
}
