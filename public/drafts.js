// Unsent text + uploaded attachment metadata per conversation, with cross-tab storage sync.
// Already-uploaded attachments (status === 'ready') survive mobile reloads because their upload
// IDs remain on the server; in-flight uploads stay in memory only.

import { Dictation } from './dictation.js';

const MAX_SAVED = 100;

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
    this.storageKey = storageKey;
    this.onExternalChange = onExternalChange;
    this.extras = new Map(); // key -> { attachments, askMode, ... }
    this.saved = this.readStorage();
    if (typeof window !== 'undefined') {
      window.addEventListener('storage', (e) => {
        if (e.key !== this.storageKey) return;
        const before = this.saved;
        this.saved = this.readStorage();
        const changed = new Set([...Object.keys(before), ...Object.keys(this.saved)]
          .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(this.saved[k])));
        for (const key of changed) this.adopt(key);
        this.onExternalChange?.(changed);
      });
    }
  }

  /** Another tab changed this draft: its text and files count, plus what is still uploading here. */
  adopt(key) {
    const extra = this.extras.get(key);
    if (!extra) return;
    const busy = (extra.attachments || []).filter((a) => a.status !== 'ready');
    this.extras.set(key, { ...extra, attachments: [...hydrateAttachments(this.saved[key]?.attachments), ...busy] });
  }

  readStorage() {
    try { return JSON.parse(localStorage.getItem(this.storageKey) || '{}') || {}; }
    catch { return {}; }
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
    return text || savedAtts.length ? { text, ...(savedAtts.length ? { attachments: savedAtts } : {}) } : null;
  }

  /** Stores (or, when everything is empty, drops) the draft under `key`. */
  set(key, text, extra = null) {
    if (!key) return;
    if (extra) this.extras.set(key, extra); else this.extras.delete(key);
    const readyAtts = serializeReady(extra?.attachments);
    const prev = this.saved[key];
    const has = Boolean(String(text || '').trim() || readyAtts.length);
    const next = has ? { text: String(text || ''), ...(readyAtts.length ? { attachments: readyAtts } : {}), at: Date.now() } : null;
    const same = Boolean(prev) === Boolean(next)
      && (prev?.text || '') === (next?.text || '')
      && JSON.stringify(prev?.attachments || []) === JSON.stringify(next?.attachments || []);
    if (next) this.saved[key] = next;
    else delete this.saved[key];
    if (!same) this.persist();
  }

  /** Text and files that come back to a draft: in front of what was written there since. */
  giveBack(key, text, files = []) {
    const d = this.get(key);
    const have = new Set(files.map((a) => a.id).filter(Boolean));
    const attachments = [...files, ...(d?.attachments || []).filter((a) => !have.has(a.id))];
    const askMode = d?.askMode || 'add';
    this.set(key, joinTexts(text, d?.text), attachments.length || askMode !== 'add' ? { attachments, askMode } : null);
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
    if (this.saved[key]) { delete this.saved[key]; this.persist(); }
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

  persist() {
    const keys = Object.keys(this.saved);
    if (keys.length > MAX_SAVED) {
      keys.sort((a, b) => this.saved[b].at - this.saved[a].at);
      for (const k of keys.slice(MAX_SAVED)) delete this.saved[k];
    }
    try { localStorage.setItem(this.storageKey, JSON.stringify(this.saved)); } catch { /* storage unavailable */ }
  }
}
