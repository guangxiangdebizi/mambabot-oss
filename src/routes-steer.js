import { resumePlan } from './store.js';
import { conversationSummary as summary } from './conversation-view.js';
import { historyText } from './gemini.js';
import { catalogKey, idOfRuntime, isAgent, machineField, parseRuntime } from './runtimes.js';
import { progressText, sideHistoryText } from './sidequestion.js';
import { HttpError, readBody, sendJson } from './http.js';
import { clientIdOf } from './idempotency.js';
import { readTranslation } from './translate-meta.js';

const COMPACT_RE = /^\/compact(?:\s|$)/;
const MAX_MESSAGE = 20000;
const IDEM_TTL_MS = 30 * 1000;
// Nothing joins what an agent on another platform is at, and what goes to one is confirmed first
// (routes-chat.js): both need the reply before to be over, and the composer.
const ONE_AT_A_TIME = '外部智能体一次只收一条。等这条有回应，或先点停止，再发送';
const FROM_THE_COMPOSER = '发给外部智能体要先确认。点「放回输入框」，再发送';

// A retry may arrive after the next turn started. Match the message, not the
// transient run id: the same reply can survive a restart or a provider switch.
export function checkReply(replyId, current) {
  if (replyId !== undefined && (!replyId || replyId !== current)) {
    throw new HttpError(409, '原回复已结束或切换，未操作当前回复', { replyChanged: true });
  }
}

export function createSteerRoutes({
  reserved = new Set(),
  store, catalog, uploads, runs, projects, side, sends,
  getPrefs, providerName, resolveRuntime, featuresOf, runtimeOf,
  dirOf, geminiDirOf, codexHomeOf = () => undefined, cwdOf, selection, readInput, contentFor, beginMessage, ensureRemote, remoteGate,
}) {
  const convLocks = new Map();
  const idemCache = new Map();

  function withConvLock(convId, fn) {
    const prev = convLocks.get(convId) || Promise.resolve();
    const run = prev.then(fn);
    // The queue goes on whatever `fn` did; its failure is the caller's to handle. (Left
    // unhandled here, a refused tap on 打断并立即发送 ended the whole server.)
    const tail = run.catch(() => {}).then(() => {
      if (convLocks.get(convId) === tail) convLocks.delete(convId);
    });
    convLocks.set(convId, tail);
    return run;
  }

  async function postFollowup(req, res, conv) {
    const body = await readBody(req);
    const clientId = clientIdOf(body);
    const addedBefore = () => {
      const all = conv.messages.flatMap((m) => [...(m.queued || []), ...m.parts.filter((p) => p.type === 'followup')]);
      const followup = all.find((f) => f.clientId === clientId);
      return followup && { followup };
    };
    return sendJson(res, 201, await sends.once(clientId, addedBefore, () => addFollowup(conv, body, clientId)));
  }

  async function addFollowup(conv, body, clientId) {
    const NOT_RUNNING = '这条回复已经结束，请直接发送';
    const target = runs.active.get(conv.id);
    if (!target || !runs.isRunning(conv.id)) throw new HttpError(409, NOT_RUNNING);
    checkReply(body.replyId, target.msg.id);
    if (isAgent(target.msg.requested)) throw new HttpError(409, ONE_AT_A_TIME);
    const { text, files, translation } = await readInput(body);
    if (COMPACT_RE.test(text)) throw new HttpError(400, '压缩上下文要等当前回复结束');
    const entry = {
      id: crypto.randomUUID(),
      text,
      attachments: files.map((f) => uploads.publicView(f)),
      attachmentIds: files.map((f) => f.id),
      createdAt: new Date().toISOString(),
      ...(clientId ? { clientId } : {}),
      ...(translation ? { translation } : {}),
    };
    const content = await contentFor(text, files, target.remote ? { machine: target.remote.host } : null);
    checkReply(target.msg.id, runs.active.get(conv.id)?.msg.id);
    if (!runs.followup(conv.id, entry, content)) throw new HttpError(409, NOT_RUNNING);
    await store.saveNow(conv);
    return { followup: entry };
  }

  async function deleteFollowup(res, conv, fid) {
    const withdrawn = runs.withdrawQueued(conv.id, fid);
    if (withdrawn === null) throw new HttpError(404, '这条排队消息已开始处理或不存在');
    if (withdrawn === false) throw new HttpError(409, '这条补充已送达 CLI；想改写或立刻插话，请直接点「打断并立即发送」');
    await store.saveNow(conv);
    return sendJson(res, 200, { ok: true, followup: withdrawn });
  }

  async function resolveMergedInput(pulled, body) {
    const hasInline = (typeof body.text === 'string' && body.text.trim())
      || (Array.isArray(body.attachments) && body.attachments.length > 0);
    let inline = { text: '', files: [] };
    if (hasInline) inline = await readInput(body);
    const texts = [...pulled.map((p) => (p.text || '').trim()).filter(Boolean), inline.text].filter(Boolean);
    const seenIds = new Set();
    const files = [];
    const pushId = async (id) => {
      if (!id || seenIds.has(id)) return;
      const f = uploads.get(id);
      if (f && await uploads.exists(f)) { seenIds.add(id); files.push(f); }
    };
    for (const p of pulled) {
      for (const id of p.attachmentIds || (p.attachments || []).map((a) => a.id)) await pushId(id);
    }
    for (const f of inline.files) {
      if (!seenIds.has(f.id)) { seenIds.add(f.id); files.push(f); }
    }
    const text = texts.join('\n\n');
    if (text.length > MAX_MESSAGE) throw new HttpError(400, `合并后的消息过长（最多 ${MAX_MESSAGE} 字）`);
    // Several messages sent as one: the originals join the same way, so what is shown still matches.
    const said = [...pulled, inline].filter((p) => (p.text || '').trim());
    const translated = said.find((p) => p.translation);
    const original = translated && said.map((p) => p.translation?.original || p.text.trim()).join('\n\n');
    const translation = translated ? readTranslation({ translation: { ...translated.translation, original } }, text, MAX_MESSAGE * 2) : null;
    return { text, files, translation };
  }

  async function steerConversation(req, res, conv, preBody = null) {
    const body = preBody ?? await readBody(req);
    const idemKey = typeof body.idemKey === 'string' && body.idemKey ? `${conv.id}:${body.idemKey}` : '';
    if (idemKey && idemCache.has(idemKey)) {
      const hit = idemCache.get(idemKey);
      return sendJson(res, hit.status, hit.payload);
    }

    const result = await withConvLock(conv.id, async () => {
      if (idemKey && idemCache.has(idemKey)) return idemCache.get(idemKey);
      const liveRun = runs.active.get(conv.id);
      const expectedLeaf = liveRun?.msg.id ?? conv.leafId;
      checkReply(body.replyId, expectedLeaf);
      let pulled = [];
      /** Back into the reply they waited in, as messages the AI never saw: they can be sent again. */
      const putBack = async () => {
        const reply = liveRun?.msg || conv.messages.find((m) => m.id === conv.leafId);
        const there = new Set((reply?.parts || []).map((p) => p.id));
        const lost = pulled.filter((p) => !there.has(p.id));
        if (reply?.role !== 'assistant' || !lost.length) return;
        reply.parts = [...(reply.parts || []), ...lost.map((p) => ({ type: 'followup', ...p, undelivered: true }))];
        await store.saveNow(conv);
      };
      const hasInline = Boolean((typeof body.text === 'string' && body.text.trim()) || (Array.isArray(body.attachments) && body.attachments.length));
      const to = typeof body.runtime === 'string' && body.runtime ? parseRuntime(body.runtime) : runtimeOf(conv);
      if (isAgent(to) && (!liveRun || hasInline || liveRun.msg.queued?.length)) throw new HttpError(409, liveRun ? ONE_AT_A_TIME : FROM_THE_COMPOSER); // before anything is stopped

      if (liveRun) {
        if (body.replyId && !hasInline && !liveRun.msg.queued?.length) {
          throw new HttpError(409, '排队的补充已处理或撤回，未打断当前回复');
        }
        pulled = runs.drainQueued(conv.id);
        if (!pulled.length && !hasInline) {
          runs.stop(conv.id);
          return { status: 200, payload: { ok: true, steered: false } };
        }
        const done = liveRun.donePromise;
        reserved.add(conv.id);
        runs.stop(conv.id);
        const finishedInTime = await Promise.race([
          done.then(() => true),
          new Promise((r) => setTimeout(() => r(false), 6000)),
        ]);
        if (!finishedInTime) {
          liveRun.child?.kill?.('SIGKILL');
          await Promise.race([done, new Promise((r) => setTimeout(r, 1500))]);
        }
      } else {
        // If A1 ended just before the tap (or was stopped earlier), rescue any undelivered follow-ups on the leaf.
        const leaf = conv.messages.find((m) => m.id === conv.leafId);
        if (leaf?.role === 'assistant' && Array.isArray(leaf.parts)) {
          const undel = leaf.parts.filter((p) => p.type === 'followup' && p.undelivered);
          if (undel.length) {
            pulled = undel;
            leaf.parts = leaf.parts.filter((p) => !(p.type === 'followup' && p.undelivered));
          }
        }
        if (!pulled.length && !hasInline) throw new HttpError(409, '没有正在进行的回复，也没有待发送的排队消息');
      }

      try {
        const merged = await resolveMergedInput(pulled, body);
        if (!merged.text && !merged.files.length) return { status: 200, payload: { ok: true, steered: false } };
        if (COMPACT_RE.test(merged.text)) throw new HttpError(400, '打断插话时不能直接运行 /compact，请等停止后单独发送');

        await ensureRemote(typeof body.runtime === 'string' && body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv));
        const offline = await remoteGate(conv.projectId ? projects.get(conv.projectId) : null, body);
        const leaf = conv.messages.find((m) => m.id === conv.leafId);
        const parentId = leaf?.role === 'assistant' ? leaf.id : (leaf?.parentId ?? null);
        const started = await beginMessage(
          conv,
          { parentId, runtime: body.runtime, model: body.model, effort: body.effort, serviceTier: body.serviceTier, contextLimit: body.contextLimit },
          merged,
          offline,
          { bypassMaxRuns: true, expectedLeaf },
        );
        return {
          status: 201,
          payload: { ok: true, steered: true, pulledIds: pulled.map((p) => p.id), ...started },
        };
      } catch (err) {
        await putBack();
        throw err;
      } finally {
        if (reserved.delete(conv.id)) runs.onCapacity?.();
      }
    });

    if (idemKey) {
      idemCache.set(idemKey, result);
      setTimeout(() => idemCache.delete(idemKey), IDEM_TTL_MS).unref?.();
    }
    return sendJson(res, result.status, result.payload);
  }

  async function postSideQuestion(req, res, conv) {
    const rt = runtimeOf(conv);
    if (rt.provider === 'codex' && !resolveRuntime(idOfRuntime(rt))) throw new HttpError(409, '原 Codex 空间已不可用，请重新选择');
    if (!featuresOf(rt).btw) {
      throw new HttpError(400, rt.machine ? '在其他电脑上运行的对话暂不支持旁路提问，请发送普通消息' : `${providerName(rt.provider)} 暂不支持旁路提问，请发送普通消息`);
    }
    const body = await readBody(req);
    const question = typeof body.text === 'string' ? body.text.trim() : '';
    if (!question) throw new HttpError(400, '问题不能为空');
    if (question.length > MAX_MESSAGE) throw new HttpError(400, `问题过长（最多 ${MAX_MESSAGE} 字）`);
    const allowTools = Boolean(body.allowTools);
    const live = runs.isRunning(conv.id);
    const byId = new Map(conv.messages.map((m) => [m.id, m]));
    let anchor = null;
    let plan = { ok: true, resume: null };
    let progress = '';
    let finished = null;
    if (live) {
      anchor = byId.get(runs.publicState(conv.id).messageId) || null;
      const userMessage = byId.get(anchor?.parentId);
      plan = rt.provider === 'claude' ? resumePlan(conv, userMessage?.parentId ?? null) : { ok: true, resume: null };
      progress = progressText(userMessage, anchor);
      finished = byId.get(userMessage?.parentId) || null;
    } else if (conv.leafId) {
      anchor = byId.get(conv.leafId) || null;
      let a = anchor;
      while (a && a.role !== 'assistant') a = byId.get(a.parentId);
      plan = rt.provider === 'claude' ? resumePlan(conv, a ? a.id : null) : { ok: true, resume: null };
      finished = a || null;
    }
    if (!plan.ok) plan = { ok: true, resume: null };
    const prefs = getPrefs();
    let sel;
    try { sel = selection({}, conv); } catch { sel = { model: conv.settings?.model || prefs.model || 'default', effort: '' }; }
    const info = catalog.find(sel.model, catalogKey(rt));
    const effort = info?.efforts?.includes('low') ? 'low' : '';
    const codexFrom = rt.provider === 'codex' && finished?.provider === 'codex' && !finished.machine && finished.codexPersistent && finished.codexThreadId
      && (finished.account || null) === (rt.account || null)
      ? { threadId: finished.codexThreadId, lastTurnId: finished.codexTurnId || null } : null;
    const geminiFrom = !live && rt.provider === 'gemini' && finished?.provider === 'gemini' && finished.geminiPersistent
      && finished.geminiSessionId && (finished.account || null) === (rt.account || null)
      && conv.tips?.[`gemini:${finished.geminiSessionId}`] === finished.id
      ? { sessionId: finished.geminiSessionId } : null;
    const needHistory = finished && (
      (rt.provider === 'claude' && !plan.resume?.sessionId)
      || (rt.provider === 'codex' && !codexFrom)
      || rt.provider === 'gemini'
    );
    let entry;
    try {
      entry = side.ask(conv, {
        question, anchorId: anchor?.id || null, resume: plan.resume, cwd: cwdOf(conv),
        model: sel.model, effort, progress, provider: rt.provider,
        claudeDir: dirOf(rt.account), geminiDir: geminiDirOf(rt.account), codexHome: rt.provider === 'codex' ? codexHomeOf(rt.account) : undefined,
        codex: codexFrom, gemini: geminiFrom,
        history: needHistory ? historyText(conv, finished.id) : '',
        sideHistory: sideHistoryText(conv),
        allowTools,
      });
    } catch (err) {
      throw new HttpError(err.status || 409, err.message);
    }
    await store.saveNow(conv);
    return sendJson(res, 202, { btw: entry });
  }

  async function clearSideQuestions(res, conv) {
    conv.btw = (conv.btw || []).filter((b) => b.status === 'running');
    conv.btwClearedAt = new Date().toISOString();
    await store.saveNow(conv);
    return sendJson(res, 200, { ok: true, btw: conv.btw });
  }

  async function promoteSideQuestion(res, conv, targetEntry) {
    const rt = runtimeOf(conv);
    const created = await store.create({
      provider: rt.provider, account: rt.account, ...machineField(rt),
      model: conv.settings?.model || null, effort: conv.settings?.effort || null,
      ...(conv.settings?.serviceTier ? { serviceTier: conv.settings.serviceTier } : {}),
      ...(conv.settings?.contextLimit ? { contextLimit: conv.settings.contextLimit } : {}),
    });
    if (conv.projectId) {
      const p = projects.get(conv.projectId);
      if (p) Object.assign(created, { projectId: p.id, cwd: p.dir });
    }
    const since = conv.btwClearedAt || '';
    const chain = (conv.btw || []).filter((b) => (
      (!since || (b.createdAt || '') > since)
      && (b.createdAt || '') <= (targetEntry.createdAt || '')
      && (b.id === targetEntry.id || b.status === 'done' || b.status === 'stopped')
    ));
    let parentId = null;
    for (const item of chain.length ? chain : [targetEntry]) {
      const u = {
        id: crypto.randomUUID(), role: 'user', parentId, createdAt: item.createdAt || new Date().toISOString(),
        status: 'done', parts: [{ type: 'text', text: item.question }], attachments: [],
      };
      const a = {
        id: crypto.randomUUID(), role: 'assistant', parentId: u.id,
        createdAt: item.createdAt || new Date().toISOString(),
        finishedAt: item.finishedAt || new Date().toISOString(),
        status: 'done', provider: rt.provider, ...(rt.account ? { account: rt.account } : {}),
        parts: [{ type: 'text', text: item.answer || '（无回答内容）' }],
      };
      created.messages.push(u, a);
      parentId = a.id;
    }
    created.leafId = parentId;
    created.title = `旁路：${targetEntry.question.replace(/\s+/g, ' ').trim().slice(0, 34)}`;
    await store.saveNow(created);
    return sendJson(res, 201, { conversation: summary(created, runs) });
  }

  async function sideQuestionApi(req, res, conv, id, method) {
    if (!id && method === 'DELETE') return clearSideQuestions(res, conv);
    const entry = (conv.btw || []).find((b) => b.id === id);
    if (!entry) throw new HttpError(404, '旁路提问不存在');
    if (method === 'GET') return sendJson(res, 200, { btw: entry });
    if (method === 'POST') {
      const body = await readBody(req);
      if (body.action === 'stop') {
        side.stop(id);
        await store.saveNow(conv);
        return sendJson(res, 200, { ok: true, btw: entry });
      }
      if (body.action === 'promote') return promoteSideQuestion(res, conv, entry);
      throw new HttpError(400, '不支持的旁路提问操作');
    }
    if (method === 'DELETE') {
      side.cancel(id);
      conv.btw = (conv.btw || []).filter((b) => b.id !== id);
      await store.saveNow(conv);
      return sendJson(res, 200, { ok: true });
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  return { postFollowup, deleteFollowup, steerConversation, postSideQuestion, sideQuestionApi };
}
