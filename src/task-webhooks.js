import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { isPublicAddress } from './remote.js';

const digest = s => createHash('sha256').update(s).digest();

export function hookChange(task, current = {}, { action, url, secret }) {
  const config = { ...current };
  let token;
  if (action === 'issue' && task.scheduleKind === 'webhook') {
    token = randomBytes(32).toString('base64url');
    config.hash = digest(token).toString('hex');
  } else if (action === 'revoke') {
    delete config.hash;
  } else if (action === 'connect') {
    let parsed;
    try { parsed = new URL(url); } catch { throw new Error('请填写有效的 HTTPS 地址'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash || parsed.href.length > 2048 ||
        isIP(parsed.hostname.replace(/^\[|\]$/g, '')) || parsed.hostname === 'localhost') throw new Error('请使用公网 HTTPS 域名');
    if (secret && (typeof secret !== 'string' || !/^[!-~]{1,512}$/.test(secret))) throw new Error('鉴权值格式无效');
    Object.assign(config, { version: randomUUID(), url: parsed.href, secret: secret || '' });
  } else if (action === 'disconnect') {
    delete config.version;
    delete config.url;
    delete config.secret;
  } else throw new Error('无效操作，请检查任务触发方式');
  return { config, token };
}

export function allowsHook(hook, header) {
  const token = /^Bearer ([\w-]{43})$/.exec(header || '')?.[1];
  return Boolean(hook?.hash && token && timingSafeEqual(digest(token), Buffer.from(hook.hash, 'hex')));
}

export function requestKey(header) {
  if (!header) return null;
  if (!/^[!-~]{1,160}$/.test(header)) throw new Error('Idempotency-Key 无效');
  return digest(header).toString('hex');
}

// Pin a verified DNS result for this request. No redirects, proxy credentials or response logging.
export async function deliverHook({ url, secret }, event, resolve = lookup, post = https.request) {
  const target = new URL(url);
  const signal = AbortSignal.timeout(10000);
  const records = await Promise.race([resolve(target.hostname, { all: true }),
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('超时')), { once: true }))]);
  if (!records.length || !records.every(r => isPublicAddress(r.address))) throw new Error('仅允许公网地址');
  const { address, family } = records[0];
  return new Promise((done, fail) => {
    const req = post(target, {
      agent: false, method: 'POST', signal, family, lookup: (_host, _options, cb) => cb(null, address, family),
      headers: { 'Content-Type': 'application/json', 'Idempotency-Key': event.runId,
        ...(secret ? { Authorization: 'Bearer ' + secret } : {}) },
    }, res => {
      res.destroy();
      if (res.statusCode >= 200 && res.statusCode < 300) done();
      else fail(new Error('Webhook 未接收'));
    });
    req.on('error', fail);
    req.end(JSON.stringify(event));
  });
}
