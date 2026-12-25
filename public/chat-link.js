// Links to other chats in what the owner wrote. The composer's @ list puts them in as
// `[title](address/#id)` (mention-chats.js), which is long to read back on a phone, so the bubble
// shows the chat's title instead. Only the display: the message itself is never touched, and
// nothing else in it is taken for Markdown.
import { el } from './dom.js';
import { installCopy } from './copy-source.js';

const UUID = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
// Either a whole Markdown link (an image too, to leave it alone) or an address on its own.
const LINKS = new RegExp([
  String.raw`!?\[((?:[^[\]\n]|\[[^\]\n]*\])+)\]\((https?:\/\/[^\s()<>"']+)\)`,
  String.raw`https?:\/\/[^\s()<>"'#，。；、！？「」『』（）【】]+#${UUID}(?![\w/&=%#-]|\?\w)`,
].join('|'), 'gi');
const HASH = new RegExp(`^#(${UUID})$`, 'i');

/** The chat an address opens on this page; null for any other host, path or fragment. */
function chatIdOf(address, origin) {
  let u;
  try { u = new URL(address); } catch { return null; }
  if (u.origin !== origin || u.pathname !== '/' || u.search || u.username) return null;
  return HASH.exec(u.hash)?.[1].toLowerCase() || null;
}

/** `text` as strings and `{ id, label, source }`, in order; every `source` and string joined is `text`. */
export function chatLinkParts(text, origin) {
  const parts = [];
  let from = 0;
  for (const m of text.matchAll(LINKS)) {
    // `[text](address "title")` is no form of ours: its address is not one on its own either.
    const other = m[0].startsWith('!') || (!m[2] && text.startsWith('](', m.index - 2));
    const id = other ? null : chatIdOf(m[2] || m[0], origin);
    if (!id) continue;
    if (m.index > from) parts.push(text.slice(from, m.index));
    parts.push({ id, label: m[1] || null, source: m[0] });
    from = m.index + m[0].length;
  }
  if (from < text.length) parts.push(text.slice(from));
  return parts;
}

/* ---------- titles ---------- */

const PER_REQUEST = 100; // ids are in the address, and Node takes 16 KB of headers
let api = null;
const titles = new Map(); // id -> title, null when there is no such chat
const waiting = new Map(); // id -> what to do once its title is known
let unsent = []; // ids of this redraw, asked for together

export function initChatLinks(h) { api = h.api; }

/** A chat is new or was renamed, here or in another tab. */
export function noteChatTitle(id, title) {
  titles.set(id, title || '新对话');
  for (const a of document.querySelectorAll('a.chat-link')) if (a.dataset.chat === id) a.textContent = titles.get(id);
}
export const forgetChatTitle = (id) => titles.delete(id);

async function fetchTitles(ids) {
  let found = null;
  try { found = (await api(`/api/conversations?ids=${ids.join(',')}`)).conversations; } catch { /* asked again with the next redraw */ }
  for (const id of ids) {
    const then = waiting.get(id);
    waiting.delete(id);
    if (!found) continue;
    const chat = found.find((c) => c.id === id);
    titles.set(id, chat ? chat.title || '新对话' : null);
    for (const fn of then) fn(titles.get(id));
  }
}

function whenTitled(id, fn) {
  if (waiting.has(id)) { waiting.get(id).push(fn); return; }
  waiting.set(id, [fn]);
  if (!unsent.length) {
    queueMicrotask(() => {
      const ids = unsent;
      unsent = [];
      for (let i = 0; i < ids.length; i += PER_REQUEST) fetchTitles(ids.slice(i, i + PER_REQUEST));
    });
  }
  unsent.push(id);
}

/* ---------- the bubble ---------- */

function linkNode({ id, label, source }) {
  const known = titles.get(id);
  if (known === null) return document.createTextNode(source); // deleted, or never a chat
  const a = el('a', 'chat-link', known || label);
  a.href = `#${id}`; // opened by the page itself: `hashchange` in app.js
  a.dataset.chat = id;
  a.dataset.source = source;
  if (known) return a;
  // An address alone says no title: it stays as it is until there is one.
  const shown = label ? a : document.createTextNode(source);
  whenTitled(id, (title) => {
    if (title === null) { if (label) a.replaceWith(source); return; }
    a.textContent = title;
    if (!label) shown.replaceWith(a);
  });
  return shown;
}

/** The bubble of something the owner wrote. Titles are only ever text. */
export function userBubble(text) {
  const box = el('div', 'bubble');
  const parts = chatLinkParts(text, location.origin);
  box.append(...parts.map((p) => (typeof p === 'string' ? p : linkNode(p))));
  if (parts.some((p) => typeof p !== 'string')) installCopy();
  return box;
}
