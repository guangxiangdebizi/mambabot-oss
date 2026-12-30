import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile, readdir, unlink } from 'node:fs/promises';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { conversationReader } from './conversation-reader.js';
import { isLight, lighten } from './conversation-light.js';
import { ensurePrivateDir, readState, sweepTemp, writeJsonAtomic } from './fsutil.js';

export const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LIVE_STATUSES = new Set(['running', 'stopping']);
const SAVE_DELAY_MS = 1000;
const RETRY_MS = 10 * 1000;
// Reading is mostly parsing, which happens one at a time anyway; more at once only takes memory.
const LOAD_CONCURRENCY = 4;
// Whole conversations kept ready, by their size on disk (about twice that in memory). One percent
// of the machine holds the few dozen in use at a time and leaves the rest to the AI's own work.
const CACHE_SHARE = 0.01;

/**
 * One JSON file per conversation. In memory every conversation has its light form
 * (conversation-light.js); those in use are whole, up to `cacheBytes`, the least recently used
 * let go first. A conversation is one object for as long as anyone holds it: one that was let go
 * while a request still works on it is the one `get` gives back, never a second copy.
 */
export class ConversationStore {
  constructor(dir, { cacheBytes = Math.round(totalmem() * CACHE_SHARE), log = console, reader = process.env.AW_CONVERSATION_READER } = {}) {
    this.dir = dir;
    this.log = log;
    this.cacheBytes = cacheBytes;
    this.reader = conversationReader(dir, reader, log);
    this.items = new Map(); // id -> conversation, whole or light
    this.whole = new Map(); // id -> size on disk, of the whole ones that are saved, least recently used first
    this.wholeBytes = 0;
    this.released = new Map(); // id -> { ref, bytes } of a whole one that was let go, for as long as someone holds it
    this.broken = []; // files that could not be read, left as they are
    this.timers = new Map();
    this.writes = new Map();
    this.queued = new WeakMap(); // whole conversation -> write that has not captured its state yet
    this.unsaved = new Map(); // id -> conversation whose last write failed
    this.onSaving = null; // (err) when conversations cannot be saved, (null) once all are again
    this._sorted = null;
  }

  file(id) {
    return join(this.dir, `${id}.json`);
  }

  /**
   * Reads everything once. Replies left running are marked interrupted, except (with `keepLive`)
   * those whose process can be attached to again (run-recovery.js). A file that cannot be read
   * costs that conversation, not the start of the service.
   */
  async load({ keepLive = false } = {}) {
    await ensurePrivateDir(this.dir);
    await sweepTemp(this.dir);
    const names = (await readdir(this.dir)).filter((n) => n.endsWith('.json'));
    let cursor = 0;
    const worker = async () => {
      while (cursor < names.length) {
        const name = names[cursor++];
        try { await this.#loadFile(name, keepLive); } catch (err) {
          this.broken.push(name);
          this.log.error('对话文件读不出来，已跳过', name, err.message);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOAD_CONCURRENCY, names.length) }, worker));
    this._sorted = null;
  }

  async #loadFile(name, keepLive) {
    if (this.reader) {
      const id = name.slice(0, -5);
      const light = ID_RE.test(id) && await this.reader(id);
      if (light) {
        // No whole object was allocated in V8. Restore the usual read-only
        // marker and use the normal get() path when somebody opens it.
        this.items.set(id, lighten(light));
        return;
      }
    }
    const { value: conv, bytes } = await readState(join(this.dir, name)) || {};
    if (conv === undefined) { this.broken.push(name); return; } // set aside, and in no snapshot
    if (!conv || !ID_RE.test(conv.id || '')) return;
    let changed = migrate(conv);
    for (const msg of conv.messages) {
      if (!LIVE_STATUSES.has(msg.status)) continue;
      if (keepLive && conv.live?.messageId === msg.id) continue;
      delete conv.live;
      // A reply that knows better what being cut off means for it has said so (agent-runner.js).
      Object.assign(msg, msg.ifCut || { status: 'interrupted', error: '服务在回复过程中重启，这条回复已中断。' });
      delete msg.ifCut;
      for (const part of msg.parts) if (part.type === 'approval' && part.state === 'pending') part.state = 'expired';
      for (const entry of msg.queued || []) msg.parts.push({ type: 'followup', ...entry, undelivered: true });
      delete msg.queued;
      changed = true;
    }
    this.items.set(conv.id, conv);
    if (changed) await this.saveNow(conv);
    // Only those with a reply to go on with are needed whole from the start.
    if (conv.live) this.#saved(conv, bytes);
    else this.#release(conv, bytes);
  }

  /** Every conversation, the latest first. Those not in use are light: to change one, `get` it. */
  list() {
    if (!this._sorted) {
      this._sorted = [...this.items.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    }
    return this._sorted.slice();
  }

  /** Whether there is a conversation of this id, one whose file cannot be read included. */
  knows(id) { return this.items.has(id) || this.broken.includes(`${id}.json`); }

  /** One of `list()`: whole when in use, light otherwise; null when there is none. */
  glance(id) { return this.items.get(id) || null; }

  /** The whole conversation, or null. */
  get(id) {
    const held = this.items.get(id);
    if (!held) return null;
    if (isLight(held)) return this.#takeBack(id) || this.#read(id);
    const size = this.whole.get(id);
    if (size !== undefined) { this.whole.delete(id); this.whole.set(id, size); }
    return held;
  }

  /** The current whole object, null if deleted, undefined if only on disk. */
  resident(id) {
    const held = this.items.get(id);
    if (!held) return null;
    return isLight(held) ? this.released.get(id)?.ref.deref() : held;
  }

  /**
   * The whole conversation without making it one of those kept ready, for work that goes through
   * many. `wanted(bytes)` sees the file first and may turn it down before it is parsed (null).
   */
  async peek(id, wanted = null) {
    const ready = this.resident(id);
    if (ready !== undefined) return ready;
    const raw = await readFile(this.file(id)).catch((err) => { if (err.code === 'ENOENT') return null; throw err; });
    if (!raw || (wanted && !wanted(raw))) return null;
    const conv = JSON.parse(raw.toString('utf8'));
    migrate(conv);
    return conv;
  }

  async create(settings = {}) {
    const now = new Date().toISOString();
    const conv = {
      id: randomUUID(), version: 2, title: '', createdAt: now, updatedAt: now,
      settings: {
        ...(settings.provider ? { provider: settings.provider, account: settings.account || null } : {}),
        ...(settings.machine ? { machine: settings.machine } : {}),
        model: settings.model || null, effort: settings.effort || null,
        ...(settings.serviceTier ? { serviceTier: settings.serviceTier } : {}),
        ...(settings.contextLimit ? { contextLimit: settings.contextLimit } : {}),
      },
      leafId: null, tips: {}, messages: [],
    };
    this.items.set(conv.id, conv);
    this._sorted = null;
    await this.saveNow(conv);
    return conv;
  }

  touch(conv) {
    conv.updatedAt = new Date().toISOString();
    this._sorted = null;
  }

  /** Debounced save for streaming updates. */
  scheduleSave(conv) {
    if (this.timers.has(conv.id)) return;
    this.timers.set(conv.id, setTimeout(() => {
      this.timers.delete(conv.id);
      this.saveNow(conv).catch((err) => this.log.error('保存对话失败', conv.id, err.message));
    }, SAVE_DELAY_MS));
  }

  /** Serialised per conversation so writes never interleave. */
  saveNow(conv) {
    // Saving a light one would overwrite the file with what is left of it.
    if (isLight(conv)) throw new Error(`对话 ${conv.id} 只有概要，不能保存`);
    clearTimeout(this.timers.get(conv.id));
    this.timers.delete(conv.id);
    // A save snapshots the mutable conversation only when the previous write has
    // settled. Until then every request for this object would write the same state.
    // Once serialization starts, later changes must get their own durability barrier.
    const queued = this.queued.get(conv);
    if (queued) return queued;
    const prev = this.writes.get(conv.id) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      this.queued.delete(conv);
      if (this.items.get(conv.id) !== conv && this.#takeBack(conv.id) !== conv) return;
      // A running reply's checkpoint (run-recovery.js) counts once the file that holds it is there.
      const { live } = conv;
      let mark;
      const bytes = await writeJsonAtomic(this.file(conv.id), { toJSON: () => { mark = live?.mark?.(); return conv; } });
      live?.saved?.(mark);
      if (this.items.get(conv.id) === conv) this.#saved(conv, bytes);
    });
    this.queued.set(conv, next);
    this.writes.set(conv.id, next);
    const settled = (err = null) => {
      if (this.writes.get(conv.id) !== next) return;
      this.writes.delete(conv.id);
      if (err && this.items.has(conv.id)) this.#tryAgain(conv, err);
      else {
        if (this.unsaved.delete(conv.id) && !this.unsaved.size) this.onSaving?.(null);
        this.#trim();
      }
    };
    next.then(() => settled(), settled);
    return next;
  }

  /** A conversation that could not be written stays whole in memory and is tried until it can be. */
  #tryAgain(conv, err) {
    const first = !this.unsaved.size;
    this.unsaved.set(conv.id, conv);
    if (first) this.onSaving?.(err);
    this.retryTimer ||= setTimeout(() => {
      this.retryTimer = null;
      for (const c of this.unsaved.values()) this.saveNow(c).catch(() => {});
    }, RETRY_MS);
    this.retryTimer.unref?.();
  }

  async delete(id) {
    this.unsaved.delete(id);
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.items.delete(id);
    this.released.delete(id);
    this.#forget(id);
    this._sorted = null;
    await (this.writes.get(id) || Promise.resolve()).catch(() => {});
    this.writes.delete(id);
    await unlink(this.file(id)).catch((err) => { if (err.code !== 'ENOENT') throw err; });
  }

  async flushAll() {
    const due = [...new Set([...this.timers.keys(), ...this.unsaved.keys()])]
      .map((id) => (isLight(this.items.get(id)) ? this.#takeBack(id) : this.items.get(id))).filter(Boolean);
    for (const conv of due) this.saveNow(conv);
    // Wait for the entire batch, including writes already in flight. A newer save
    // can cover a failed one; follow it once, never chase an ongoing stream.
    const batch = [...this.writes];
    const results = await Promise.allSettled(batch.map(([id, write]) => write.catch((err) => {
      const newer = this.writes.get(id);
      if (newer) return newer;
      throw err;
    })));
    for (const [i, result] of results.entries()) {
      if (result.status !== 'rejected') continue;
      const [id] = batch[i];
      if (this.items.has(id) && (this.unsaved.has(id) || this.writes.has(id))) throw result.reason;
    }
  }

  /* ---------- which ones are whole ---------- */

  /** Reads one back in. At a few milliseconds per megabyte, `get` can stay synchronous. */
  #read(id) {
    let raw;
    let conv;
    try {
      raw = readFileSync(this.file(id));
      conv = JSON.parse(raw.toString('utf8'));
    } catch (err) {
      this.log.error('对话文件读不出来', id, err.message);
      throw new Error(`对话 ${id} 的文件读不出来：${err.message}`);
    }
    migrate(conv);
    this.#keep(conv, raw.length);
    return conv;
  }

  /** One that was let go while someone still held it: the same object is in use again. */
  #takeBack(id) {
    const { ref, bytes } = this.released.get(id) || {};
    const conv = ref?.deref();
    if (!conv) return null;
    this.#keep(conv, bytes);
    return conv;
  }

  #keep(conv, bytes) {
    this.released.delete(conv.id);
    this.items.set(conv.id, conv);
    this._sorted = null;
    this.#saved(conv, bytes);
    this.#trim(conv.id);
  }

  #saved(conv, bytes) {
    this.#forget(conv.id);
    this.whole.set(conv.id, bytes);
    this.wholeBytes += bytes;
  }

  #forget(id) {
    this.wholeBytes -= this.whole.get(id) || 0;
    this.whole.delete(id);
  }

  /** Not yet on disk as it is here, or about to change: it stays. */
  #busy(conv) {
    return Boolean(conv.live) || this.timers.has(conv.id) || this.writes.has(conv.id) || this.unsaved.has(conv.id) || conv.messages.some((m) => LIVE_STATUSES.has(m.status));
  }

  #trim(newest = null) {
    for (const id of this.whole.keys()) {
      if (this.wholeBytes <= this.cacheBytes) return;
      const conv = this.items.get(id);
      if (id !== newest && !this.#busy(conv)) this.#release(conv);
    }
  }

  #release(conv, bytes = this.whole.get(conv.id) || 0) {
    this.#forget(conv.id);
    this.items.set(conv.id, lighten(conv));
    this.released.set(conv.id, { ref: new WeakRef(conv), bytes });
    this._sorted = null;
  }
}

/**
 * Version 1 stored one flat thread and one Claude session per conversation. Version 2 is a
 * tree (parentId + leafId) where every assistant reply records the Claude session it lives
 * in, so edits and regenerations fork the CLI session at the right point. Old replies have
 * no message uuid; only the newest one can be continued (it is still its session's tip).
 */
export function migrate(conv) {
  if (conv.version === 2) return false;
  let prev = null;
  let lastAssistant = null;
  for (const msg of conv.messages) {
    msg.parentId = prev;
    prev = msg.id;
    if (msg.role === 'assistant') {
      msg.requested = { model: msg.model || 'default', effort: null };
      delete msg.model;
      lastAssistant = msg;
    }
  }
  conv.tips = {};
  if (lastAssistant && conv.claudeSessionId) {
    lastAssistant.sessionId = conv.claudeSessionId;
    lastAssistant.tipKey = `legacy:${lastAssistant.id}`;
    conv.tips[conv.claudeSessionId] = lastAssistant.tipKey;
  }
  delete conv.claudeSessionId;
  conv.leafId = prev;
  conv.settings = { model: null, effort: null };
  conv.version = 2;
  return true;
}

/**
 * Walk from the leaf towards the root. Messages are appended after their parents, so
 * a reader that stops at the last few entries need not index the entire conversation.
 */
export function* ancestors(conv, id) {
  const { messages } = conv;
  let remaining = messages.length;
  for (let i = messages.length - 1; id != null && i >= 0; i--) {
    const m = messages[i];
    if (m.id !== id) continue;
    yield m;
    id = m.parentId;
    remaining--;
  }
  // Preserve the old lookup for out-of-order histories. Bound even a malformed chain.
  if (id == null || !remaining) return;
  const byId = new Map();
  for (const m of messages) byId.set(m.id, m);
  for (let m = byId.get(id); m && remaining-- > 0; m = byId.get(m.parentId)) yield m;
}

/** Messages from the root to `leafId`, in order. */
export function pathTo(conv, leafId) {
  return Array.from(ancestors(conv, leafId)).reverse();
}

/**
 * How to start Claude for a new turn whose user message hangs under `parentId` (an assistant
 * reply, or null for the first turn). Walks up to the nearest reply that has a Claude session.
 */
export function resumePlan(conv, parentId) {
  let m;
  for (const prior of ancestors(conv, parentId)) {
    if (prior.role === 'assistant' && prior.sessionId) { m = prior; break; }
  }
  if (!m) return { ok: true, resume: null };
  if (m.tipKey && conv.tips[m.sessionId] === m.tipKey) return { ok: true, resume: { sessionId: m.sessionId } };
  if (m.tailUuid) return { ok: true, resume: { sessionId: m.sessionId, at: m.tailUuid, fork: true } };
  return { ok: false, error: '这条较早的回复来自旧版本，无法从这里继续或分支' };
}
