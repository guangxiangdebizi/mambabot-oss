// Extended conversation management HTTP routes:
// - POST /api/conversations/batch (archive, unarchive, delete, pin, unpin, moveProject)
// - POST /api/conversations/:id/fork (branch off a message into a standalone new chat)
// - DELETE /api/conversations/:id/messages/:msgId (prune a turn & its descendants)
// - GET /api/conversations/:id/search?q= (in-chat full-branch search)
// - POST /api/conversations/:id/read (mark conversation read for unread badges)
import crypto from 'node:crypto';
import { pathTo } from './store.js';
import { conversationSummary } from './conversation-view.js';
import { searchInConversation } from './search.js';
import { HttpError, readBody, sendJson } from './http.js';

export function createChatExtraRoutes({ store, runs, projects, shares, side, events, notifications }) {
  const emitConv = (action, conv) => {
    if (!events || !conv) return;
    events.emit('conv', { action, conversation: conversationSummary(conv, runs) });
  };

  async function batchConversations(req, res) {
    const body = await readBody(req);
    const ids = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))].slice(0, 200) : [];
    const action = String(body.action || '');
    if (!ids.length) throw new HttpError(400, '请选择至少一个对话');
    if (!['archive', 'unarchive', 'delete', 'pin', 'unpin', 'moveProject'].includes(action)) {
      throw new HttpError(400, '不支持的批量操作');
    }
    let targetProj = null;
    if (action === 'moveProject' && body.projectId) {
      targetProj = projects.get(String(body.projectId));
      if (!targetProj) throw new HttpError(400, '目标项目不存在');
    }
    const affected = [];
    const skipped = [];
    for (const id of ids) {
      const conv = store.get(id);
      if (!conv) continue;
      if (conv.nextTurns && ['moveProject', 'archive', 'delete'].includes(action)) { skipped.push(id); continue; }
      if (action === 'delete') {
        if (runs.isRunning(conv.id)) { skipped.push(id); continue; }
        for (const b of conv.btw || []) side.cancel(b.id);
        await shares.removeForConv(conv.id);
        if (conv.nextTurns || runs.isRunning(conv.id)) { skipped.push(id); continue; }
        await store.delete(conv.id);
        events?.emit('conv', { action: 'delete', id: conv.id });
        affected.push(id);
        continue;
      }
      if (action === 'archive') { conv.archived = true; delete conv.pin; }
      else if (action === 'unarchive') { delete conv.archived; }
      else if (action === 'pin') {
        const pins = store.list().map((c) => c.pin).filter(Number.isFinite);
        if (!Number.isFinite(conv.pin)) conv.pin = pins.length ? Math.min(...pins) - 1 : 0;
        delete conv.archived;
      } else if (action === 'unpin') { delete conv.pin; }
      else if (action === 'moveProject') {
        if (targetProj) conv.projectId = targetProj.id;
        else delete conv.projectId;
        conv.taken = true; // as in patchConversation: listed where the owner put it
      }
      await store.saveNow(conv);
      emitConv('upsert', conv);
      affected.push(id);
    }
    return sendJson(res, 200, { ok: true, affected, skipped });
  }

  async function forkConversation(req, res, conv) {
    const body = await readBody(req).catch(() => ({}));
    const targetId = typeof body?.messageId === 'string' && body.messageId ? body.messageId : conv.leafId;
    const path = targetId ? pathTo(conv, targetId) : [];
    if (!path.length) throw new HttpError(400, '找不到要分叉的消息');
    const created = await store.create({ ...(conv.settings || {}) });
    if (conv.projectId) created.projectId = conv.projectId;
    if (conv.cwd) created.cwd = conv.cwd;
    const idMap = new Map();
    let prevNewId = null;
    for (const m of path) {
      const nid = crypto.randomUUID();
      idMap.set(m.id, nid);
      const clone = structuredClone(m);
      clone.id = nid;
      clone.inherited = true;
      clone.parentId = prevNewId;
      delete clone.clientId;
      if (clone.status === 'running' || clone.status === 'stopping') clone.status = 'stopped';
      created.messages.push(clone);
      prevNewId = nid;
    }
    created.leafId = prevNewId;
    if (conv.tips) created.tips = { ...conv.tips };
    const baseTitle = (conv.title || '新对话').replace(/\s*·\s*分支$/, '');
    created.title = `${baseTitle.slice(0, 34)} · 分支`;
    created.forkedFrom = { convId: conv.id, messageId: targetId };
    await store.saveNow(created);
    emitConv('upsert', created);
    return sendJson(res, 201, { conversation: conversationSummary(created, runs) });
  }

  async function deleteMessage(res, conv, msgId) {
    if (conv.nextTurns) throw new HttpError(409, '请先撤回排队的问题');
    if (runs.isRunning(conv.id)) throw new HttpError(409, '回复进行中，请先停止再删除消息');
    const target = conv.messages.find((m) => m.id === msgId);
    if (!target) throw new HttpError(404, '消息不存在');
    const drop = new Set([msgId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const m of conv.messages) {
        if (!drop.has(m.id) && m.parentId && drop.has(m.parentId)) {
          drop.add(m.id);
          grew = true;
        }
      }
    }
    conv.messages = conv.messages.filter((m) => !drop.has(m.id));
    if (conv.leafId && drop.has(conv.leafId)) {
      const sibling = conv.messages.filter((m) => m.parentId === target.parentId).at(-1);
      conv.leafId = sibling?.id || target.parentId || null;
    }
    store.touch(conv);
    await store.saveNow(conv);
    emitConv('upsert', conv);
    return sendJson(res, 200, { ok: true, removed: drop.size, leafId: conv.leafId });
  }

  function searchBranch(res, conv, url) {
    const q = (url.searchParams.get('q') || '').trim();
    const leaf = url.searchParams.get('leaf') || conv.leafId;
    const hits = q ? searchInConversation(conv, q, { leafId: leaf }) : [];
    return sendJson(res, 200, { query: q, hits });
  }

  async function markRead(res, conv, { replyIds } = {}) {
    if (replyIds !== undefined && (!Array.isArray(replyIds) || replyIds.length > 100)) throw new HttpError(400, '已读消息范围无效');
    const seen = replyIds && new Set(replyIds);
    const replies = (conv.messages || []).filter((m) => m.role === 'assistant' && m.finishedAt && (!seen || seen.has(m.id)));
    const through = replies.reduce((ts, m) => m.finishedAt > ts ? m.finishedAt : ts, '');
    // Older clients send {}. Capture the watermark now, never after an async save.
    const now = new Date().toISOString();
    const watermark = seen ? through : conv.lastReplyAt || now;
    const legacyThrough = !seen || (through && through === conv.lastReplyAt) ? now : through;
    const read = notifications?.markRepliesRead(conv.id, new Set(replies.map((m) => m.id)), legacyThrough);
    const changed = watermark > (conv.lastReadAt || '');
    if (changed) conv.lastReadAt = watermark;
    await Promise.all([read, changed && store.saveNow(conv)]);
    if (changed) emitConv('upsert', conv);
    return sendJson(res, 200, { ok: true, lastReadAt: conv.lastReadAt || null });
  }

  async function orderPinned(req, res) {
    const { ids } = await readBody(req);
    if (!Array.isArray(ids)) throw new HttpError(400, '缺少对话顺序');
    const rank = new Map(ids.map((id, i) => [String(id), i]));
    const pinned = store.list().filter((c) => Number.isFinite(c.pin)).sort((a, b) => a.pin - b.pin);
    const sorted = pinned.map((c, i) => [c, rank.has(c.id) ? rank.get(c.id) : ids.length + i]).sort((a, b) => a[1] - b[1]);
    for (const [i, [c]] of sorted.entries()) {
      if (c.pin === i) continue;
      const conv = store.get(c.id);
      if (!conv) continue;
      conv.pin = i;
      await store.saveNow(conv);
    }
    return sendJson(res, 200, { conversations: sorted.flatMap(([c]) => store.get(c.id) || []).map((c) => conversationSummary(c, runs)) });
  }

  /** The chat a message with this id arrived in, or null (public/outbox.js, long after the send). */
  function whereSent(res, clientId) {
    const has = (x) => x.clientId === clientId;
    const conv = clientId && store.list().find((c) => (c.pendingSend && has(c.pendingSend)) || c.nextTurns?.jobs.some(has)
      || c.withdrawnTurns?.includes(clientId) || c.messages.some((m) => has(m) || m.queued?.some(has) || (m.role === 'assistant' && m.parts?.some(has))));
    return sendJson(res, 200, { conversationId: conv?.id || null });
  }

  return { batchConversations, orderPinned, whereSent, forkConversation, deleteMessage, searchBranch, markRead };
}
