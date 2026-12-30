// The owner's side of a chat: attachments, the bubble (with what was sent, when translated),
// its actions, and the box that edits it into a new branch.
import { userBubble } from './chat-link.js';
import { el, iconButton } from './dom.js';
import { fitText } from './geometry.js';
import { timeStamp } from './steer.js';
import { sentNote } from './translate-view.js';
import { getLifecycle } from './ui-prefs.js';

/** @returns `(node, msg)` that fills the node of a user message; `.reset()` starts a fresh edit box. */
export function createUserMessage({
  state, coarse, attachmentView, textOf, sentText, isLive, canBranchFrom, branchNav, submitEdit, render, toast,
}) {
  let editing = { id: null, box: null };

  const fallback = new Map();
  const pending = new Set();

  function editBox(msg) {
    const key = 'aw.branchDraft.' + state.conv.id + '.' + msg.id;
    const original = textOf(msg);
    function forget() {
      fallback.delete(key);
      try { sessionStorage.removeItem(key); } catch { /* storage unavailable */ }
    }
    function cancelEdit() {
      if (pending.has(key)) return;
      forget();
      state.editing = null;
      render();
    }
    const box = el('div', 'edit-box');
    const ta = el('textarea');
    let draft = fallback.get(key);
    try { draft ??= sessionStorage.getItem(key); } catch { /* use memory */ }
    ta.value = draft ?? original;
    if (draft != null) toast('已恢复这条消息的改写草稿');
    ta.setAttribute('aria-label', '编辑消息');
    ta.dataset.focusKey = `${msg.id}-editing`;
    const resize = fitText(ta);
    ta.addEventListener('input', () => {
      resize();
      if (ta.value === original) return forget();
      try {
        sessionStorage.setItem(key, ta.value);
        fallback.delete(key);
      } catch {
        if (!fallback.has(key)) toast('当前只能临时保留改写，刷新前请复制');
        fallback.set(key, ta.value);
        try { sessionStorage.removeItem(key); } catch { /* unavailable */ }
      }
    });
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') cancelEdit();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229 && !coarse.matches) {
        e.preventDefault();
        send();
      }
    });
    const actions = el('div', 'edit-actions');
    if (getLifecycle()?.effective?.showEditBranchNote) {
      actions.append(el('span', 'edit-note', getLifecycle()?.effectiveStage === 'onboarding' ? '发送后会生成新的分支，原消息仍可切换查看' : '将创建新分支'));
    }
    const cancel = el('button', 'btn btn-ghost btn-sm', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', cancelEdit);
    const ok = el('button', 'btn btn-primary btn-sm', '发送');
    ok.type = 'button';
    function sync() {
      const busy = pending.has(key);
      ta.readOnly = cancel.disabled = ok.disabled = busy;
      ok.textContent = busy ? '发送中…' : '发送';
    }
    async function send() {
      if (pending.has(key)) return;
      pending.add(key);
      sync();
      try { await submitEdit(msg, ta.value, forget); }
      finally {
        pending.delete(key);
        if (editing.id === msg.id) editing.box?.syncEdit?.();
      }
    }
    box.syncEdit = sync;
    sync();
    ok.addEventListener('click', send);
    actions.append(cancel, ok);
    box.append(ta, actions);
    requestAnimationFrame(() => { resize(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); });
    return box;
  }

  function fillUser(node, msg) {
    if (msg.attachments?.length) {
      const box = el('div', 'user-attach');
      for (const a of msg.attachments) box.append(attachmentView(a));
      node.append(box);
    }
    if (state.editing === msg.id) {
      // One box per edit: the chat is redrawn under it (older messages, a reload), the text stays.
      if (editing.id !== msg.id || !editing.box) editing = { id: msg.id, box: editBox(msg) };
      node.append(editing.box);
      return;
    }
    const text = textOf(msg);
    if (text) node.append(userBubble(text));
    if (msg.translation) node.append(sentNote(msg, sentText(msg)));
    if (msg.status === 'sending') {
      node.classList.add('sending');
      node.append(el('div', 'msg-sending', '发送中…'));
      return;
    }
    const actions = el('div', 'msg-actions');
    const copy = iconButton('copy', '复制');
    copy.dataset.action = 'copy-msg';
    copy.dataset.id = msg.id;
    actions.append(copy);
    if (!isLive() && canBranchFrom(msg.parentId)) {
      const edit = iconButton('edit', '编辑消息');
      edit.dataset.action = 'edit';
      edit.dataset.id = msg.id;
      edit.dataset.focusKey = `${msg.id}-edit`;
      actions.append(edit);
    }
    if (!isLive()) {
      const del = iconButton('trash', '删除消息及后续分支');
      del.dataset.action = 'del-msg';
      del.dataset.id = msg.id;
      actions.append(del);
    }
    const nav = branchNav(msg);
    if (nav) actions.append(nav);
    const time = timeStamp(msg.createdAt);
    if (time) actions.append(time);
    node.append(actions);
  }
  fillUser.reset = () => { editing = { id: null, box: null }; };
  return fillUser;
}
