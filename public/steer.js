import { attachmentBlock } from './attachments.js';
import { userBubble } from './chat-link.js';
import { el } from './dom.js';
import { icon } from './icons.js';
import { translated, wantsTranslation } from './translate.js';
import { ownText, sentNote } from './translate-view.js';
import { clock, elapsed, fullTime } from './time.js';

const TOOL_LABEL = {
  Bash: '运行命令', Read: '读取文件', Write: '写入文件', Edit: '编辑文件', MultiEdit: '编辑文件',
  Glob: '查找文件', Grep: '搜索内容', WebFetch: '获取网页', WebSearch: '网络搜索',
  commandExecution: '运行命令', fileChange: '修改文件', mcpToolCall: '调用工具',
};

export function timeStamp(iso, cls = 'msg-time') {
  const text = clock(iso);
  if (!text) return null;
  const t = el('time', cls, text);
  t.dateTime = iso;
  t.title = fullTime(iso);
  return t;
}

export function replyTime(msg) {
  const end = msg.finishedAt;
  const t = timeStamp(end || msg.createdAt);
  if (!t) return null;
  const took = end ? elapsed(msg.createdAt, end) : '';
  if (took) t.textContent += ` · 用时 ${took}`;
  t.title = end ? `开始：${fullTime(msg.createdAt)}\n完成：${fullTime(end)}` : `开始：${fullTime(msg.createdAt)}`;
  return t;
}

export function runtimeDisplayName(rt) {
  if (!rt) return 'AI 助理';
  const label = rt.provider === 'codex' ? 'Codex' : rt.provider === 'gemini' ? 'Antigravity'
    : rt.provider === 'claude' ? 'Claude' : (rt.name || rt.provider || 'AI').split('·')[0].trim();
  if (rt.machineName) return `「${rt.machineName}」上的 ${label}`;
  if (rt.short) return rt.short;
  return label;
}

export function queuedNote(part, msg, rt) {
  if (part.sending) return '发送中…';
  const who = runtimeDisplayName(rt);
  const provider = rt?.provider || msg?.provider || 'claude';
  if (msg?.parts?.some((p) => p.type === 'approval' && p.state === 'pending')) {
    return `已排队 · 处理完授权后交给 ${who}`;
  }
  const liveSteer = Boolean(rt?.features?.liveSteer ?? (provider === 'claude'));
  if (part.injected || part.stdinWritten) {
    const step = [...(msg?.parts || [])].reverse().find((p) => p.type === 'tool' && p.state === 'running');
    if (step) {
      const mins = step.at ? Math.floor((Date.now() - new Date(step.at)) / 60000) : 0;
      const label = TOOL_LABEL[step.name] || step.name;
      return `已发送 · ${who} 完成「${label}${mins >= 1 ? `（已 ${mins} 分钟）` : ''}」后会看到`;
    }
    return `已发送 · ${who} 完成当前步骤后会看到`;
  }
  if (liveSteer) {
    return `已排队 · ${who} 就绪后会立即插入本轮`;
  }
  return `已排队 · ${who} 完成本轮后接着处理（点「立即发送」可打断马上处理）`;
}

export function followupView(part, { queued = false, msg = null, rt = null, attachmentView } = {}) {
  const box = el('div', `followup${queued ? ' queued' : ''}${part.undelivered ? ' undelivered' : ''}`);
  if (part.attachments?.length && attachmentView) {
    const files = el('div', 'user-attach');
    for (const a of part.attachments) files.append(attachmentView(a));
    box.append(files);
  }
  if (part.text) box.append(userBubble(ownText(part, part.text)));
  if (part.translation) box.append(sentNote(part, part.text));
  if (!queued && !part.undelivered && !part.sending) {
    const time = timeStamp(part.createdAt, 'followup-note msg-time');
    if (time) box.append(time);
  }
  if (queued) {
    const note = el('div', 'followup-note');
    note.append(el('span', '', queuedNote(part, msg, rt)));
    if (!part.sending) {
      const nowBtn = el('button', 'link-btn', '立即发送');
      nowBtn.type = 'button';
      nowBtn.dataset.action = 'steer-now';
      if (msg) nowBtn.dataset.replyId = msg.id;
      nowBtn.title = '打断当前回复，立即发送并处理这条消息';
      note.append(nowBtn);
      if (!part.stdinWritten && !part.injected) {
        const backBtn = el('button', 'link-btn', '撤回改写');
        backBtn.type = 'button';
        backBtn.dataset.action = 'withdraw-followup';
        backBtn.dataset.id = part.id;
        backBtn.title = '撤回这条尚未处理的排队消息，连同附件放回输入框';
        note.append(backBtn);
      }
    }
    box.append(note);
  }
  if (part.undelivered) {
    const sent = clock(part.createdAt);
    const note = el('div', 'followup-note');
    const txt = el('span', '', `${sent ? `${sent} · ` : ''}未送达：回复在这条消息送达前已停止`);
    if (sent) txt.title = fullTime(part.createdAt);
    note.append(txt);
    const resend = el('button', 'link-btn', '立即重发');
    resend.type = 'button';
    resend.dataset.action = 'steer-now';
    if (msg) resend.dataset.replyId = msg.id;
    resend.title = '作为新的一轮消息立即发送';
    note.append(resend);
    if (part.text || part.attachments?.length) {
      const b = el('button', 'link-btn', '放回输入框');
      b.type = 'button';
      b.dataset.action = 'refill-followup';
      b.dataset.id = part.id || '';
      b.dataset.text = ownText(part, part.text) || '';
      note.append(b);
    }
    box.append(note);
  }
  return box;
}

export function attachmentsToComposerItems(attachments = [], makeKey = () => `${Date.now()}-${Math.random()}`) {
  return (attachments || []).filter((a) => a && a.id && !a.cleaned).map((a) => ({
    key: makeKey(), id: a.id, name: a.name || '附件', type: a.type || 'application/octet-stream',
    size: a.size || 0, image: Boolean(a.image), status: 'ready',
    url: a.image ? `/api/uploads/${encodeURIComponent(a.id)}` : null,
  }));
}

/**
 * Decouples the red Stop button (ALWAYS emergency-stops without sending anything)
 * from the explicit Steer button ("打断并发送", shown while live when draft or queued items exist).
 */
export function syncStopButton(stopBtn, steerBtn, { live, stopping, steerMode, hasDraft, blocked = '', queuedCount }) {
  stopBtn.classList.remove('steer');
  if (stopBtn.dataset.icon !== 'stop') {
    stopBtn.dataset.icon = 'stop';
    stopBtn.replaceChildren(icon('stop'));
  }
  stopBtn.disabled = !live || stopping;
  const stopLabel = stopping ? '正在停止…' : '停止生成（不发送草稿）';
  stopBtn.setAttribute('aria-label', stopLabel);
  stopBtn.title = stopLabel;

  if (!steerBtn) return;
  steerBtn.hidden = !steerMode;
  if (!steerMode) return;
  // What is queued already does not wait for a file of the draft.
  steerBtn.disabled = !live || stopping || Boolean(hasDraft && blocked);
  const label = el('span', '', stopping ? '打断中…' : (hasDraft ? '打断' : `立即发送${queuedCount > 1 ? ` (${queuedCount})` : ''}`));
  if (hasDraft && !stopping) label.append(el('span', 'steer-rest', '并发送')); // dropped on a crowded phone row
  // Redrawn only when it says something else: this runs with every piece of a streaming reply.
  if (steerBtn.dataset.says !== label.textContent) {
    steerBtn.dataset.says = label.textContent;
    steerBtn.setAttribute('aria-label', label.textContent); // the tightest row shows the icon alone
    steerBtn.replaceChildren(icon('steer', 14), label);
  }
  steerBtn.title = (hasDraft && blocked) || (hasDraft
    ? '打断当前回复并立即发送输入内容（⌘/Ctrl+Enter）'
    : '打断当前回复，立即发送排队的补充消息');
}

export function createSteerController({
  state, ui, api, toast, setError, localId, runMessage, selBody, afterStart,
  closeStream, reloadCurrent, restoreComposer, stashDraft, renderAttachments, autosize, updateChrome, drafts, draftKey,
}) {
  let steering = false;

  function putInComposer(entry) {
    const cur = ui.input.value.trim();
    ui.input.value = [cur, ownText(entry, entry?.text) || ''].filter(Boolean).join('\n\n');
    const restored = attachmentsToComposerItems(entry?.attachments || [], localId);
    if (restored.length) {
      const seen = new Set(state.attachments.map((a) => a.id).filter(Boolean));
      state.attachments.push(...restored.filter((a) => !seen.has(a.id)));
    }
    renderAttachments(); // saves the draft as well: it is no longer queued anywhere
    autosize();
    ui.input.focus();
  }

  async function steerNow({ includeComposer = false, replyId = state.run?.messageId } = {}) {
    const conv = state.conv;
    if (!conv?.id || steering) return;
    if (replyId && replyId !== (state.run?.messageId || conv.leafId)) {
      toast('这条补充属于之前的回复，请先放回输入框');
      return;
    }
    const blocked = includeComposer && attachmentBlock(state.attachments);
    if (blocked) { setError(ui.composerError, blocked); return; }
    setError(ui.composerError, '');
    let text = includeComposer ? ui.input.value.trim() : '';
    let translation;
    if (wantsTranslation(text)) { // 发送前翻译
      const sent = await translated(text, { kind: 'steer' });
      if (!sent || steering) return;
      text = sent.text;
      translation = sent.translation || undefined;
    }
    const ready = includeComposer ? state.attachments.filter((a) => a.status === 'ready') : [];
    const saved = includeComposer ? { text: ui.input.value, attachments: state.attachments.slice() } : null;
    if (includeComposer && (text || ready.length)) {
      ui.input.value = '';
      state.attachments = [];
      drafts.delete(draftKey(conv));
      renderAttachments();
      autosize();
    }
    steering = true;
    const prevMsg = runMessage();
    if (prevMsg) prevMsg.status = 'stopping';
    updateChrome();
    closeStream();
    try {
      const res = await api(`/api/conversations/${conv.id}/steer`, {
        method: 'POST',
        body: {
          idemKey: localId(),
          replyId,
          ...(text ? { text, translation } : {}),
          ...(ready.length ? { attachments: ready.map((a) => a.id) } : {}),
          ...selBody(),
        },
      });
      if (saved) for (const a of saved.attachments) if (a.url) URL.revokeObjectURL(a.url);
      if (state.conv?.id !== conv.id) return;
      if (!res.steered || state.conv !== conv) { await reloadCurrent(); return; }
      if (prevMsg) {
        prevMsg.status = 'stopped';
        prevMsg.finishedAt = new Date().toISOString();
        delete prevMsg.queued;
        prevMsg.parts = (prevMsg.parts || []).filter((p) => !(p.type === 'followup' && p.undelivered));
      }
      state.conv.messages.push(res.userMessage, res.assistantMessage);
      afterStart(res);
    } catch (err) {
      if (state.conv?.id !== conv.id) { // the composer shown now belongs to another chat
        if (saved) stashDraft(conv, saved.text, saved.attachments);
        if (err.status !== 401) toast(saved ? '打断没有成功，内容已放回原对话的输入框' : '原对话打断没有成功');
        return;
      }
      if (saved) restoreComposer(saved.text, saved.attachments);
      if (err.status !== 401) setError(ui.composerError, err.message);
      await reloadCurrent();
    } finally {
      steering = false;
      updateChrome();
    }
  }

  async function stopOnly() {
    const conv = state.conv;
    if (!conv?.id || steering) return;
    ui.stop.disabled = true;
    try {
      await api(`/api/conversations/${conv.id}/stop`, { method: 'POST', body: { replyId: state.run?.messageId } });
    } catch (err) {
      if (state.conv?.id !== conv.id) return;
      if (err.status === 409) { await reloadCurrent(); if (err.data?.replyChanged) toast(err.message); }
      else if (err.status !== 401) setError(ui.composerError, err.message);
    }
  }

  async function steerFromButton() {
    const conv = state.conv;
    if (!conv?.id || steering) return;
    const asking = state.askMode === 'ask';
    const hasDraft = !asking && Boolean(ui.input.value.trim() || state.attachments.some((a) => a.status === 'ready'));
    await steerNow({ includeComposer: hasDraft });
  }

  async function withdrawFollowup(fid) {
    const conv = state.conv;
    if (!conv?.id || !fid) return;
    try {
      const { followup } = await api(`/api/conversations/${conv.id}/followups/${fid}`, { method: 'DELETE' });
      if (state.conv?.id !== conv.id) {
        stashDraft(conv, ownText(followup, followup.text), attachmentsToComposerItems(followup.attachments, localId));
        toast('已撤回，内容在原对话的输入框里');
        return;
      }
      const msg = runMessage();
      if (msg?.queued) msg.queued = msg.queued.filter((q) => q.id !== fid);
      putInComposer(followup);
      await reloadCurrent();
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  function refillFollowup(fid, fallbackText = '') {
    const conv = state.conv;
    let found = null;
    for (const m of conv?.messages || []) {
      if (m.role !== 'assistant') continue;
      found = (m.parts || []).find((p) => p.type === 'followup' && p.id === fid);
      if (found) break;
    }
    putInComposer(found || { text: fallbackText, attachments: [] });
  }

  return { steerNow, stopOnly, steerFromButton, stopOrSteer: stopOnly, withdrawFollowup, refillFollowup };
}
