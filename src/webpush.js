// Web Push straight from this server to the browsers' own push services, node:crypto only:
// - VAPID application-server keys (P-256), kept in <dataDir>/vapid.json (0600); every request
//   carries an ES256 JWT for the push service's origin (RFC 8292).
// - The message is encrypted for the subscribing browser with aes128gcm (RFC 8291 over RFC 8188):
//   ECDH with a fresh key, HKDF-SHA256 with the subscription's auth secret, one AES-128-GCM record.
// - The browsers that asked for notifications ("这台设备接收系统通知") are kept in
//   <dataDir>/push-subscriptions.json; one the push service no longer knows (404/410) is dropped.
import { createCipheriv, createECDH, createHmac, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';

const MAX_SUBS = 20;
const SEND_TIMEOUT_MS = 6000;
const TTL_SEC = 12 * 3600;
const JWT_SEC = 12 * 3600; // push services accept at most 24 h
const MAX_PLAINTEXT = 3000; // one 4096-octet record leaves room for 3993; stay well below
const DEFAULT_SUBJECT = 'https://github.com/guangxiangdebizi/mambabot-oss';
const URGENCY = { urgent: 'high', high: 'high', normal: 'normal', low: 'low' };

export class PushError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'PushError';
    this.status = status;
  }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const fromB64u = (s) => Buffer.from(String(s || '').replace(/\s+/g, ''), 'base64url');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * One aes128gcm-encoded push message body (RFC 8291 §3.4, RFC 8188 §2).
 * @param plaintext  Buffer | string
 * @param keys       the subscription's { p256dh, auth } (base64url) or Buffers
 * @param opts.salt / opts.asPrivate  fixed values, only to reproduce the RFC's example
 */
export function encryptPayload(plaintext, keys, { salt = randomBytes(16), asPrivate = null, rs = 4096 } = {}) {
  const uaPublic = Buffer.isBuffer(keys.p256dh) ? keys.p256dh : fromB64u(keys.p256dh);
  const authSecret = Buffer.isBuffer(keys.auth) ? keys.auth : fromB64u(keys.auth);
  const ecdh = createECDH('prime256v1');
  if (asPrivate) ecdh.setPrivateKey(asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const ecdhSecret = ecdh.computeSecret(uaPublic);
  // HKDF(auth_secret, ecdh_secret, "WebPush: info" || 0x00 || ua_public || as_public, 32)
  const prkKey = hmac(authSecret, ecdhSecret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic, Buffer.from([1])]));
  // HKDF(salt, IKM, "Content-Encoding: aes128gcm" || 0x00, 16) and the 12-octet nonce
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header[20] = asPublic.length;
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // A single record ends with the 0x02 delimiter; no further padding.
  const record = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]);
  return Buffer.concat([header, asPublic, cipher.update(record), cipher.final(), cipher.getAuthTag()]);
}

/** `Authorization: vapid t=<ES256 JWT>, k=<public key>` for the push service behind `endpoint`. */
export function vapidAuthorization(endpoint, { publicKey, key }, { subject = DEFAULT_SUBJECT, now = Date.now() } = {}) {
  const head = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + JWT_SEC, sub: subject }));
  const input = `${head}.${claims}`;
  const sig = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${input}.${b64u(sig)}, k=${publicKey}`;
}

export function newVapidKeys() {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = privateKey.export({ format: 'jwk' });
  return { publicKey: b64u(Buffer.concat([Buffer.from([4]), fromB64u(jwk.x), fromB64u(jwk.y)])), privateKey: jwk.d };
}

function keyObject({ publicKey, privateKey }) {
  const pub = fromB64u(publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('vapid.json: bad public key');
  return createPrivateKey({
    key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) },
    format: 'jwk',
  });
}

/** A browser PushSubscription (toJSON form), checked; push services are https (loopback http for tests). */
export function cleanSubscription(raw) {
  const endpoint = String(raw?.endpoint || '').trim();
  let u;
  try { u = new URL(endpoint); } catch { throw new PushError(400, '推送订阅地址无效'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (endpoint.length > 2048 || !(u.protocol === 'https:' || (u.protocol === 'http:' && loopback))) {
    throw new PushError(400, '推送订阅地址无效');
  }
  const p256dh = fromB64u(raw?.keys?.p256dh);
  const auth = fromB64u(raw?.keys?.auth);
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new PushError(400, '推送订阅密钥无效');
  return { endpoint, keys: { p256dh: b64u(p256dh), auth: b64u(auth) } };
}

/** What the service worker shows: title, text, and which conversation or page a tap opens. */
export function pushPayload(item) {
  const data = {
    id: item.id, title: item.title || 'MambaBot', body: item.body || '', severity: item.severity || 'normal',
    kind: item.kind || 'info', ts: item.ts, ...(item.convId ? { convId: item.convId } : {}), ...(item.open ? { url: `/#${item.open}` } : {}),
  };
  let text = JSON.stringify(data);
  while (Buffer.byteLength(text) > MAX_PLAINTEXT && data.body) {
    data.body = data.body.slice(0, Math.floor(data.body.length / 2));
    text = JSON.stringify(data);
  }
  return text;
}

export class WebPush {
  constructor({ dataDir, fetchImpl = globalThis.fetch, log = console, subject = () => '', now = () => Date.now() }) {
    this.keyPath = join(dataDir, 'vapid.json');
    this.subsPath = join(dataDir, 'push-subscriptions.json');
    Object.assign(this, { dataDir, fetchImpl, log, subject, now });
    this.vapid = null; // { publicKey, key }
    this.subs = [];
    this.saving = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dataDir);
    const saved = await readJson(this.keyPath, null).catch(() => null);
    try {
      this.vapid = { publicKey: saved.publicKey, key: keyObject(saved) };
    } catch {
      // None yet (or unreadable): a new pair. Browsers subscribed to the old key re-subscribe in Settings.
      const fresh = { ...newVapidKeys(), createdAt: new Date(this.now()).toISOString() };
      await writeJsonAtomic(this.keyPath, fresh);
      this.vapid = { publicKey: fresh.publicKey, key: keyObject(fresh) };
    }
    const subs = await readJson(this.subsPath, null).catch(() => null);
    if (Array.isArray(subs?.subscriptions)) {
      this.subs = subs.subscriptions.filter((s) => s?.endpoint && s.keys?.p256dh && s.keys?.auth).slice(0, MAX_SUBS);
    }
    return this;
  }

  get publicKey() { return this.vapid.publicKey; }

  count() { return this.subs.length; }

  has(endpoint) { return this.subs.some((s) => s.endpoint === endpoint); }

  save() {
    const snap = { subscriptions: this.subs.slice() };
    this.saving = this.saving.catch(() => {}).then(() => writeJsonAtomic(this.subsPath, snap));
    return this.saving;
  }

  /** Adds or refreshes this browser; `replaces` is the endpoint it had before the browser renewed it. */
  async subscribe(raw, { label = '', replaces = '' } = {}) {
    const sub = cleanSubscription(raw);
    const now = new Date(this.now()).toISOString();
    const old = this.subs.find((s) => s.endpoint === sub.endpoint) || this.subs.find((s) => replaces && s.endpoint === replaces);
    this.subs = this.subs.filter((s) => s.endpoint !== sub.endpoint && s.endpoint !== replaces);
    this.subs.unshift({ ...sub, label: String(label || old?.label || '').slice(0, 60), createdAt: old?.createdAt || now, seenAt: now });
    this.subs.length = Math.min(this.subs.length, MAX_SUBS);
    await this.save();
    return { ok: true, devices: this.subs.length };
  }

  async unsubscribe(endpoint) {
    const before = this.subs.length;
    this.subs = this.subs.filter((s) => s.endpoint !== endpoint);
    if (this.subs.length !== before) await this.save();
    return { ok: true, devices: this.subs.length };
  }

  /** One encrypted message to one browser. `gone`: the push service no longer knows it. */
  async send(sub, item) {
    if (!this.fetchImpl) return { ok: false, error: 'fetch unavailable' };
    const sbj = this.subject();
    try {
      const res = await this.fetchImpl(sub.endpoint, {
        method: 'POST',
        headers: {
          TTL: String(TTL_SEC),
          Urgency: URGENCY[item.severity] || 'normal',
          'Content-Type': 'application/octet-stream',
          'Content-Encoding': 'aes128gcm',
          Authorization: vapidAuthorization(sub.endpoint, this.vapid, {
            subject: /^https:\/\//.test(sbj) ? sbj : DEFAULT_SUBJECT, now: this.now(),
          }),
        },
        body: encryptPayload(pushPayload(item), sub.keys),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (res.ok) return { ok: true, status: res.status };
      return { ok: false, status: res.status, gone: res.status === 404 || res.status === 410, error: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, error: err.name === 'TimeoutError' ? '请求超时' : err.message };
    }
  }

  /** Sends to every subscribed browser; drops the ones that are gone. */
  async sendAll(item) {
    const subs = this.subs.slice();
    const results = await Promise.all(subs.map((s) => this.send(s, item)));
    const gone = new Set(subs.filter((s, i) => results[i].gone).map((s) => s.endpoint));
    results.forEach((r, i) => {
      if (!r.ok && !r.gone) this.log.warn?.(`系统通知推送失败 ${new URL(subs[i].endpoint).host}: ${r.error}`);
    });
    if (gone.size) {
      this.subs = this.subs.filter((s) => !gone.has(s.endpoint));
      await this.save();
    }
    return { sent: results.filter((r) => r.ok).length, dropped: gone.size };
  }

  /** A test message to one browser (whatever the levels and quiet hours say). */
  async test(endpoint, item) {
    const sub = this.subs.find((s) => s.endpoint === endpoint);
    if (!sub) throw new PushError(404, '这台设备还没有开启系统通知');
    const r = await this.send(sub, item);
    if (r.gone) await this.unsubscribe(endpoint);
    return r;
  }
}
