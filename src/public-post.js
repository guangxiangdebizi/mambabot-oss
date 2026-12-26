// A POST to an address the owner typed in: the webhook of a task (task-webhooks.js) or of an agent
// on another platform (webhook-agents.js). It must never reach anything on this machine or its
// network, so: https with a host name, every DNS answer public, and the connection goes to the
// answer that was checked, not to a second lookup. No redirects, no proxy, nothing logged.
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicAddress } from './remote.js';

/** The address as it is kept, or an error with words for the owner. */
export function publicHttps(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error('请填写有效的 HTTPS 地址'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.href.length > 2048 ||
      isIP(url.hostname.replace(/^\[|\]$/g, '')) || url.hostname === 'localhost') throw new Error('请使用公网 HTTPS 域名');
  return url.href;
}

/** `sent`: whether the request may have reached the other side when it failed. */
export class PostError extends Error {
  constructor(message, { sent = false, code, cause } = {}) {
    super(message, { cause });
    Object.assign(this, { sent, code: code || cause?.code || null });
  }
}

/**
 * Resolves to the response (headers only: the caller reads or drops the body) or throws a PostError.
 * `signal` covers all of it, from the lookup on.
 */
export async function publicPost({ url, headers = {}, body, signal, resolve = lookup, post = https.request, method = 'POST' }) {
  const target = new URL(url);
  const ended = new Promise((_, reject) => {
    const stop = () => reject(new PostError('超时', { cause: signal.reason }));
    if (signal.aborted) stop(); else signal.addEventListener('abort', stop, { once: true });
  });
  ended.catch(() => {}); // the lookup may win, and the signal go off later
  const records = await Promise.race([resolve(target.hostname, { all: true }), ended]);
  if (!records.length || !records.every((r) => isPublicAddress(r.address))) throw new PostError('仅允许公网地址', { code: 'NOT_PUBLIC' });
  const { address, family } = records[0];
  return new Promise((done, fail) => {
    // Nothing of the request leaves before the connection stands, for https with its handshake.
    let sent = false;
    const req = post(target, {
      agent: false, method, signal, family, lookup: (_host, _options, cb) => cb(null, address, family),
      headers: { 'Content-Type': 'application/json', ...headers },
    }, done);
    req.on('socket', (socket) => socket.once(socket.encrypted ? 'secureConnect' : 'connect', () => { sent = true; }));
    req.on('error', (err) => fail(new PostError(err.message, { sent, cause: err })));
    req.end(body);
  });
}
