// Unified server-side Notification & Outbound Push Hub (zero external dependencies).
// Persists a bounded inbox (<dataDir>/notifications.json) and pluggable outbound push channels
// (<dataDir>/notify-config.json): Bark, ntfy, Telegram Bot, Feishu, DingTalk, WeCom, and generic
// JSON webhooks — with severity routing, quiet hours, secret masking, and live SSE inbox broadcast.
// Browsers that turned on 「这台设备接收系统通知」 get the same outbound items as Web Push (webpush.js).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { WebPush } from './webpush.js';

export const CHANNEL_TYPES = ['bark', 'ntfy', 'telegram', 'feishu', 'dingtalk', 'wecom', 'webhook'];
export const NOTIFY_LEVELS = ['all', 'important', 'urgent'];
export const SEVERITIES = ['low', 'normal', 'high', 'urgent'];
const SEVERITY_RANK = { low: 0, normal: 1, high: 2, urgent: 3 };
const LEVEL_MIN_RANK = { all: 0, important: 2, urgent: 3 };
const MAX_INBOX = 100;
const MAX_CHANNELS = 12;
const PUSH_TIMEOUT_MS = 6000;
const MAX_TIMER_MS = 2 ** 31 - 1; // what setTimeout can hold; a later end is looked at again then
const HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export class NotifyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Where on the page a notification leads that is about no conversation (public/places.js reads it). */
export const usagePlace = (runtime) => `~usage/${encodeURIComponent(runtime)}`;

export function defaultNotifyConfig() {
  return {
    enabled: true,
    level: 'important', // all | important (high+urgent) | urgent
    quietHours: { enabled: false, start: '23:00', end: '08:00', allowUrgent: true },
    publicBaseUrl: '',
    channels: [],
  };
}

function cleanUrl(raw, { required = false } = {}) {
  const s = String(raw ?? '').trim();
  if (!s) {
    if (required) throw new NotifyError(400, '推送地址不能为空');
    return '';
  }
  let u;
  try { u = new URL(s); } catch { throw new NotifyError(400, `无效的 URL：${s}`); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new NotifyError(400, '仅支持 http 或 https 地址');
  return u.toString();
}

function cleanChannel(raw, existing = null) {
  if (!raw || typeof raw !== 'object') throw new NotifyError(400, '通道配置格式错误');
  const type = String(raw.type || existing?.type || '').trim().toLowerCase();
  if (!CHANNEL_TYPES.includes(type)) throw new NotifyError(400, `不支持的通知通道类型：${type}`);
  const name = String(raw.name ?? existing?.name ?? type).trim().slice(0, 48) || type;
  const id = String(raw.id || existing?.id || randomUUID()).slice(0, 64);
  const enabled = raw.enabled !== undefined ? Boolean(raw.enabled) : (existing ? existing.enabled !== false : true);
  const keepSecret = (field) => {
    const v = raw[field];
    if (v === undefined || v === '••••••••') return existing?.[field] || '';
    return String(v || '').trim().slice(0, 512);
  };
  const ch = {
    id, type, name, enabled,
    url: type === 'telegram' ? cleanUrl(raw.url ?? existing?.url ?? '', { required: false }) : cleanUrl(raw.url ?? existing?.url ?? '', { required: true }),
    token: keepSecret('token'),
    chatId: String(raw.chatId ?? existing?.chatId ?? '').trim().slice(0, 128),
    secret: keepSecret('secret'),
  };
  if (type === 'telegram' && (!ch.token || !ch.chatId)) {
    throw new NotifyError(400, 'Telegram 通道需要填写 Bot Token 与 Chat ID');
  }
  return ch;
}

export function isInQuietHours(qh, now = new Date()) {
  if (!qh?.enabled || !HHMM_RE.test(qh.start || '') || !HHMM_RE.test(qh.end || '')) return false;
  const toMin = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
  const s = toMin(qh.start);
  const e = toMin(qh.end);
  const cur = now.getHours() * 60 + now.getMinutes();
  if (s === e) return false;
  return s < e ? (cur >= s && cur < e) : (cur >= s || cur < e);
}

export function buildChannelRequest(ch, item, baseUrl = '') {
  const place = item.convId ? encodeURIComponent(item.convId) : item.open;
  const link = place && baseUrl ? `${baseUrl.replace(/\/+$/, '')}/#${place}` : '';
  const title = `MambaBot · ${item.title}`;
  const text = [item.body, link ? `链接：${link}` : ''].filter(Boolean).join('\n');

  switch (ch.type) {
    case 'bark': {
      const base = ch.url.replace(/\/+$/, '');
      return {
        url: base,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          title, body: item.body || item.title, group: 'MambaBot',
          level: item.severity === 'urgent' ? 'timeSensitive' : 'active',
          ...(link ? { url: link } : {}),
        }),
      };
    }
    case 'ntfy': {
      const prio = { urgent: '5', high: '4', normal: '3', low: '2' }[item.severity] || '3';
      return {
        url: ch.url,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          Title: title.replace(/[^\x20-\x7E]/g, '') || 'MambaBot',
          Priority: prio,
          ...(link ? { Click: link } : {}),
          ...(ch.token ? { Authorization: `Bearer ${ch.token}` } : {}),
        },
        body: `${item.title}\n${item.body || ''}`.trim(),
      };
    }
    case 'telegram': {
      const apiBase = (ch.url || 'https://api.telegram.org').replace(/\/+$/, '');
      return {
        url: `${apiBase}/bot${encodeURIComponent(ch.token)}/sendMessage`,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ chat_id: ch.chatId, text: `${title}\n${text}`.trim(), disable_web_page_preview: true }),
      };
    }
    case 'feishu':
      return {
        url: ch.url,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ msg_type: 'text', content: { text: `${title}\n${text}`.trim() } }),
      };
    case 'dingtalk':
      return {
        url: ch.url,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ msgtype: 'text', text: { content: `${title}\n${text}`.trim() } }),
      };
    case 'wecom':
      return {
        url: ch.url,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ msgtype: 'text', text: { content: `${title}\n${text}`.trim() } }),
      };
    default: // generic webhook
      return {
        url: ch.url,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ...(ch.secret ? { Authorization: `Bearer ${ch.secret}` } : {}),
        },
        body: JSON.stringify({ app: 'mambabot', ...item, ...(link ? { url: link } : {}) }),
      };
  }
}

export class NotificationHub {
  constructor({ dataDir, events = null, log = console, fetchImpl = globalThis.fetch, now = () => new Date() }) {
    this.dir = dataDir;
    this.cfgPath = join(dataDir, 'notify-config.json');
    this.inboxPath = join(dataDir, 'notifications.json');
    this.events = events;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.config = defaultNotifyConfig();
    this.inbox = [];
    this.saving = Promise.resolve();
    this.webPush = new WebPush({ dataDir, fetchImpl, log, now: () => now().getTime(), subject: () => this.config.publicBaseUrl });
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const savedCfg = await readJson(this.cfgPath, null);
    if (savedCfg && typeof savedCfg === 'object') {
      const def = defaultNotifyConfig();
      this.config = {
        ...def,
        enabled: savedCfg.enabled !== false,
        level: NOTIFY_LEVELS.includes(savedCfg.level) ? savedCfg.level : def.level,
        quietHours: { ...def.quietHours, ...(savedCfg.quietHours || {}) },
        publicBaseUrl: typeof savedCfg.publicBaseUrl === 'string' ? savedCfg.publicBaseUrl : '',
        channels: Array.isArray(savedCfg.channels) ? savedCfg.channels.filter((c) => c && CHANNEL_TYPES.includes(c.type)).slice(0, MAX_CHANNELS) : [],
      };
    }
    const savedInbox = await readJson(this.inboxPath, null);
    if (Array.isArray(savedInbox?.items)) this.inbox = savedInbox.items.slice(0, MAX_INBOX);
    await this.expire();
    await this.webPush.load();
    return this;
  }

  saveConfig() {
    const snap = structuredClone(this.config);
    this.saving = this.saving.catch(() => {}).then(() => writeJsonAtomic(this.cfgPath, snap));
    return this.saving;
  }

  saveInbox() {
    const snap = { items: this.inbox.slice(0, MAX_INBOX) };
    this.saving = this.saving.catch(() => {}).then(() => writeJsonAtomic(this.inboxPath, snap));
    return this.saving;
  }

  publicConfig() {
    return {
      ...this.config,
      channels: this.config.channels.map((c) => ({
        ...c,
        token: c.token ? '••••••••' : '',
        secret: c.secret ? '••••••••' : '',
        hasToken: Boolean(c.token),
        hasSecret: Boolean(c.secret),
      })),
      pushDevices: this.webPush.count(),
    };
  }

  async updateConfig(patch = {}) {
    if (!patch || typeof patch !== 'object') throw new NotifyError(400, '配置格式错误');
    const next = structuredClone(this.config);
    if (patch.enabled !== undefined) next.enabled = Boolean(patch.enabled);
    if (patch.level !== undefined) {
      if (!NOTIFY_LEVELS.includes(patch.level)) throw new NotifyError(400, '不支持的通知级别');
      next.level = patch.level;
    }
    if (patch.publicBaseUrl !== undefined) {
      next.publicBaseUrl = cleanUrl(patch.publicBaseUrl, { required: false });
    }
    if (patch.quietHours && typeof patch.quietHours === 'object') {
      const qh = { ...next.quietHours };
      if (patch.quietHours.enabled !== undefined) qh.enabled = Boolean(patch.quietHours.enabled);
      if (patch.quietHours.allowUrgent !== undefined) qh.allowUrgent = Boolean(patch.quietHours.allowUrgent);
      if (patch.quietHours.start !== undefined) {
        if (!HHMM_RE.test(String(patch.quietHours.start))) throw new NotifyError(400, '免打扰开始时间格式应为 HH:MM');
        qh.start = String(patch.quietHours.start);
      }
      if (patch.quietHours.end !== undefined) {
        if (!HHMM_RE.test(String(patch.quietHours.end))) throw new NotifyError(400, '免打扰结束时间格式应为 HH:MM');
        qh.end = String(patch.quietHours.end);
      }
      next.quietHours = qh;
    }
    if (Array.isArray(patch.channels)) {
      if (patch.channels.length > MAX_CHANNELS) throw new NotifyError(400, `最多配置 ${MAX_CHANNELS} 个推送通道`);
      const byId = new Map(this.config.channels.map((c) => [c.id, c]));
      next.channels = patch.channels.map((raw) => cleanChannel(raw, raw?.id ? byId.get(raw.id) : null));
    }
    this.config = next;
    await this.saveConfig();
    return this.publicConfig();
  }

  /** What these notices were about has been dealt with, or is over: kept, but no longer asking. */
  async settle(matches) {
    const hit = this.inbox.filter((item) => !item.resolved && matches(item));
    if (!hit.length) return;
    for (const item of hit) item.resolved = item.read = true;
    this.events?.emit('notify', { unread: this.unreadCount() });
    await this.saveInbox();
  }

  resolve(subject) { return this.settle((item) => item.subject === subject); }

  /** Notices with an end (`until`) are over once it has passed; the page hears of it at that moment. */
  expire() {
    const ends = (item) => (item.resolved || !item.until ? NaN : Date.parse(item.until));
    const now = this.now().getTime();
    const settled = this.settle((item) => ends(item) <= now).catch((err) => this.log.warn('通知保存失败', err.message));
    clearTimeout(this.expiry);
    const next = Math.min(...this.inbox.map(ends).filter(Number.isFinite));
    if (next !== Infinity) {
      this.expiry = setTimeout(() => this.expire(), Math.min(MAX_TIMER_MS, next - now + 50));
      this.expiry.unref?.();
    }
    return settled;
  }

  unreadCount() {
    return this.inbox.reduce((n, x) => n + (x.read ? 0 : 1), 0);
  }

  list(limit = 50) {
    this.expire();
    return { items: this.inbox.slice(0, Math.max(1, Math.min(MAX_INBOX, limit))), unread: this.unreadCount() };
  }

  markRead(id = 'all') {
    return this.markMatching((item) => id === 'all' || item.id === id);
  }

  // Bind receipts to rendered replies, not the time a delayed request reached this server.
  markRepliesRead(convId, ids, legacyThrough) {
    return this.markMatching((item) => item.convId === convId && (item.replyId ? ids.has(item.replyId)
      : (item.kind === 'run_done' || item.kind === 'run_error') && item.ts <= legacyThrough));
  }

  async markMatching(matches) {
    let changed = false;
    for (const item of this.inbox) {
      if (!item.read && matches(item)) { item.read = true; changed = true; }
    }
    if (changed) {
      await this.saveInbox();
      this.events?.emit('notify', { unread: this.unreadCount() });
    }
    return this.list();
  }

  /** What these said no longer holds: they stop asking for attention. */
  withdraw(ids) {
    return this.markMatching((item) => ids.includes(item.id));
  }

  /** Takes away what has been read; what still waits to be seen stays. */
  async clear() {
    this.inbox = this.inbox.filter((item) => !item.read);
    await this.saveInbox();
    this.events?.emit('notify', { unread: this.unreadCount(), cleared: true });
    return this.list();
  }

  shouldPushOutbound(severity) {
    if (!this.config.enabled) return false;
    const rank = SEVERITY_RANK[severity] ?? 1;
    const minRank = LEVEL_MIN_RANK[this.config.level] ?? 2;
    if (rank < minRank) return false;
    if (isInQuietHours(this.config.quietHours, this.now())) {
      return Boolean(this.config.quietHours.allowUrgent && severity === 'urgent');
    }
    return true;
  }

  async sendToChannel(ch, item) {
    if (!this.fetchImpl) return { ok: false, error: 'fetch unavailable' };
    const req = buildChannelRequest(ch, item, this.config.publicBaseUrl);
    try {
      const res = await this.fetchImpl(req.url, {
        method: 'POST', headers: req.headers, body: req.body, signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
      });
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      return { ok: true, status: res.status };
    } catch (err) {
      return { ok: false, error: err.name === 'TimeoutError' ? '请求超时' : err.message };
    }
  }

  async testChannel(channelId) {
    const ch = this.config.channels.find((c) => c.id === channelId);
    if (!ch) throw new NotifyError(404, '通知通道不存在');
    const sample = {
      id: randomUUID(), ts: this.now().toISOString(), kind: 'test', severity: 'normal',
      title: '测试推送', body: `这是一条来自 MambaBot 通道「${ch.name}」的连通性测试消息。`,
    };
    return this.sendToChannel(ch, sample);
  }

  /** A test system notification to the browser that subscribed with `endpoint`. */
  testDevice(endpoint) {
    return this.webPush.test(endpoint, {
      id: randomUUID(), ts: this.now().toISOString(), kind: 'test', severity: 'normal',
      title: '测试通知', body: '这台设备已能收到 MambaBot 的系统通知。',
    });
  }

  /**
   * Records an in-app notification, broadcasts live over SSE, and dispatches outbound channels.
   * `open`: where a click leads when that is no conversation (usagePlace).
   */
  async dispatch({ kind = 'info', severity = 'normal', title = '', body = '', convId = null, taskId = null, replyId = null, open = null, subject = null, until = null } = {}) {
    const sev = SEVERITIES.includes(severity) ? severity : 'normal';
    const item = {
      id: randomUUID(),
      ts: this.now().toISOString(),
      kind: String(kind).slice(0, 40),
      severity: sev,
      title: String(title || 'MambaBot 通知').slice(0, 120),
      body: String(body || '').slice(0, 400),
      ...(convId ? { convId } : {}),
      ...(replyId ? { replyId } : {}),
      ...(taskId ? { taskId } : {}),
      ...(open ? { open } : {}),
      ...(subject ? { subject } : {}),
      ...(until ? { until } : {}),
      read: false,
    };
    this.inbox.unshift(item);
    if (until) this.expire();
    if (this.inbox.length > MAX_INBOX) this.inbox.length = MAX_INBOX;
    this.saveInbox().catch(() => {});
    this.events?.emit('notify', { item, unread: this.unreadCount() });

    if (this.shouldPushOutbound(sev)) {
      const active = this.config.channels.filter((c) => c.enabled);
      Promise.allSettled([
        ...active.map((ch) => this.sendToChannel(ch, item).then((r) => {
          if (!r.ok) this.log.warn?.(`通知推送失败 channel=${ch.name}: ${r.error}`);
        })),
        this.webPush.sendAll(item),
      ]).catch(() => {});
    }
    return item;
  }
}
