import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { publicHttps, publicPost } from './public-post.js';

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
    const href = publicHttps(url);
    if (secret && (typeof secret !== 'string' || !/^[!-~]{1,512}$/.test(secret))) throw new Error('鉴权值格式无效');
    Object.assign(config, { version: randomUUID(), url: href, secret: secret || '' });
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

/** The event of a finished run. What the other side answers is not read, only whether it took it. */
export async function deliverHook({ url, secret }, event, resolve, post) {
  const res = await publicPost({
    url, resolve, post, signal: AbortSignal.timeout(10000), body: JSON.stringify(event),
    headers: { 'Idempotency-Key': event.runId, ...(secret ? { Authorization: 'Bearer ' + secret } : {}) },
  });
  res.destroy();
  if (res.statusCode < 200 || res.statusCode >= 300) throw new Error('Webhook 未接收');
}
