// Files the owner cleaned away (upload-cleanup.js) as messages see them. A message keeps naming its
// files. Whether one is still there is known in one place, the index of the uploads, and is added
// wherever a message goes out: to the page, to a shared link, to an AI that reads the chat. So one
// entry covers every chat, fork and link that shows the file, and bringing it back does as well.
import { pathTo } from './store.js';

const MAX_NAMED = 20; // files an AI is told of by name: each line takes room in its context

/** @param cleaned  (id) → entry of a cleaned upload, or null (UploadStore.cleaned) */
function markOf(cleaned, id) {
  const u = id ? cleaned(id) : null;
  return u && { at: u.cleaned, addedAt: u.createdAt, ...(u.from ? { from: u.from } : {}) };
}

// The page also shows drafts. The AI only saw delivered follow-ups, always as user uploads.
function filesOf(m, { drafts = false } = {}) {
  const files = [];
  const add = (a, role) => { if (a?.id) files.push({ file: a, role }); };
  for (const a of m.attachments || []) add(a, m.role);
  for (const a of Object.values(m.media || {})) add(a, m.role);
  for (const p of m.parts || []) {
    if (p.type === 'file') add(p.attachment, m.role);
    else if (p.type === 'followup' && (drafts || !p.undelivered)) {
      for (const a of p.attachments || []) add(a, 'user');
    }
  }
  if (drafts) for (const q of m.queued || []) for (const a of q.attachments || []) add(a, 'user');
  return files;
}

/** The message with `cleaned` on each file that is gone; itself when none is. */
export function withMarks(m, cleaned) {
  if (!filesOf(m, { drafts: true }).some(({ file }) => cleaned(file.id))) return m;
  const one = (a) => { const mark = markOf(cleaned, a?.id); return mark ? { ...a, cleaned: mark } : a; };
  const entry = (e) => (e.attachments ? { ...e, attachments: e.attachments.map(one) } : e);
  return {
    ...m,
    ...(m.attachments ? { attachments: m.attachments.map(one) } : {}),
    ...(m.media ? { media: Object.fromEntries(Object.entries(m.media).map(([ref, a]) => [ref, one(a)])) } : {}),
    ...(m.queued ? { queued: m.queued.map(entry) } : {}),
    parts: (m.parts || []).map((p) => (p.type === 'file' ? { ...p, attachment: one(p.attachment) } : p.type === 'followup' ? entry(p) : p)),
  };
}

/** The same for what a shared link shows. Whoever opens it learns that a file is gone, not where it lay. */
export function sharedWithMarks(messages, cleaned) {
  const mark = (id) => { const u = cleaned(id); return u ? { at: u.cleaned, addedAt: u.createdAt, name: u.name } : null; };
  return messages.map((m) => {
    const files = (m.files || []).map((f) => (mark(f.id) ? { ...f, cleaned: mark(f.id) } : f));
    const gone = Object.entries(m.media || {}).filter(([, id]) => mark(id));
    return {
      ...m, ...(m.files ? { files } : {}),
      ...(gone.length ? { mediaCleaned: Object.fromEntries(gone.map(([ref, id]) => [ref, mark(id)])) } : {}),
    };
  });
}

/**
 * What the AI has to know before it answers in the branch ending at `userMessage`: files it may look
 * for and not find, '' when there are none. Its session remembers where they lay, so it is told once,
 * with the first message after they went; those of this very message each time.
 * @param told  time of the last reply this same session gave, or null for a new one
 */
export function cleanedNote(conv, userMessage, { cleaned, told = null }) {
  const lines = new Map();
  const add = (m, since) => {
    for (const { file: a, role } of filesOf(m)) {
      const u = cleaned(a.id);
      if (!u || (since && u.cleaned <= since) || lines.has(a.id)) continue;
      const from = u.from ? `，原文件在${u.from.machine ? `「${u.from.machine}」的 ` : ' '}${u.from.path}` : '';
      lines.set(a.id, `- ${a.name || u.name}（${role === 'user' ? '所有者上传' : '回复中展示'}于 ${String(u.createdAt).slice(0, 10)}${from}）`);
    }
  };
  add(userMessage, null);
  for (const m of pathTo(conv, userMessage.parentId)) add(m, told);
  if (!lines.size) return '';
  const all = [...lines.values()];
  return [
    '[MambaBot 自动附上：所有者清理了这个对话里的下列文件，服务器上存的那份已经没有了，按原来的路径读不到。需要时用原文件，或请所有者重新上传，不要当作还在]',
    ...all.slice(0, MAX_NAMED), ...(all.length > MAX_NAMED ? [`- 另有 ${all.length - MAX_NAMED} 个`] : []),
  ].join('\n');
}
