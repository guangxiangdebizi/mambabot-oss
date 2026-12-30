// Handing a browser to the owner, wherever it runs. An assistant asks (request_takeover), the
// connection to that page is opened at once and kept warm, the owner's devices are told, and the
// owner works the page themselves until they say it is done. Nothing here reads or answers what
// is on the page.
//
// A request waits for the owner; its connection is a thing of its own (Link). When that fails, the
// request goes on with a `problem`, which the owner can retry or answer with another page. It is
// `lost` only when the page is known to be closed.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CdpPage } from './takeover-cdp.js';

const TTL_MS = 30 * 60 * 1000;
const KEEP_DONE_MS = 10 * 60 * 1000;
const CLOSING_MS = 400; // a page that is being closed stays on the browser's list a moment longer
const MAX_OPEN = 4;
const MAX_CHOICE = 60;
const KINDS = ['captcha', 'login', 'approval', 'other'];
const KIND_LABEL = { captcha: '人机验证', login: '登录', approval: '确认操作', other: '人工操作' };
const ENDED = '这个请求已经结束';
const isWeb = (p) => /^https?:/.test(p.url);
/** The messages of takeover-tunnel.js tell an assistant what to pass; the owner has a computer to look at. */
const forOwner = (err) => { throw err.noBrowser ? new Error('没有找到能接管的浏览器，看看那台电脑上的浏览器是不是还开着') : err; };

/** What the owner has in front of them: nothing yet, the page, or no picture. */
const screenOf = (it) => (it.problem ? 'failed' : it.viewers.size ? 'open' : 'not_open');

const view = (it) => ({
  id: it.id, host: it.host, kind: it.kind, reason: it.reason, convId: it.convId, state: it.state,
  url: it.url, title: it.title, createdAt: it.createdAt, screen: screenOf(it), problem: it.problem,
});

/** The connection of a request to its page. */
class Link {
  constructor(reach, target, page) {
    Object.assign(this, { reach, target, page });
  }

  /** @param select (pages, reach) → the page to take, or throws */
  static async open(reach, select, limits) {
    try {
      const target = select(await reach.pages(), reach);
      return new Link(reach, target, await CdpPage.connect(target.door.local, target.id, limits));
    } catch (err) {
      reach.close();
      throw err;
    }
  }

  pageState() { return this.reach.pageState(this.target.door, this.target.id); }

  /** After the connection ended: is the page closed, as far as anybody can tell? */
  async gone() {
    const state = await this.pageState();
    if (state !== 'open') return state === 'closed';
    await new Promise((r) => { setTimeout(r, CLOSING_MS); });
    return await this.pageState() === 'closed';
  }

  close() {
    this.page.close();
    this.reach.close();
  }
}

const byUrl = (part) => (pages, reach) => {
  const hit = pages.find((p) => (part ? p.url.includes(part) : isWeb(p)));
  if (!hit) throw new Error(`没有找到${part ? `网址包含「${part}」的` : ''}标签页。查过：${reach.describe()}。换一段网址再试，页面在别的浏览器里就用 port 指定它的调试端口`);
  return hit;
};

export class TakeoverHub extends EventEmitter {
  /**
   * @param tunnels takeover-tunnel.js
   * @param hosts () → ssh aliases of the connected computers
   * @param notify (item) → tells the owner's devices
   * @param contextOf (runId) → { convId, host } of the chat asking
   * @param limits how long a browser may take (takeover-cdp.js)
   */
  constructor({ tunnels, hosts, notify = async () => {}, contextOf = () => ({}), log = console, ttlMs = TTL_MS, limits = undefined }) {
    super();
    Object.assign(this, { tunnels, hosts, notify, contextOf, log, ttlMs, limits });
    this.items = new Map();
  }

  list() {
    return [...this.items.values()].map(view);
  }

  waiting(id) {
    const it = this.items.get(id);
    if (it?.state !== 'waiting') throw Object.assign(new Error(ENDED), { state: it?.state || 'expired' });
    return it;
  }

  /**
   * Asks the owner to work a page. One that already waits for them is not asked for twice, as long as
   * its page is there and gave its pictures. One that failed, or `restart`, is replaced once port and
   * page were found again, and the owner is told anew.
   */
  async request({ host = null, port = null, urlContains = '', reason = '', kind = 'other', convId = null, restart = false }) {
    if (host && !this.hosts().includes(host)) throw new Error(`「${host}」没有接入 MambaBot（已接入：${this.hosts().join('、') || '无'}）`);
    const same = [...this.items.values()].find((it) => it.state === 'waiting' && it.host === host && urlContains && (it.asked === urlContains || it.url.includes(urlContains)));
    if (same && !restart && !same.problem && same.link.page.connected && await same.link.pageState() === 'open') return { ...view(same), reused: true };
    if ([...this.items.values()].filter((it) => it.state === 'waiting' && it !== same).length >= MAX_OPEN) throw new Error('还有太多没处理的接管请求');
    const askedPort = port ? Number(port) : same?.port || null;
    const link = await Link.open(await this.tunnels.reach(host, askedPort), byUrl(urlContains), this.limits);
    const it = {
      id: randomUUID(), host, port: askedPort, asked: urlContains, kind: KINDS.includes(kind) ? kind : 'other', reason: String(reason).slice(0, 300),
      convId, state: 'waiting', createdAt: new Date().toISOString(), problem: null, viewers: new Set(), waiters: new Set(),
    };
    this.use(it, link);
    it.timer = setTimeout(() => this.finish(it.id, 'expired'), this.ttlMs);
    it.timer.unref?.();
    this.items.set(it.id, it);
    // One change for both, so that a screen showing the old request goes over to the new one.
    if (same) same.replacedBy = it.id;
    const replaces = same && this.finish(same.id, 'replaced') ? same.id : null;
    if (!replaces) this.emit('change');
    Promise.resolve(this.notify({ ...view(it), label: KIND_LABEL[it.kind] })).catch((err) => this.log.warn('接管提醒发送失败', err.message));
    return { ...view(it), reused: false, ...(replaces ? { replaces } : {}) };
  }

  /* ---------- the connection of a request ---------- */

  use(it, link) {
    if (it.state !== 'waiting') { link.close(); throw Object.assign(new Error(ENDED), { state: it.state }); }
    const before = it.link;
    Object.assign(it, { link, url: link.target.url, title: link.target.title, problem: null, verdict: null });
    link.page.on('frame', (f) => { if (it.link === link) for (const v of it.viewers) v.frame(f); });
    link.page.on('close', () => { if (it.link === link) it.verdict = this.broken(it, link); });
    before?.close();
  }

  /** The connection ended by itself: the page is closed, or only out of reach. */
  async broken(it, link) {
    if (it.state !== 'waiting') return;
    const gone = await link.gone();
    if (it.link !== link || it.state !== 'waiting') return;
    if (gone) this.finish(it.id, 'lost');
    else this.failed(it, link, new Error(`和${it.host ? `「${it.host}」上的` : ''}浏览器的连接断了`));
  }

  failed(it, link, err) {
    if (it.link !== link || it.state !== 'waiting') return;
    it.problem = err.message;
    for (const v of [...it.viewers]) v.fail(it.problem);
    it.viewers.clear();
    this.log.warn('接管没有画面', it.problem);
    this.emit('change');
  }

  /** The same page over a new connection, after the last one gave no picture or broke. */
  renew(it) {
    const { door, id } = it.link.target;
    const again = (pages, reach) => {
      const hit = pages.find((p) => p.id === id);
      if (hit) return hit;
      if (reach.doors.some((d) => d.port === door.port && d.answered)) this.finish(it.id, 'lost');
      throw new Error('没有找到原来的页面，可以重新选页');
    };
    it.renewing ??= this.tunnels.reach(it.host, door.port).catch(forOwner).then((reach) => Link.open(reach, again, this.limits))
      .then((link) => this.use(it, link)).finally(() => { it.renewing = null; });
    return it.renewing;
  }

  /** A screen showing the page. Pictures flow only while at least one is attached. */
  async attach(id, viewer) {
    const it = this.waiting(id);
    it.viewers.add(viewer);
    try {
      if (it.problem) {
        await this.renew(it);
        this.emit('change');
      }
      if (it.link.page.frame) viewer.frame(it.link.page.frame);
      await it.link.page.startScreencast();
    } catch (err) {
      it.viewers.delete(viewer);
      await it.verdict; // a connection that ended: what became of the page
      if (it.state !== 'waiting') throw Object.assign(new Error(ENDED), { state: it.state });
      if (it.problem !== err.message) this.failed(it, it.link, err);
      throw err;
    }
    return {
      input: (msg) => it.link.page.input(msg),
      ping: () => it.link.page.ping(),
      detach: () => {
        it.viewers.delete(viewer);
        if (!it.viewers.size && it.state === 'waiting') it.link.page.stopScreencast();
      },
    };
  }

  /* ---------- another page for the same request ---------- */

  /** The web pages of every browser on that computer, for the owner to pick the right one. */
  async pages(id) {
    const it = this.waiting(id);
    const reach = await this.tunnels.reach(it.host).catch((err) => this.tunnels.reach(it.host, it.link.target.door.port).catch(() => forOwner(err)));
    const pages = (await reach.pages()).filter(isWeb).slice(0, MAX_CHOICE);
    if (it.state !== 'waiting') { reach.close(); this.waiting(id); }
    it.offer?.reach.close();
    it.offer = { reach, pages: new Map(pages.map((p) => [`${p.door.port}:${p.id}`, p])) };
    return [...it.offer.pages].map(([key, p]) => ({ key, title: p.title, url: p.url, browser: p.door.name, current: p.id === it.link.target.id }));
  }

  async choose(id, key) {
    const it = this.waiting(id);
    const { offer } = it;
    const target = offer?.pages.get(key);
    if (!target) throw new Error('页面列表过期了，请重新选页');
    const page = await CdpPage.connect(target.door.local, target.id, this.limits);
    it.offer = null;
    this.use(it, new Link(offer.reach, target, page));
    if (it.viewers.size) page.startScreencast().catch((err) => this.failed(it, it.link, err));
    this.emit('change');
    return view(it);
  }

  /* ---------- the end of a request ---------- */

  /** Resolves when the request is no longer waiting, or after `ms`. */
  wait(id, ms) {
    const it = this.items.get(id);
    if (!it) return Promise.resolve({ id, state: 'expired' });
    if (it.state !== 'waiting') return Promise.resolve({ ...view(it), replacedBy: it.replacedBy });
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); it.waiters.delete(done); resolve({ ...view(it), replacedBy: it.replacedBy }); };
      const timer = setTimeout(done, ms);
      it.waiters.add(done);
    });
  }

  finish(id, state) {
    const it = this.items.get(id);
    if (!it || it.state !== 'waiting') return false;
    it.state = state;
    clearTimeout(it.timer);
    for (const v of [...it.viewers]) v.end(state);
    it.viewers.clear();
    it.link.close();
    it.offer?.reach.close();
    for (const done of [...it.waiters]) done();
    setTimeout(() => { this.items.delete(id); this.emit('change'); }, KEEP_DONE_MS).unref?.();
    this.emit('change');
    return true;
  }

  /* ---------- the assistant's tools (takeover-tools.js) ---------- */

  async toolCall(name, args = {}, runId = null) {
    const ctx = this.contextOf(runId) || {};
    if (name === 'request_takeover') {
      const item = await this.request({
        host: args.host === undefined ? ctx.host || null : args.host || null,
        port: args.port || null, urlContains: String(args.url_contains || ''), reason: args.reason, kind: args.kind,
        convId: ctx.convId || null, restart: args.restart === true,
      });
      return {
        id: item.id, status: item.state, url: item.url, reused: item.reused, notified: !item.reused, ...(item.replaces ? { replaces: item.replaces } : {}),
        next: item.reused
          ? '同一页面的请求还在等所有者，这次没有重新提醒。继续用 await_takeover 等；所有者说打不开或要求重开时，带 restart: true 再调用一次。'
          : `${item.replaces ? '旧请求已结束，换成了这个新的，' : ''}已提醒所有者。调用 await_takeover 等待，期间不要操作该页面。`,
      };
    }
    const seconds = Math.min(110, Math.max(5, Number(args.timeout_seconds) || 50));
    const item = await this.wait(String(args.id || ''), seconds * 1000);
    if (item.state !== 'waiting') return { id: item.id, status: item.state, ...(item.replacedBy ? { replaced_by: item.replacedBy } : {}) };
    return { id: item.id, status: item.state, url: item.url, screen: item.screen, ...(item.problem ? { problem: item.problem } : {}) };
  }

  close() {
    for (const id of [...this.items.keys()]) this.finish(id, 'cancelled');
  }
}
