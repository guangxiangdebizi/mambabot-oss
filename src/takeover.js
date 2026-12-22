// Handing a browser to the owner, wherever it runs. An assistant asks (request_takeover), the
// connection to that page is opened at once and kept warm, the owner's devices are told, and the
// owner works the page themselves until they say it is done. Nothing here reads or answers what
// is on the page.
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { CdpPage, listPages } from './takeover-cdp.js';

const TTL_MS = 30 * 60 * 1000;
const KEEP_DONE_MS = 10 * 60 * 1000;
const MAX_OPEN = 4;
const KINDS = ['captcha', 'login', 'approval', 'other'];
const KIND_LABEL = { captcha: '人机验证', login: '登录', approval: '确认操作', other: '人工操作' };

const view = (it) => ({
  id: it.id, host: it.host, kind: it.kind, reason: it.reason, convId: it.convId, state: it.state,
  url: it.url, title: it.title, createdAt: it.createdAt,
});

export class TakeoverHub extends EventEmitter {
  /**
   * @param tunnels takeover-tunnel.js
   * @param hosts () → ssh aliases of the connected computers
   * @param notify (item) → tells the owner's devices
   * @param contextOf (runId) → { convId, host } of the chat asking
   */
  constructor({ tunnels, hosts, notify = async () => {}, contextOf = () => ({}), log = console, ttlMs = TTL_MS }) {
    super();
    Object.assign(this, { tunnels, hosts, notify, contextOf, log, ttlMs });
    this.items = new Map();
  }

  list() {
    return [...this.items.values()].map(view);
  }

  async request({ host = null, port = null, urlContains = '', reason = '', kind = 'other', convId = null }) {
    if (host && !this.hosts().includes(host)) throw new Error(`「${host}」没有接入 MambaBot（已接入：${this.hosts().join('、') || '无'}）`);
    const open = [...this.items.values()].filter((it) => it.state === 'waiting');
    const same = open.find((it) => it.host === host && urlContains && it.url.includes(urlContains));
    if (same) return view(same);
    if (open.length >= MAX_OPEN) throw new Error('还有太多没处理的接管请求');
    const found = port ? [Number(port)] : await this.tunnels.discover(host);
    if (!found.length) throw new Error('没有找到开着调试端口的浏览器');
    const tunnel = await this.tunnels.open(host, found);
    try {
      const target = await this.findPage(tunnel, urlContains);
      const page = await CdpPage.connect(target.local, target.id);
      const it = {
        id: randomUUID(), host, kind: KINDS.includes(kind) ? kind : 'other', reason: String(reason).slice(0, 300),
        convId, state: 'waiting', url: target.url, title: target.title, createdAt: new Date().toISOString(),
        page, tunnel, viewers: new Set(), waiters: new Set(),
      };
      it.timer = setTimeout(() => this.finish(it.id, 'expired'), this.ttlMs);
      it.timer.unref?.();
      page.on('close', () => this.finish(it.id, 'lost'));
      page.on('frame', (f) => { for (const v of it.viewers) v.frame(f); });
      this.items.set(it.id, it);
      this.emit('change');
      Promise.resolve(this.notify({ ...view(it), label: KIND_LABEL[it.kind] })).catch((err) => this.log.warn('接管提醒发送失败', err.message));
      return view(it);
    } catch (err) {
      tunnel.close();
      throw err;
    }
  }

  async findPage(tunnel, urlContains) {
    const pages = [];
    await Promise.all([...tunnel.ports.values()].map(async (local) => {
      const list = await listPages(local, { fetchImpl: this.tunnels.fetchImpl }).catch(() => []);
      for (const p of list) pages.push({ ...p, local });
    }));
    const hit = pages.find((p) => (urlContains ? p.url.includes(urlContains) : /^https?:/.test(p.url)));
    if (!hit) throw new Error(`没有找到网址包含「${urlContains}」的标签页`);
    return hit;
  }

  /** Resolves when the request is no longer waiting, or after `ms`. */
  wait(id, ms) {
    const it = this.items.get(id);
    if (!it) return Promise.resolve({ id, state: 'expired' });
    if (it.state !== 'waiting') return Promise.resolve(view(it));
    return new Promise((resolve) => {
      const done = () => { clearTimeout(timer); it.waiters.delete(done); resolve(view(it)); };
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
    it.page.close();
    it.tunnel.close();
    for (const done of [...it.waiters]) done();
    setTimeout(() => { this.items.delete(id); this.emit('change'); }, KEEP_DONE_MS).unref?.();
    this.emit('change');
    return true;
  }

  /** A screen showing the page. Pictures flow only while at least one is attached. */
  async attach(id, viewer) {
    const it = this.items.get(id);
    if (!it || it.state !== 'waiting') throw new Error('这个请求已经结束');
    it.viewers.add(viewer);
    if (it.page.frame) viewer.frame(it.page.frame);
    await it.page.startScreencast();
    return {
      input: (msg) => it.page.input(msg),
      ping: () => it.page.ping(),
      detach: () => {
        it.viewers.delete(viewer);
        if (!it.viewers.size && it.state === 'waiting') it.page.stopScreencast();
      },
    };
  }

  async toolCall(name, args = {}, runId = null) {
    const ctx = this.contextOf(runId) || {};
    if (name === 'request_takeover') {
      const item = await this.request({
        host: args.host === undefined ? ctx.host || null : args.host || null,
        port: args.port || null, urlContains: String(args.url_contains || ''), reason: args.reason, kind: args.kind,
        convId: ctx.convId || null,
      });
      return { id: item.id, status: item.state, url: item.url, next: '已提醒所有者。调用 await_takeover 等待，期间不要操作该页面。' };
    }
    const seconds = Math.min(110, Math.max(5, Number(args.timeout_seconds) || 50));
    const item = await this.wait(String(args.id || ''), seconds * 1000);
    return { id: item.id, status: item.state };
  }

  close() {
    for (const id of [...this.items.keys()]) this.finish(id, 'cancelled');
  }
}
