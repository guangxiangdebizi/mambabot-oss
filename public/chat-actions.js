// Cohesive Wave 1 conversation action helpers (kept out of app.js to preserve the 2400-line cap):
// - Fork conversation from any message into an independent chat
// - Prune/delete a single message turn & descendants
// - Archive/unarchive & move conversation between projects
// - One-off switch-model Regenerate menu (compare models without mutating chat default)
// - Jump to any historical message via ?around= + highlight flash
// - Long-paste auto-attachment (over the saved character limit -> pasted-.txt)
// - Live multi-tab / multi-device SSE conversation list & active state sync

import { longPasteLimit, pastedFile } from './long-paste.js';
import { activeProjects } from './sidebar-archive.js';
import { forgetChatTitle, noteChatTitle } from './chat-link.js';

export function createChatActions({
  state, ui, api, toast, confirmDialog, openMenu, startTurn,
  openConversation, reloadCurrent, refreshList, renderList, render,
  byId, isLive, addFiles, takesFiles, updateContextMeter, updateChrome,
}) {
  async function forkConversation(convId = state.conv?.id, messageId = null) {
    if (!convId) { toast('当前还没有打开对话'); return; }
    try {
      const res = await api(`/api/conversations/${encodeURIComponent(convId)}/fork`, {
        method: 'POST', body: messageId ? { messageId } : {},
      });
      await refreshList();
      await openConversation(res.conversation.id);
      toast('已分叉为独立新对话');
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  async function deleteMessage(msgId) {
    const conv = state.conv;
    if (!conv?.id || !msgId) return;
    if (isLive()) { toast('回复进行中，请先停止再删除消息'); return; }
    if (!(await confirmDialog('删除这条消息？', '此消息及其后续分支回复会一并移除，删除后无法恢复。', '删除', true))) return;
    try {
      await api(`/api/conversations/${encodeURIComponent(conv.id)}/messages/${encodeURIComponent(msgId)}`, { method: 'DELETE' });
      await reloadCurrent();
      toast('已删除消息');
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  async function archiveConversation(id, archived) {
    try {
      await api(`/api/conversations/${encodeURIComponent(id)}`, { method: 'PATCH', body: { archived } });
      if (state.conv?.id === id) state.conv.archived = archived;
      await refreshList();
      toast(archived ? '已归档' : '已取消归档');
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  function moveConversationProject(anchor, convId, currentProjectId = null) {
    const items = [
      ...(currentProjectId ? [{
        icon: 'x', label: '移出项目（放入普通对话）',
        run: () => patchProject(convId, null),
      }] : []),
      ...activeProjects(state.projects).filter((p) => p.id !== currentProjectId).map((p) => ({
        icon: p.remote ? 'monitor' : 'folder',
        label: `移入「${p.name}」`,
        run: () => patchProject(convId, p.id),
      })),
    ];
    if (!items.length) { toast('还没有可移入的其他项目'); return; }
    openMenu(anchor, items);
  }

  async function patchProject(convId, projectId) {
    try {
      await api(`/api/conversations/${encodeURIComponent(convId)}`, { method: 'PATCH', body: { projectId } });
      if (state.conv?.id === convId) state.conv.projectId = projectId;
      await refreshList();
      const space = state.projects.find((p) => p.id === projectId);
      toast(space?.chatsShared ? '已移入项目，成员能看到这个对话' : projectId ? '已移入项目' : '已移出项目');
    } catch (err) {
      if (err.status !== 401) toast(err.message);
    }
  }

  /**
   * For the menu of a chat in a space whose members see its chats: keeps this one from them, or no
   * longer. Empty where there is nothing to choose.
   */
  function memberItems(conv) {
    const project = state.projects.find((p) => p.id === conv?.projectId);
    if (!project?.chatsShared && !project?.chatsHidden?.includes(conv?.id)) return [];
    const hidden = project.chatsHidden.includes(conv.id);
    return [{
      icon: 'shield', label: hidden ? '取消私密（成员可见）' : '设为私密，不给成员看',
      run: async () => {
        try {
          await api(`/api/projects/${encodeURIComponent(project.id)}/team/chats/${encodeURIComponent(conv.id)}`, { method: 'PUT', body: { hidden: !hidden } });
          await refreshList();
          toast(hidden ? (project.chatsShared ? '成员又能看到这个对话了' : '已取消私密') : '成员看不到这个对话了，从它分叉出来的也一样');
        } catch (err) { if (err.status !== 401) toast(err.message); }
      },
    }];
  }

  /** One-off regenerate menu: retry with current model OR pick another model/runtime for comparison. */
  function openRegenerateMenu(anchor, assistantId, regenerateCurrent) {
    if (isLive()) return;
    const msg = byId().get(assistantId);
    if (!msg) return;
    const items = [
      { icon: 'refresh', label: '用当前模型重新生成', run: () => regenerateCurrent(assistantId) },
    ];
    for (const rt of (state.runtimes || []).filter((r) => r.available)) {
      const top = (rt.models || []).slice(0, 3);
      for (const m of top) {
        const label = rt.agent ? `换用 ${rt.name}` : state.runtimes.length > 1 ? `换用 ${rt.short || rt.name} · ${m.displayName}` : `换用 ${m.displayName}`;
        items.push({
          icon: 'sparkles',
          label,
          run: () => regenerateWith(msg.parentId, { runtime: rt.id, model: m.value, effort: m.defaultEffort || undefined }),
        });
      }
    }
    openMenu(anchor, items.slice(0, 10));
  }

  async function regenerateWith(userMessageId, sel) {
    if (state.conv?.id) await startTurn(`/api/conversations/${state.conv.id}/regenerate`, { userMessageId, ...sel });
  }

  /** Jumps to any message in the current chat, loading `?around=` from the server if deferred. */
  async function jumpToMessage(msgId) {
    const conv = state.conv;
    if (!conv?.id || !msgId) return;
    const existing = conv.messages.find((m) => m.id === msgId);
    if (!existing || existing.deferred) {
      await openConversation(conv.id, { around: msgId });
      return;
    }
    // Ensure the message is inside the rendered slice
    const node = ui.messages.querySelector(`article.msg[data-id="${CSS.escape(msgId)}"]`);
    if (!node) {
      state.renderCount = conv.messages.length;
      render();
    }
    requestAnimationFrame(() => {
      const elNode = ui.messages.querySelector(`article.msg[data-id="${CSS.escape(msgId)}"]`);
      if (!elNode) return;
      state.stick = false;
      elNode.scrollIntoView({ behavior: 'smooth', block: 'center' });
      elNode.classList.remove('msg-hit-flash');
      void elNode.offsetWidth;
      elNode.classList.add('msg-hit-flash');
    });
  }

  /** Packages oversized pasted text into a `.txt` upload so the composer stays snappy. */
  function handleLongPaste(e) {
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) {
      e.preventDefault();
      addFiles(files);
      return true;
    }
    const text = e.clipboardData?.getData('text/plain') || '';
    if (takesFiles() && text.length > longPasteLimit()) {
      e.preventDefault();
      addFiles([pastedFile(text, 'txt')]);
      toast(`超长文本（${text.length.toLocaleString()} 字）已自动转为附件上传`);
      return true;
    }
    return false;
  }

  /** Turns the text in the composer into a Markdown attachment. */
  function pasteAsMarkdown() {
    const text = ui.input?.value || '';
    if (!text.trim()) {
      toast('先在输入框写下或粘贴要转成附件的文字');
      return;
    }
    addFiles([pastedFile(text, 'md')]);
    ui.input.value = '';
    ui.input.dispatchEvent(new Event('input', { bubbles: true }));
    toast('已转为 Markdown 附件');
  }

  let listSyncTimer = null;
  function scheduleListSync() {
    clearTimeout(listSyncTimer);
    listSyncTimer = setTimeout(() => refreshList(), 350);
  }

  /** Live multi-tab / multi-device SSE sync for conversation creations, titles, states & deletes. */
  function onConvEvent(ev) {
    if (!ev) return;
    if (ev.action === 'delete' && ev.id) {
      forgetChatTitle(ev.id);
      if (state.scheduledTasks?.length) scheduleListSync(); // it may have been a run of one of them
      state.conversations = state.conversations.filter((c) => c.id !== ev.id);
      state.pinnedConvs = (state.pinnedConvs || []).filter((c) => c.id !== ev.id);
      if (state.projectConvs) {
        for (const [pid, list] of state.projectConvs.entries()) {
          if (list.some((c) => c.id === ev.id)) state.projectConvs.set(pid, list.filter((c) => c.id !== ev.id));
        }
      }
      renderList();
      return;
    }
    const c = ev.conversation;
    if (!c?.id) return;
    noteChatTitle(c.id, c.title);
    const patchIn = (arr) => {
      if (!Array.isArray(arr)) return false;
      const idx = arr.findIndex((x) => x.id === c.id);
      if (idx >= 0) { arr[idx] = { ...arr[idx], ...c, waiting: c.waiting }; return true; }
      return false;
    };
    const hit = [state.conversations, state.pinnedConvs, ...(state.projectConvs?.values() || [])].map(patchIn).some(Boolean);
    if (hit) renderList();
    // A scheduled run counts in its task's row, and changes lists when the owner writes in it.
    if (!hit || c.scheduledTask) scheduleListSync();

    if (state.conv?.id === c.id) {
      if (c.title && c.title !== state.conv.title) { state.conv.title = c.title; updateChrome(); }
      state.conv.scheduledTask = c.scheduledTask;
      if (c.compactHintClosed && !state.conv.compactHintClosed) { state.conv.compactHintClosed = true; updateChrome(); }
      // Another tab started or settled a run on this open chat -> catch up seamlessly.
      const waiting = state.conv.waitingSend ? (state.conv.waitingSend.error ? 'failed' : 'queued') : undefined;
      if ((c.nextRevision ?? null) !== (state.conv.nextRevision ?? null)) reloadCurrent();
      else if (!state.sending && c.waiting !== waiting) reloadCurrent();
      else if (c.running && !isLive()) reloadCurrent();
      else if (!c.running && isLive()) reloadCurrent();
    }
  }

  function markCurrentRead() {
    const conv = state.conv;
    if (!conv?.id || document.visibilityState !== 'visible') return;
    const replyIds = conv.messages.filter((m) => m.role === 'assistant' && !m.deferred && m.finishedAt).slice(-100).map((m) => m.id);
    if (replyIds.length) api(`/api/conversations/${encodeURIComponent(conv.id)}/read`, { method: 'POST', body: { replyIds } }).catch(() => {});
  }

  function syncMeter() {
    updateContextMeter(state.conv?.contextMeter || null);
  }

  // Global quote bus (used by Doctor self-healing & Monitor AI diagnostics without bloating app.js)
  window.addEventListener('mambabot:paste-as-md', () => pasteAsMarkdown());

  window.addEventListener('mambabot:quote', (e) => {
    const snippet = String(e.detail || '').trim();
    if (!snippet || !ui.input) return;
    ui.input.value = ui.input.value ? `${ui.input.value.trimEnd()}\n\n${snippet}` : snippet;
    ui.input.dispatchEvent(new Event('input', { bubbles: true }));
    ui.input.focus();
  });

  // PWA Web Share Target handler (?shared_title=...&shared_text=...&shared_url=...)
  const params = new URLSearchParams(location.search);
  const shared = [params.get('shared_title'), params.get('shared_text'), params.get('shared_url')].map((s) => (s || '').trim()).filter(Boolean);
  if (shared.length && ui.input) {
    ui.input.value = shared.join('\n');
    ui.input.dispatchEvent(new Event('input', { bubbles: true }));
    history.replaceState(history.state, '', `${location.pathname}${location.hash}`);
  }

  return {
    forkConversation, deleteMessage, archiveConversation, moveConversationProject, memberItems,
    openRegenerateMenu, regenerateWith, jumpToMessage, handleLongPaste, pasteAsMarkdown, onConvEvent, markCurrentRead, syncMeter,
  };
}
