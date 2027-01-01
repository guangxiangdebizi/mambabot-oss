// Unsent text + uploaded attachment metadata per conversation, with cross-tab storage sync.
// Already-uploaded attachments (status === 'ready') survive mobile reloads because their upload
// IDs remain on the server; in-flight uploads stay in memory only.

import { Dictation } from './dictation.js';
import { localRecords } from './local-records.js';

const MAX_SAVED = 100;
const savedMode = (mode) => mode === 'ask' || mode === 'queue' ? { askMode: mode } : {};

export function serializeReady(attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return [];
  return attachments
    .filter((a) => a && a.status === 'ready' && a.id)
    .map((a) => ({ id: a.id, name: a.name || '附件', type: a.type || 'application/octet-stream', size: a.size || 0, image: Boolean(a.image) }));
}

function hydrateAttachments(list) {
  if (!Array.isArray(list) || !list.length) return [];
  return list.filter((a) => a && a.id).map((a, i) => ({
    key: `restored-${a.id}-${i}`,
    id: a.id,
    name: a.name || '附件',
    type: a.type || 'application/octet-stream',
    size: a.size || 0,
    image: Boolean(a.image),
    status: 'ready',
    url: a.image ? `/api/uploads/${encodeURIComponent(a.id)}` : null,
  }));
}

/** Text that comes back goes in front of what was typed since; neither is dropped. */
export const joinTexts = (...texts) => texts.filter((t) => t?.trim()).join('\n\n');

export class Drafts {
  constructor(storageKey, { onExternalChange = null } = {}) {
    this.records = localRecords(storageKey);
    this.onExternalChange = onExternalChange;
    this.extras = new Map(); // key -> { attachments, askMode, ... }
    this.saved = this.records.all();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        const changed = new Set();
        const sync = (key, value) => {
          if (JSON.stringify(this.saved[key] ?? null) === JSON.stringify(value ?? null)) return;
          if (value) this.saved[key] = value; else delete this.saved[key];
          this.adopt(key);
          changed.add(key);
        };
        if (e.key?.startsWith(this.records.prefix)) {
          const key = e.key.slice(this.records.prefix.length);
          sync(key, this.records.get(key));
        } else if (e.key === storageKey || e.key === null) {
          const next = this.records.all();
          for (const key of new Set([...Object.keys(this.saved), ...Object.keys(next)])) sync(key, next[key]);
        }
        if (changed.size) this.onExternalChange?.(changed);
      });
    }
  }

  /** Another tab changed this draft: its text and files count, plus what is still uploading here. */
  adopt(key) {
    const extra = this.extras.get(key);
    if (!extra) return;
    const busy = (extra.attachments || []).filter((a) => a.status !== 'ready');
    const rec = this.saved[key];
    this.extras.set(key, { ...extra, askMode: 'add', ...savedMode(rec?.askMode),
      attachments: [...hydrateAttachments(rec?.attachments), ...busy] });
  }

  /** What is saved under `key`, by whichever tab was last, without what only this page knows. */
  stored(key) {
    const rec = this.saved[key];
    return { text: rec?.text || '', files: hydrateAttachments(rec?.attachments) };
  }

  /** The draft under `key`: `{ text, attachments?, askMode? }`, or null when empty. */
  get(key) {
    const rec = this.saved[key];
    const text = rec?.text || '';
    const extra = this.extras.get(key);
    if (extra) return text || extra ? { text, ...extra } : null;
    const savedAtts = hydrateAttachments(rec?.attachments);
    if (!text && !savedAtts.length) return null;
    return { text, ...savedMode(rec?.askMode), ...(savedAtts.length ? { attachments: savedAtts } : {}) };
  }

  /** Stores (or, when everything is empty, drops) the draft under `key`. */
  set(key, text, extra = null) {
    if (!key) return;
    if (extra) this.extras.set(key, extra); else this.extras.delete(key);
    const readyAtts = serializeReady(extra?.attachments);
    const prev = this.saved[key];
    const has = Boolean(String(text || '').trim() || readyAtts.length);
    const next = has ? { text: String(text || ''), ...savedMode(extra?.askMode),
      ...(readyAtts.length ? { attachments: readyAtts } : {}), at: Date.now() } : null;
    const same = Boolean(prev) === Boolean(next)
      && prev?.askMode === next?.askMode
      && (prev?.text || '') === (next?.text || '')
      && JSON.stringify(prev?.attachments || []) === JSON.stringify(next?.attachments || []);
    if (same) return;
    if (next) this.saved[key] = next; else delete this.saved[key];
    this.records.set(key, next);
    if (next && !prev) this.trim();
  }

  /** Text and files that come back to a draft: in front of what was written there since. */
  giveBack(key, text, files = [], fallbackMode = 'add') {
    const d = this.get(key);
    const have = new Set(files.map((a) => a.id).filter(Boolean));
    const attachments = [...files, ...(d?.attachments || []).filter((a) => !have.has(a.id))];
    const askMode = d?.askMode || fallbackMode;
    this.set(key, joinTexts(text, d?.text), attachments.length || askMode !== 'add' ? { attachments, askMode } : null);
  }

  /** The first send has an answer. Keep live upload objects, not just their disk metadata. */
  move(from, to) {
    if (!from || from === to) return;
    const draft = this.get(from);
    if (!draft) return;
    const { text, attachments = [], askMode = 'add' } = draft;
    if (this.get(to)) this.giveBack(to, text, attachments);
    else this.set(to, text, attachments.length || askMode !== 'add' ? { attachments, askMode } : null);
    this.delete(from);
  }

  /** Words said for a draft that is not shown: after what it holds. */
  append(key, text) {
    const { text: had = '', ...extra } = this.get(key) || {};
    const place = new Dictation(had, had.length);
    place.hear([Object.assign([{ transcript: text }], { isFinal: true })], true, had);
    this.set(key, place.value, Object.keys(extra).length ? extra : null);
  }

  delete(key) {
    this.extras.delete(key);
    delete this.saved[key];
    this.records.set(key, null);
  }

  /**
   * A file whose upload ended while its chat was not shown: the drafts still holding it are saved
   * with it now. Until then only this page knew of the file, and a reload or a change to the same
   * draft in another tab dropped it. One that was removed is in no draft and stays away.
   */
  uploadReady(item) {
    for (const [key, extra] of [...this.extras]) {
      if (extra.attachments?.includes(item)) this.set(key, this.saved[key]?.text || '', extra);
    }
  }

  /** Every extra currently kept, e.g. to tell whether an upload still belongs to some draft. */
  allExtras() { return [...this.extras.values()]; }

  trim() {
    const keys = Object.keys(this.saved).filter((k) => !k.startsWith('pending:'));
    if (keys.length > MAX_SAVED) {
      keys.sort((a, b) => this.saved[b].at - this.saved[a].at);
      for (const k of keys.slice(MAX_SAVED)) this.delete(k);
    }
  }
}

/** A phone may discard a hidden tab without ever running pagehide. */
export function draftAutosave(input, save) {
  let timer;
  const flush = () => {
    if (timer == null) return;
    clearTimeout(timer);
    timer = null;
    save();
  };
  input.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(flush, 400);
  });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flush(); });
  window.addEventListener('pagehide', flush);
  return flush;
}
