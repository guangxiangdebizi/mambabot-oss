// What somebody without an account may read of a conversation: its words, without credentials,
// identity numbers, invitations, share links and URL parameters. Used by the read-only visits and
// by the copies shared with a project.
import { Literals, examine, hiddenSpans } from './secret-batch.js';
import { findSecrets } from './secret-values.js';
import { pathTo } from './store.js';
import { ownParts } from './translate-meta.js';

const SIGN = { line: '[敏感行已隐藏]', value: '[已隐藏]' };

/** What the author wrote, without the notes the platform sends along. Positions in `cuts` refer to this. */
export const authored = (input) => String(input || '').replace(/<mambabot-rules>[\s\S]*?(?:<\/mambabot-rules>|$)/gi, '').trim();

function withoutLinks(text) {
  return text
    .replace(/(?:https?:\/\/[^\s/]{1,253})?\/(?:team#|s\/|api\/share\/|api\/task-hooks\/)\S+/gi, '[邀请或分享链接已隐藏]')
    .replace(/\bMB1\.[\w-]+\.(?:admin\.|visit\.)?[\w-]+/g, '[邀请码已隐藏]')
    .replace(/\b[A-Za-z0-9_+/-]{32,}={0,2}/g, '[长标识已隐藏]')
    .replace(/https?:\/\/\S+/gi, (address) => {
      const host = address.indexOf('//') + 2;
      const query = address.slice(host + 1).search(/[?#]\S/);
      return query < 0 ? address : `${address.slice(0, host + 1 + query)}[参数已隐藏]`;
    });
}

/**
 * `text` (as authored) the way a visitor reads it. `cuts`: places of values that were recognised
 * elsewhere, `found`: what findSecrets says about it, both from secret-batch.js.
 */
export function readable(text, cuts = [], found = findSecrets(text)) {
  let out = '';
  let from = 0;
  for (const [start, end, hide] of hiddenSpans(text, found, cuts)) {
    out += text.slice(from, start) + SIGN[hide];
    from = end;
  }
  return withoutLinks(out + text.slice(from)).trim();
}

export const visitText = (input) => readable(authored(input));

/**
 * What one message says, before anything is hidden: `[{ role, text, segment }]`, a follow-up that
 * arrived during a reply where it arrived. With `media` also `files`, the attachments shown there.
 */
export function spokenIn(m, { textOf = authored, media = false } = {}) {
  const out = [];
  let segment = 0;
  let parts = [];
  let attachments = m.role === 'user' ? [...(m.attachments || [])] : [];
  const push = (role, raw, items) => {
    const files = new Map();
    if (media) {
      const add = (f) => { if (f?.id) files.set(f.id, { id: f.id, name: authored(f.name) }); };
      for (const f of items || []) add(f);
      if (role === 'assistant') for (const [ref, f] of Object.entries(m.media || {})) if (ref && raw.includes(ref)) add(f);
    }
    const text = textOf(raw);
    if (text || files.size) out.push({ role, text, segment, ...(files.size ? { files: [...files.values()] } : {}) });
    segment += 1;
  };
  const flush = () => { push(m.role, parts.join('\n\n'), attachments); parts = []; attachments = []; };
  for (const p of ownParts(m)) {
    if (p.type === 'text' && typeof p.text === 'string') parts.push(p.text);
    if (p.type === 'file') attachments.push(p.attachment);
    if (p.type === 'followup' && !p.undelivered) {
      flush();
      push('user', p.text || '', p.attachments);
    }
  }
  flush();
  return out;
}

/** The messages of the branch on show that are finished. */
export const finishedOf = (conv) => pathTo(conv, conv.leafId)
  .filter((m) => ['user', 'assistant'].includes(m.role) && !['running', 'stopping', 'queued'].includes(m.status));

/**
 * Titles and messages of several conversations, `[{ title, messages: [{ role, text }] }]`: a value
 * recognised in one of them is hidden in all. `copies` are texts filtered before, in the same form,
 * that only have to lose what the conversations give away now.
 */
export function readTogether(convs, copies = []) {
  const all = [...convs.map((c) => ({ title: c.title, messages: finishedOf(c).flatMap((m) => spokenIn(m)) })), ...copies]
    .map((c) => ({ messages: c.messages, texts: [c.title, ...c.messages.map((m) => m.text)].map(authored) }));
  const { documents } = examine(all.map((c) => c.texts));
  return all.map(({ messages, texts }, i) => {
    const [title, ...rest] = texts.map((text, t) => readable(text, documents[i].cuts[t], documents[i].secrets[t]));
    return { title: title || '未命名对话', messages: messages.map(({ role }, n) => ({ role, text: rest[n] })).filter((m) => m.text) };
  });
}

/** Every value a conversation gives away, for reading it in parts (visitMessages `known`). */
export function* valuesOf(conv, known = new Literals()) {
  for (const m of finishedOf(conv)) {
    for (const { text, files = [] } of spokenIn(m, { media: true })) for (const s of [text, ...files.map((f) => f.name)]) known.read(s);
    yield;
  }
  return known.seal();
}

/** One conversation as `[{ role, text }]`; `references` adds where each entry stands, `media` its attachments. */
export function visitMessages(conv, { references = false, media = false, known = null } = {}) {
  const spoken = finishedOf(conv).flatMap((m) => spokenIn(m, { media }).map((entry) => ({ id: m.id, ...entry })));
  const all = spoken.flatMap((s) => [s.text, ...(s.files || []).map((f) => f.name)]);
  const [{ cuts, secrets }] = examine([all], known).documents;
  let n = -1;
  const next = () => { n += 1; return readable(all[n], cuts[n], secrets[n]); };
  return spoken.map(({ id, role, segment, files }) => ({
    role, text: next(), ...(references ? { ref: `${id}:${segment}` } : {}),
    ...(files ? { files: files.map((f) => ({ id: f.id, name: next() || '附件' })) } : {}),
  })).filter((m) => m.text || m.files);
}
