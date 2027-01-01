// Uploads as the owner looks after them: how much there is, which files nothing needs any more, and
// cleaning up, always with a look at what would go first.
//
// What is still needed is decided from the text of everything kept (upload-refs.js). Files go from the
// store only (uploads.js): the messages that show them say so from then on (cleaned-files.js), and the
// daily snapshots hold on to the files for as many days as they are kept.
import { randomUUID } from 'node:crypto';
import { basename, dirname, relative } from 'node:path';
import { sharedBytes } from './disk-share.js';
import { within } from './hostfiles.js';
import { findMentions, findOrigins, idsIn } from './upload-refs.js';

const DAY = 24 * 60 * 60 * 1000;
// Uploaded and in no message yet: somebody may still be writing it, and a draft can wait for days.
const WAITING_DAYS = 7;
// A look at everything stays good for this long, if no chat and no upload changed since. Cleaning
// always looks again.
const FRESH_MS = 60 * 1000;
// The page has an answer by then: with little to go through all of it, else what is known already.
const PATIENCE_MS = 1200;
const TOP_CHATS = 8; // on the first page; all of them are one tap away
const PREVIEWS = 20; // open at once, in as many tabs

const monthOf = (iso) => { const d = new Date(iso); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; };
const delay = (ms) => new Promise((r) => { setTimeout(r, ms).unref?.(); });
const refuse = (status, message) => Object.assign(new Error(message), { status });
const sum = (items) => ({ files: items.length, bytes: items.reduce((n, u) => n + u.size, 0) });

export class UploadCleanup {
  /**
   * @param places  () → what is kept besides the chats: [{ path, leave?, only? }] (upload-refs.js)
   * @param onChange  ({ ids?, at? }) → files were cleaned (`at`) or brought back (null), or there is more to show
   */
  constructor({ uploads, store, shares, runs, snapshots, places, log = console, onChange = () => {}, now = () => Date.now() }) {
    Object.assign(this, { uploads, store, shares, runs, snapshots, places, log, onChange, now });
    this.report = null;
    this.looking = null;
    this.previews = new Map(); // token -> { what, ids }
    this.last = Promise.resolve();
  }

  /* ---------- looking ---------- */

  /** Goes through everything once, however many ask meanwhile. */
  look() {
    this.looking ||= this.#look().finally(() => { this.looking = null; });
    return this.looking;
  }

  get #stale() { return !this.report || this.now() - this.report.at > FRESH_MS || this.report.state !== this.#state(); }

  /** Changes with every message, every chat that comes or goes, and every upload. */
  #state() { return [this.store.items.size, this.store.list()[0]?.updatedAt, this.uploads.items.size].join(' '); }

  async #fresh() {
    if (this.#stale) await this.look();
    return this.report;
  }

  async #look() {
    await this.store.flushAll(); // what was just said is on the disk as well
    const at = this.now();
    const state = this.#state();
    const strays = await this.uploads.strays();
    const live = this.uploads.list();
    const cleaned = this.uploads.listCleaned();
    const { files, unread } = await findMentions({ places: await this.places(), ids: [...live, ...cleaned, ...strays].map((u) => u.id) });
    const refs = new Map(); // id -> { chats, elsewhere }: who mentions it
    const add = (id, kind, who) => {
      if (!refs.has(id)) refs.set(id, { chats: new Set(), elsewhere: new Set() });
      refs.get(id)[kind].add(who);
    };
    const inShares = new Map(); // id -> the chats whose shared link shows it
    for (const s of this.shares.items.values()) for (const id of s.mediaIds || []) inShares.set(id, [...(inShares.get(id) || []), s.convId]);
    for (const [file, ids] of files) {
      const chat = dirname(file) === this.store.dir ? basename(file).split('.json')[0] : null;
      for (const id of ids) {
        if (chat && this.store.items.has(chat)) add(id, 'chats', chat);
        else if (file === this.shares.path && inShares.has(id)) for (const c of inShares.get(id)) add(id, this.store.items.has(c) ? 'chats' : 'elsewhere', c);
        else add(id, 'elsewhere', file);
      }
    }
    const back = new Map(); // cleaned files a snapshot still has -> until what day
    for (const u of cleaned) {
      const kept = await this.snapshots.find('uploads', this.#rel(u));
      if (kept) back.set(u.id, await this.snapshots.lastDay(kept.day));
    }
    await this.uploads.forget(cleaned.filter((u) => !refs.has(u.id) && !back.has(u.id) && at - Date.parse(u.cleaned) > DAY).map((u) => u.id));
    if (unread.length) this.log.warn('有文件读不出来，没人用的附件先不清理', unread.slice(0, 3).join(', '), unread.length);
    const shared = await sharedBytes([...live, ...strays].map((u) => u.path));
    this.report = { at, state, files, refs, back, strays, shared, unread: unread.length };
  }

  #rel(u) { return relative(this.uploads.root, u.path); }

  /** Space that is theirs alone, or null when this system cannot tell. */
  #own(items) {
    const { shared } = this.report;
    return shared && items.reduce((n, u) => n + Math.max(0, u.size - (shared.get(u.path) || 0)), 0);
  }

  #titleOf(id) { return this.store.items.get(id)?.title || '新对话'; }

  /** Nothing mentions these: { ready, waiting } for a message that may still be written. */
  #unused() {
    const loose = [...this.uploads.list(), ...this.report.strays.filter((s) => !this.uploads.items.has(s.id))].filter((u) => !this.report.refs.has(u.id));
    const old = (u) => this.now() - Date.parse(u.lastShownAt || u.createdAt) > WAITING_DAYS * DAY;
    return { ready: this.report.unread ? [] : loose.filter(old), waiting: this.report.unread ? loose : loose.filter((u) => !old(u)) };
  }

  /** What each chat has, the most first: files not newer than `days`. */
  #byChat(items) {
    const chats = new Map();
    for (const u of items) {
      for (const id of this.report.refs.get(u.id)?.chats || []) {
        const c = chats.get(id) || { id, files: 0, bytes: 0 };
        c.files += 1;
        c.bytes += u.size;
        chats.set(id, c);
      }
    }
    return [...chats.values()].map((c) => ({ ...c, title: this.#titleOf(c.id), archived: Boolean(this.store.items.get(c.id)?.archived) })).sort((a, b) => b.bytes - a.bytes);
  }

  #olderThan(days) { return this.uploads.list().filter((u) => this.now() - Date.parse(u.lastShownAt || u.createdAt) >= days * DAY); }

  /** The total alone, which takes no looking. */
  brief() { return sum(this.uploads.list()); }

  /** `look` false: what the last look found, for a page that heard of something new. */
  async overview({ look = true } = {}) {
    if (look && this.#stale) {
      const done = this.look().then(() => true, (err) => { this.log.warn('附件没有核对完', err.message); return true; });
      if (!(await Promise.race([done, delay(PATIENCE_MS)]))) done.then(() => this.onChange({}));
    }
    const live = this.uploads.list();
    const months = new Map();
    for (const u of live) {
      const month = monthOf(u.createdAt);
      const m = months.get(month) || { month, files: 0, bytes: 0 };
      m.files += 1;
      m.bytes += u.size;
      months.set(month, m);
    }
    const all = { ...sum(live), months: [...months.values()].sort((a, b) => b.month.localeCompare(a.month)), ...(await this.#kept()) };
    if (!this.report) return { ...all, looking: true };
    const { ready, waiting } = this.#unused();
    const chats = this.#byChat(live);
    const own = this.#own(live);
    return {
      ...all, looking: Boolean(this.looking), at: new Date(this.report.at).toISOString(), unread: this.report.unread,
      shared: own === null ? null : all.bytes - own,
      unused: sum(ready), waiting: { ...sum(waiting), days: WAITING_DAYS },
      chats: chats.slice(0, TOP_CHATS), moreChats: Math.max(0, chats.length - TOP_CHATS), cleaned: this.#batches(),
    };
  }

  /** How long what is cleaned now can be taken back: until what day, as snapshots are kept so many days. */
  async #kept() { return { days: this.snapshots.keepDays, until: await this.snapshots.lastDay() }; }

  /** Earlier clean-ups that can still be taken back, the latest first. */
  #batches() {
    const batches = new Map();
    for (const u of this.uploads.listCleaned()) {
      const until = this.report.back.get(u.id);
      if (!until) continue;
      const b = batches.get(u.cleaned) || { at: u.cleaned, files: 0, bytes: 0, until };
      b.files += 1;
      b.bytes += u.size;
      if (until < b.until) b.until = until;
      batches.set(u.cleaned, b);
    }
    return [...batches.values()].sort((a, b) => b.at.localeCompare(a.at));
  }

  /** The chats with files at least `days` old, to choose from. */
  async chatsWith(days) {
    await this.#fresh();
    return this.#byChat(this.#olderThan(days));
  }

  /* ---------- cleaning ---------- */

  /**
   * What would go: { items, kept }. A file two chats show goes only with both of them, and one that
   * something else mentions stays. `kept`: what the chosen chats show but have to leave, by reason.
   */
  #pick({ kind, days, chats }) {
    if (kind === 'unused') return { items: this.#unused().ready, kept: [] };
    const chosen = new Set(chats);
    const kept = { other: [], elsewhere: [], running: [] };
    const items = this.#olderThan(days).filter((u) => {
      const ref = this.report.refs.get(u.id);
      if (![...(ref?.chats || [])].some((id) => chosen.has(id)) || !within(u.path, this.uploads.root)) return false;
      const inUse = (id) => this.runs.isRunning(id) || this.store.items.get(id)?.pendingSend || this.store.items.get(id)?.nextTurns;
      const why = ref.elsewhere.size ? 'elsewhere' : [...ref.chats].some((id) => !chosen.has(id)) ? 'other' : [...ref.chats].some(inUse) ? 'running' : null;
      if (why) kept[why].push(u);
      return !why;
    });
    return { items, kept: Object.entries(kept).filter(([, list]) => list.length).map(([why, list]) => ({ why, ...sum(list) })) };
  }

  #checked({ kind, days = 0, chats = [] } = {}) {
    if (kind === 'unused') return { kind };
    if (kind !== 'old' || !Number.isFinite(days) || days < 0 || !Array.isArray(chats) || !chats.length) throw refuse(400, '先选时间和对话');
    return { kind, days, chats: chats.map(String) };
  }

  /** What a clean-up would do, before anything happens. `token` is what `clean` takes. */
  async preview(raw) {
    const what = this.#checked(raw);
    await this.#fresh();
    const { items, kept } = this.#pick(what);
    const token = randomUUID();
    this.previews.set(token, { what, ids: new Map(items.map((u) => [u.id, u.lastShownAt])) });
    while (this.previews.size > PREVIEWS) this.previews.delete(this.previews.keys().next().value);
    const chats = what.kind === 'old' ? this.#byChat(items) : [];
    return {
      token, ...sum(items), frees: this.#own(items), kept, chats, ...(await this.#kept()),
      list: items.sort((a, b) => b.size - a.size).map((u) => ({ id: u.id, name: u.name, size: u.size, createdAt: u.createdAt, image: this.uploads.publicView(u).image })),
    };
  }

  /** One after the other: two clean-ups at once would count the same files. */
  #alone(fn) {
    const mine = this.last.then(fn);
    this.last = mine.catch(() => {});
    return mine;
  }

  /** Does what a preview showed. What has come into use since stays, and nothing goes that was not shown. */
  clean(token) {
    return this.#alone(async () => {
      const preview = this.previews.get(token);
      if (!preview) throw refuse(409, '这份清单已经过期，请重新查看');
      if (this.looking) await this.looking.catch(() => {}); // began before now
      let since = this.now();
      await this.look();
      const said = new Set();
      const pick = () => {
        const began = since;
        since = this.now();
        for (const id of this.#mentionedSince(began, preview.ids)) said.add(id);
        return this.#pick(preview.what).items.filter((u) =>
          preview.ids.has(u.id) && preview.ids.get(u.id) === u.lastShownAt && !said.has(u.id));
      };
      let items = pick();
      this.previews.delete(token);
      this.uploads.adopt(this.report.strays.filter((s) => items.includes(s)));
      const unknown = new Set(items.filter((u) => u.source === 'claude' && !u.from).map((u) => u.id));
      const origins = await findOrigins(this.report.files.filter(([file]) => dirname(file) === this.store.dir)
        .map(([file, there]) => [file, there.filter((id) => unknown.has(id))]).filter(([, there]) => there.length));
      const held = items.length ? await this.snapshots.hold('uploads', items.map((u) => ({ rel: this.#rel(u), size: u.size }))) : null;
      const until = held && await this.snapshots.lastDay(held);
      const at = new Date(this.now()).toISOString();
      items = pick(); // all of that took a moment; from here to the mark in the index nothing comes between
      const ids = items.map((u) => u.id);
      const done = await this.uploads.clean(ids, { at, origins: new Map(origins) });
      if (until) for (const id of ids) this.report.back.set(id, until);
      this.log.info(`清理了 ${done.files} 个附件，${done.bytes} 字节${done.failed ? `，${done.failed} 个文件没有删掉` : ''}`);
      this.onChange({ ids, at });
      return { ...done, at, until };
    });
  }

  /** Which of `ids` are named in chats that changed since `began`: the look at the files may have missed them. */
  #mentionedSince(began, ids) {
    const found = new Set();
    for (const { id, updatedAt } of this.store.list()) {
      if (Date.parse(updatedAt) < began) break; // the latest come first
      const text = Buffer.from(JSON.stringify(this.store.get(id)));
      idsIn(text, text.length, ids, found);
    }
    return found;
  }

  /** Brings back what went at `at`, as far as snapshots still have it. */
  restore(at) {
    return this.#alone(async () => {
      const ids = this.uploads.listCleaned().filter((u) => u.cleaned === at).map((u) => u.id);
      if (!ids.length) throw refuse(404, '没有这次清理的记录');
      const done = await this.uploads.restore(ids, async (u) => (await this.snapshots.find('uploads', this.#rel(u)))?.path);
      const back = ids.filter((id) => this.uploads.get(id));
      if (back.length) this.onChange({ ids: back, at: null });
      return done;
    });
  }
}
