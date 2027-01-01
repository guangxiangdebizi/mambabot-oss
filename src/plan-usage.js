// How much of each plan is used (额度): one reading per account, the same for every device and for
// everything here that wants to know, kept across restarts (<dataDir>/plan-usage.json).
//
// Where a reading comes from, cheapest first:
//   1. the replies: Claude Code and Codex name the plan's windows with each answer (`note`), so an
//      account in use stays up to date without being asked;
//   2. what the CLI kept of its own last read (a service's `keptUsage`);
//   3. the service (`readUsage`), only when somebody needs the numbers: a page that shows them, a
//      reply that has ended, a run that waits for a limit to reset.
// Nothing here runs on a timer: an account nobody uses or looks at is never asked.
//
// A window is worth asking about again after a twentieth of its own length: 15 minutes for the
// 5-hour one, 8.4 hours for the week. A read that failed is not repeated for a while, and the old
// numbers stay, with their time.
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { catalogKey } from './runtimes.js';

const MIN = 60 * 1000;
const FIVE_HOURS = 5 * 60; // minutes, as `windowMins`
const WEEK = 7 * 24 * 60;
/** Minutes between two reads for the 5-hour window; longer windows wait in proportion. */
export const USAGE_EVERY_MIN = 15;
const LONGEST_PAUSE_MIN = 60;
/** 刷新 pressed twice is one read. */
const AGAIN_MS = 3 * 1000;
const SAVE_MS = 20 * 1000;
const CLOSE_MS = 2 * 1000;
/** A page tells how old a number is by the half hour, so it hears of a new time that often. */
const AGE_STEP_MS = 30 * MIN;
const KEEP_MS = 8 * 24 * 60 * MIN;

const TRIGGER = { page: '打开额度页', list: '打开服务列表', manual: '手动刷新', reply: '回复结束', schedule: '定时任务调度', rerun: '等额度重置', limit: '回复像是碰到了额度', other: '其他' };

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const nameOf = (l) => [l.kind, l.name, l.scope].filter(Boolean).join('|');
const passed = (l, now) => Date.parse(l.resetsAt || '') <= now;
const clock = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });

/** The service whose plan a runtime uses; null for one without a plan to read (ACP, agents elsewhere). */
export function usageServiceOf(rt, id) {
  const r = rt.resolveRuntime(id);
  if (!r) return null;
  const svc = !r.machine && r.provider === 'claude' ? rt.accountService(r.account) : rt.serviceOf(catalogKey(r));
  return svc?.readUsage ? svc : null;
}

export class PlanUsage {
  /**
   * @param service   (runtime id) => { who, get?(), readUsage(), keptUsage?(), signedInAt? } or null
   *   `who` names the account, null until `get` has asked: runtimes signed in to the same one share a reading.
   *   `readUsage` asks the service and throws when it gets no numbers ({ refused: true }: the service said no).
   * @param runtimes  () => [{ id, name, available }] in the page's order
   * @param onReading ({ id, name, limits }) a reading with new numbers, once per account
   * @param onChange  (glances) what the lists on the pages show has changed
   */
  constructor({ dataDir, everyMin = USAGE_EVERY_MIN, service, runtimes = () => [], onReading = () => {}, onChange = () => {}, log = console, now = () => Date.now() }) {
    Object.assign(this, { everyMs: everyMin * MIN, service, runtimes, onReading, onChange, log, now });
    this.file = join(dataDir, 'plan-usage.json');
    this.accounts = {}; // runtime id -> key of its account's reading, as last known
    this.readings = {};
    this.reading = new Map(); // runtime id and key of its account -> the read under way
    this.told = new Map(); // key -> what was last said of it
    this.timer = null;
    this.looking = null;
  }

  async load() {
    const { accounts, readings } = await readJson(this.file, {});
    this.accounts = accounts && typeof accounts === 'object' ? accounts : {};
    const old = this.now() - KEEP_MS;
    this.readings = Object.fromEntries(Object.entries(readings && typeof readings === 'object' ? readings : {})
      .filter(([, r]) => Array.isArray(r?.limits) && Math.max(r.at || 0, r.tried || 0) > old));
    return this;
  }

  /* ---------- whose reading ---------- */

  /** An account is told by who is signed in; until the service has said, by who it was last time. */
  #keyOf(id) {
    const who = this.service(id)?.who;
    if (!who) return this.accounts[id] || id;
    const key = createHash('sha256').update(who).digest('hex').slice(0, 16);
    if (!this.accounts[id] && this.readings[id] && !this.readings[key]) {
      this.readings[key] = this.readings[id];
      delete this.readings[id];
    }
    this.accounts[id] = key;
    return key;
  }

  /* ---------- taking numbers in ---------- */

  /**
   * Numbers that came along for free, or from a read. `whole`: everything the plan has, so windows
   * it does not name are gone; otherwise only the windows named are replaced. Newer ones stay.
   */
  note(id, usage, { at = this.now(), whole = false } = {}) {
    if (!usage || (!whole && !usage.limits?.length)) return;
    const key = this.#keyOf(id);
    const r = this.readings[key] || { at: 0, whole: 0, limits: [] };
    const limits = new Map(r.limits.map((l) => [nameOf(l), l]));
    const named = new Set((usage.limits || []).map(nameOf));
    if (whole) for (const [name, l] of limits) if (!named.has(name) && l.at <= at) limits.delete(name);
    for (const l of usage.limits || []) if (!(limits.get(nameOf(l))?.at > at)) limits.set(nameOf(l), { ...l, at });
    this.readings[key] = {
      ...r, limits: [...limits.values()], at: Math.max(r.at, at),
      ...(whole && at >= r.whole ? { whole: at, plan: usage.plan ?? null, extraUsage: usage.extraUsage ?? null, resets: usage.resets ?? null } : {}),
    };
    this.#changed(key);
  }

  #changed(key) {
    this.#save();
    const r = this.readings[key];
    const limits = this.#limits(key);
    const news = JSON.stringify([limits.map((l) => [nameOf(l), l.percent, l.exhausted, l.severity]), this.#failed(r), Math.floor((r.at || 0) / AGE_STEP_MS)]);
    if (this.told.get(key) === news) return;
    this.told.set(key, news);
    const first = this.runtimes().find(({ id }) => this.#keyOf(id) === key);
    if (first) this.onReading({ id: first.id, name: first.name, limits });
    this.onChange(this.glances());
  }

  /* ---------- asking ---------- */

  /**
   * The reading of `id`, asked for again first when that is worth it.
   * `manual`: the owner pressed 刷新; only a service that has just refused is left alone.
   * `within`: numbers this many ms old will do, older ones are asked for.
   */
  async read(id, { trigger = 'other', manual = false, within = null } = {}) {
    const svc = this.service(id);
    if (!svc) return null;
    const key = this.#keyOf(id);
    let job = this.reading.get(id) || this.reading.get(key);
    if (!job) {
      const how = { trigger, manual, within };
      if (this.closed || !this.#wanted(key, how, svc)) return this.view(id);
      job = this.#ask(id, svc, how).finally(() => { this.reading.delete(id); this.reading.delete(key); });
      this.reading.set(id, job).set(key, job);
    }
    await job;
    return this.view(id);
  }

  #wanted(key, { manual, within }, { signedInAt = 0 }) {
    const { at = 0, whole = 0, tried = 0, error = null, retryAt = 0, limits = [] } = this.readings[key] || {};
    const now = this.now();
    if (error && signedInAt > tried) return true; // signed in again since it failed
    if (now < retryAt && !(manual && error !== 'refused')) return false;
    if (manual) return now - tried >= AGAIN_MS;
    if (within !== null) return now - Math.max(at, tried) >= within;
    if (now - tried < this.everyMs) return false;
    const late = (since, mins) => now - since >= this.everyMs * ((mins || FIVE_HOURS) / FIVE_HOURS);
    return !limits.length || late(whole, WEEK) || limits.some((l) => passed(l, now) || late(l.at, l.windowMins));
  }

  async #ask(id, svc, { trigger, ...how }) {
    // Who is signed in costs nothing to ask, and the numbers of that account may be here already.
    if (svc.get && !svc.who) await svc.get().catch(() => {});
    const known = this.#keyOf(id);
    // Someone may have used the CLI by hand since: what it read then costs nothing either.
    const kept = this.#wanted(known, how, svc) && await svc.keptUsage?.().catch(() => null);
    if (kept && kept.at > (this.readings[known]?.whole || 0)) this.note(id, kept.usage, { at: kept.at, whole: true });
    if (!this.#wanted(known, how, svc)) return;
    const mine = () => (this.readings[this.#keyOf(id)] ||= { at: 0, whole: 0, limits: [] });
    Object.assign(mine(), { tried: this.now() });
    const of = `${id}（${TRIGGER[trigger] || trigger}）`;
    try {
      const usage = await svc.readUsage();
      Object.assign(mine(), { tried: this.now(), error: null, tries: 0, retryAt: 0 });
      this.note(id, usage, { whole: true });
      this.log.info(`额度读取 ${of} ${usage.limits.map((l) => `${l.kind || l.name} ${l.percent ?? '?'}%`).join('，') || '没有套餐额度'}`);
    } catch (err) {
      const r = mine();
      const tries = (r.tries || 0) + 1;
      const pause = Math.max(this.everyMs, Math.min(LONGEST_PAUSE_MIN * MIN, this.everyMs * 2 ** (tries - 1)));
      Object.assign(r, { tried: this.now(), error: err.refused ? 'refused' : 'failed', tries, retryAt: this.now() + pause });
      this.log.warn(`额度读取失败 ${of} ${err.message}，${clock(r.retryAt)} 前不再自动读取`);
      this.#changed(this.#keyOf(id));
    }
  }

  /** What is known no longer holds (a reset card was used): the next look asks, and waits for the answer. */
  expire(id) {
    const key = this.#keyOf(id);
    delete this.readings[key];
    this.told.delete(key);
    this.#save();
  }

  /** Someone opened the list of services: those worth asking are asked, one after another. */
  look() {
    this.looking ||= (async () => {
      for (const { id, available } of this.runtimes()) if (available !== false) await this.read(id, { trigger: 'list' }).catch(() => {});
    })().finally(() => { this.looking = null; });
    return this.looking;
  }

  /* ---------- what is known ---------- */

  /** A window whose reset has come is empty again, as far as anybody here knows. */
  #limits(key) {
    const now = this.now();
    return (this.readings[key]?.limits || []).map((l) => (passed(l, now) ? { ...l, percent: 0, exhausted: false, severity: 'normal', wasReset: true } : l));
  }

  /** As the usage page shows it. `failed`: the last read got no numbers and none came since. `wholeAt`: when everything was read, not only what a reply names. */
  view(id) {
    if (!this.service(id)) return null;
    const key = this.#keyOf(id);
    const r = this.readings[key] || {};
    const limits = this.#limits(key).map((l) => ({ ...l, at: iso(l.at) }));
    const failed = this.#failed(r);
    return {
      available: limits.length > 0, plan: r.plan ?? null, limits,
      extraUsage: r.extraUsage ?? null, resets: r.resets ?? null,
      at: iso(r.at), wholeAt: iso(r.whole), failed, stale: failed && limits.length > 0,
      attemptedAt: iso(r.tried), retryAt: failed ? iso(r.retryAt) : null, refused: failed && r.error === 'refused',
      reading: this.reading.has(id) || this.reading.has(key),
    };
  }

  #failed(r) { return Boolean(r?.error) && r.tried >= (r.at || 0); }

  /**
   * What the lists show, runtime id -> { at, failed, windows: [{ percent, resetsAt }] }. The windows
   * and not one number: a page left open sees by its own clock when one of them has reset.
   */
  glances() {
    return Object.fromEntries(this.runtimes().filter((r) => this.service(r.id)).flatMap(({ id }) => {
      const key = this.#keyOf(id);
      const r = this.readings[key];
      if (!r) return [];
      const windows = this.#limits(key).filter((l) => Number.isFinite(l.percent)).map(({ percent, resetsAt }) => ({ percent, resetsAt }));
      return [[id, { at: iso(r.at), failed: this.#failed(r), windows }]];
    }));
  }

  /* ---------- keeping ---------- */

  #save() {
    this.timer ||= setTimeout(() => { this.timer = null; this.write().catch((err) => this.log.warn('额度读数保存失败', err.message)); }, SAVE_MS);
    this.timer.unref?.();
  }

  write() { return writeJsonAtomic(this.file, { accounts: this.accounts, readings: this.readings }); }

  /** A read under way is a CLI at work: it gets a moment to end before the server does. */
  async close() {
    this.closed = true;
    await Promise.race([Promise.allSettled([...this.reading.values()]), new Promise((r) => { setTimeout(r, CLOSE_MS).unref(); })]);
    await this.flush();
  }

  async flush() {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
    await this.write().catch(() => {});
  }
}
