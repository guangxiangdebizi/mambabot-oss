// The strip above a chat: one message at a time, there until it is over or the owner closes it.
// Closing it only makes room. What it was about stays as it is, in the notification centre too.
import { el, iconButton } from './dom.js';

export function createBanner(node) {
  const text = el('span', 'banner-text');
  const hide = () => { node.hidden = true; };
  const close = iconButton('x', '关闭提示', 'icon-btn banner-close');
  close.addEventListener('click', hide);
  node.replaceChildren(text, close);
  return {
    show(message, tone = 'warn') {
      text.textContent = message;
      node.dataset.tone = tone;
      node.hidden = false;
    },
    hide,
    says: (message) => text.textContent === message,
  };
}
