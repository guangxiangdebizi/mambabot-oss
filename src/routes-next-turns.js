// A future question belongs to the conversation, never to the running CLI's input.
// Only the head has a parent. The next parent is known when this head actually starts.
import { randomUUID } from 'node:crypto';
import { HttpError, readBody, sendJson } from './http.js';
import { clientIdOf } from './idempotency.js';
import { isAgent } from './runtimes.js';

const changed = () => new HttpError(409, '回复或队列已变化，请查看当前对话后重试');
const leaf = (conv) => conv.messages.find((m) => m.id === conv.leafId);

function replace(conv, state) {
  if (state.jobs.length) conv.nextTurns = { ...state, revision: randomUUID() };
  else delete conv.nextTurns;
}

export function createNextTurns({ store, runs, reserved, projects, uploads, sends, readInput, runtimeOf, notify, wake }) {
  const edits = new Map();
  const idle = (c) => !runs.isRunning(c.id) && !runs.finishing.has(c.leafId) && !reserved.has(c.id);

  // Serialize edits, not the slow probes needed to start a turn. Withdrawal must still
  // work during those probes, so launch checks the exact job again before consuming it.
  async function edit(conv, change, { prepare, reschedule = true } = {}) {
    const prior = edits.get(conv.id);
    const work = Promise.resolve(prior).catch(() => {}).then(async () => {
      // Validate attachments in request order; a fast text message must not pass a file.
      const input = prepare && await prepare();
      if (store.get(conv.id) !== conv) throw changed();
      const before = conv.nextTurns;
      const receipts = conv.withdrawnTurns;
      change(before, input);
      const applied = conv.nextTurns;
      store.touch(conv);
      try { await store.saveNow(conv); }
      catch (err) {
        if (conv.nextTurns === applied) {
          conv.nextTurns = before;
          conv.withdrawnTurns = receipts;
        }
        throw err;
      }
      notify(conv);
    });
    edits.set(conv.id, work);
    try { await work; }
    finally {
      if (edits.get(conv.id) === work) {
        edits.delete(conv.id);
        if (reschedule) wake();
      }
    }
  }

  function checkTarget(conv, replyId) {
    const project = conv.projectId && projects.get(conv.projectId);
    if (!replyId || replyId !== conv.leafId || leaf(conv)?.role !== 'assistant' || conv.pendingSend
      || conv.archived || (conv.projectId && (!project || project.archived))
      || (conv.nextTurns && conv.nextTurns.leafId !== replyId)) throw changed();
    if (isAgent(runtimeOf(conv))) throw new HttpError(400, '外部智能体需要逐条确认，不能排队发送');
  }

  async function handle(req, res, conv, method, id) {
    if (method === 'DELETE' && id) {
      await edit(conv, (q) => {
        const job = q?.jobs.find((j) => j.id === id);
        if (!job) throw changed();
        // A retry from a disconnected tab must not resurrect a withdrawn question.
        conv.withdrawnTurns = [...(conv.withdrawnTurns || []), job.clientId];
        replace(conv, { ...q, jobs: q.jobs.filter((j) => j !== job) });
      });
      return sendJson(res, 200, { ok: true });
    }
    if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
    const body = await readBody(req);
    if (id) {
      await edit(conv, (q) => {
        checkTarget(conv, body.replyId);
        if (!q?.error || q.jobs[0].id !== id || !idle(conv)) throw changed();
        replace(conv, { ...q, error: null, approved: true });
      });
      return sendJson(res, 200, { ok: true });
    }
    const clientId = clientIdOf(body);
    if (!clientId) throw new HttpError(400, '排队消息缺少发送标识');
    const pending = () => conv.nextTurns?.jobs.some((j) => j.clientId === clientId);
    const withdrawn = () => conv.withdrawnTurns?.includes(clientId);
    const started = () => conv.messages.some((m) => m.role === 'user' && m.clientId === clientId);
    await sends.once('next:' + conv.id + ':' + clientId, () => pending() || withdrawn() || started(), async () => {
      checkTarget(conv, body.replyId);
      const projectId = conv.projectId ?? null;
      const settings = conv.settings;
      await edit(conv, (q, { text, files, translation }) => {
        if (/^\/compact(?:\s|$)/.test(text)) throw new HttpError(400, '请等回复结束后单独压缩上下文');
        checkTarget(conv, body.replyId);
        if ((conv.projectId ?? null) !== projectId || conv.settings !== settings) throw changed();
        const job = { next: true, id: randomUUID(), clientId, projectId, at: new Date().toISOString(),
          body: { text, attachments: files.map((f) => f.id), translation } };
        replace(conv, { ...q, leafId: body.replyId, jobs: [...(q?.jobs || []), job] });
      }, { prepare: () => readInput(body) });
      return true;
    });
    // Deduplicate the operation, not its old UI state. A lost response can outlive
    // the wait or even a withdrawal in a different browser.
    const queueStatus = pending() ? 'pending' : withdrawn() ? 'withdrawn' : started() ? 'started' : 'settled';
    return sendJson(res, 201, { queued: queueStatus === 'pending', queueStatus });
  }

  function view(conv) {
    return conv.nextTurns?.jobs.map(({ id, body }, i) => ({
      id, text: body.translation?.original || body.text,
      attachments: body.attachments.map((key) => uploads.get(key)).filter(Boolean).map((f) => uploads.publicView(f)),
      ...(i === 0 && conv.nextTurns.error ? { error: conv.nextTurns.error } : {}),
    })) || [];
  }

  function ready(conv) {
    const q = conv?.nextTurns;
    return q && !q.error && !edits.has(conv.id) && idle(conv) ? q.jobs[0] : null;
  }

  function check(conv, job, continuing = false) {
    const q = conv.nextTurns;
    if (job?.next) {
      if (ready(conv) !== job || q.leafId !== conv.leafId) throw changed();
      if (store.unsaved?.has(conv.id)) throw new HttpError(409, '上一轮还没有保存成功，请先检查存储');
      if (!q.approved && leaf(conv)?.status !== 'done') throw new HttpError(409, '上一轮已停止或未正常完成');
    } else if (q && !(continuing && q.leafId === conv.leafId)) {
      throw new HttpError(409, '这个对话还有排队的问题，请先处理队列');
    }
    if (conv.pendingSend !== (job?.next ? undefined : job)) throw changed();
  }

  // Called inside the synchronous launch transaction. Failover and explicit interruption
  // replace the predecessor, but only a real queue dispatch consumes a question.
  function advance(conv, job, leafId) {
    const q = conv.nextTurns;
    if (!q) return;
    replace(conv, { leafId, jobs: job?.next ? q.jobs.slice(1) : q.jobs });
  }

  async function pause(conv, job, error) {
    if (ready(conv) !== job) return;
    await edit(conv, (q) => {
      if (q?.jobs[0] === job && idle(conv)) replace(conv, { ...q, error, approved: false });
    }, { reschedule: false });
  }

  return { handle, view, ready, check, advance, pause };
}
