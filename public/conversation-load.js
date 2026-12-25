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

export function mergeWindow(previous, next) {
  const old = new Map(previous.messages.map((m) => [m.id, m]));
  return { ...next, messages: next.messages.map((m) => m.deferred && old.has(m.id) ? old.get(m.id) : m) };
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
