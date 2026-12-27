import { el } from './dom.js';

// A cancelled response must not clear the spinner or replace a newer conversation.
export class LatestRequest {
  current = null;
  cancel() {
    this.current?.abort();
    this.current = null;
  }
  begin() {
    this.cancel();
    const controller = new AbortController();
    this.current = controller;
    return { signal: controller.signal, current: () => this.current === controller && !controller.signal.aborted };
  }
}

// A text delta changes a part, not the tree. New windows and rollbacks replace the array;
// new turns append to it. Full-text and file refreshes can replace an object in the same
// slot with the same id, so keep positions rather than the old message bodies.
const indexes = new WeakMap();
const empty = [];
export function messageIndex(messages = empty) {
  const cached = indexes.get(messages);
  if (cached?.length === messages.length) return cached;
  const positions = new Map();
  for (let i = 0; i < messages.length; i++) positions.set(messages[i].id, i);
  const index = { length: messages.length, get: (id) => messages[positions.get(id)] };
  indexes.set(messages, index);
  return index;
}

export function mergeWindow(previous, next) {
  const old = messageIndex(previous.messages);
  return { ...next, messages: next.messages.map((m) => m.deferred ? old.get(m.id) ?? m : m) };
}

/** Stands in for a chat that could not be read: still that chat, with nothing to show but why. */
export function failedConversation({ id, title = '', projectId = null, around = null, message, lost = false }) {
  return { id, title: title || '', projectId, messages: [], leafId: null, settings: null, failed: { message, lost, around } };
}

/** What such a chat shows in place of its messages. */
export function loadFailure({ message, lost }, retry) {
  const wrap = el('div', 'empty load-failed');
  wrap.setAttribute('role', 'alert');
  const again = el('button', 'btn btn-ghost', '重试');
  again.type = 'button';
  again.addEventListener('click', retry);
  wrap.append(el('p', 'empty-title', '对话没打开'), el('p', 'empty-hint', lost ? `${message}。连上后会自动打开。` : message), again);
  return wrap;
}
