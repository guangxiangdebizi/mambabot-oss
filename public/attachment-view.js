// Files in messages: what the owner attached, what a reply showed, and what is left of one whose file
// was cleaned away (设置 › 额度与用量 › 上传的文件). The server marks those (`cleaned`), so nothing here
// asks for a file that is gone.
import { el } from './dom.js';
import { icon } from './icons.js';
import { shortTime } from './time.js';

export function formatSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * In place of a card or a picture whose file is gone: its name, when it was put there, and where the
 * original lay. That may still be there: `.path-link` opens it like any path in a reply.
 */
export function cleanedFile({ name, size, cleaned }) {
  const box = el('span', 'file-gone');
  const text = el('span', 'file-gone-text');
  const facts = ['文件已清理', cleaned.addedAt ? `${shortTime(cleaned.addedAt)}存入` : '', size ? formatSize(size) : ''];
  text.append(el('span', 'file-gone-name', name || '文件'), el('span', 'file-gone-note', facts.filter(Boolean).join(' · ')));
  if (cleaned.from?.path) {
    const line = el('span', 'file-gone-note', cleaned.from.machine ? `原文件在「${cleaned.from.machine}」：` : '原文件：');
    const path = el('span', 'path-link', cleaned.from.path);
    path.dataset.path = cleaned.from.path;
    path.tabIndex = 0;
    path.setAttribute('role', 'link');
    path.title = '打开原文件（如果还在）';
    line.append(path);
    text.append(line);
  }
  box.append(icon('file', 18), text);
  return box;
}

export function attachmentView(a) {
  if (a.cleaned) return cleanedFile(a);
  if (a.image) {
    const link = el('a');
    link.href = `/api/uploads/${a.id}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.dataset.view = a.name;
    const img = el('img');
    img.src = `/api/uploads/${a.id}`;
    img.alt = a.name;
    img.loading = 'lazy';
    link.append(img);
    return link;
  }
  const chip = el('a', 'file-chip');
  chip.href = `/api/uploads/${a.id}`;
  // Opens in the reader (PDF, Word, Excel, PPT, media…); the reader has the download button.
  chip.dataset.upload = a.id;
  chip.dataset.name = a.name;
  chip.title = `在网页中打开 ${a.name}`;
  chip.append(icon('file', 18), el('span', 'file-chip-name', a.name), el('span', 'file-chip-size', formatSize(a.size)));
  return chip;
}

/** A file Claude showed with assistant-media show_file. */
export function shownFile(part) {
  const a = part.attachment;
  const fig = el('figure', `shown-file${a?.image && !a.cleaned ? ' image' : ''}`);
  fig.append(attachmentView(a));
  if (part.caption) fig.append(el('figcaption', '', part.caption));
  return fig;
}

const names = (m, ids) => [
  ...(m.attachments || []), ...Object.values(m.media || {}), ...(m.parts || []).flatMap((p) => [p.attachment, ...(p.attachments || [])]),
].some((a) => a && ids.has(a.id));

/**
 * Files were cleaned, or came back, while a chat is open: its messages that show them are read again.
 * @param state  the page's: `conv` is the open chat
 */
export function createFileWatch({ state, api, render }) {
  return async ({ ids }) => {
    const { conv } = state;
    const hit = ids && conv?.messages.filter((m) => !m.deferred && names(m, new Set(ids)));
    if (!hit?.length) return;
    const fresh = await Promise.all(hit.map((m) => api(`/api/conversations/${conv.id}/messages/${m.id}`).then((r) => r.message, () => null)));
    if (state.conv !== conv) return;
    for (const m of fresh.filter(Boolean)) conv.messages[conv.messages.findIndex((x) => x.id === m.id)] = m;
    render();
  };
}
