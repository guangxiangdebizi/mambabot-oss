import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { createApi, requestSignal, untilAborted } from '../public/request.js';
import { createOutbox } from '../public/outbox.js';
import { failedConversation } from '../public/conversation-load.js';

const NATIVE = { any: AbortSignal.any, timeout: AbortSignal.timeout };
const BROWSERS = { 'has both': [], 'no any': ['any'], 'no timeout': ['timeout'], 'has neither': ['any', 'timeout'] };
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Runs `fn` in a browser that lacks the named methods, and fails if a missing one is called. */
async function without(missing, fn) {
  for (const name of missing) AbortSignal[name] = undefined;
  try { return await fn(); } finally { Object.assign(AbortSignal, NATIVE); }
}
const everywhere = (title, fn) => {
  for (const [name, missing] of Object.entries(BROWSERS)) test(`${title} (${name})`, () => without(missing, () => fn(missing)));
};

/** A caller's signal that tells how many listeners are still on it. */
function counted() {
  const c = new AbortController();
  let n = 0;
  const [add, remove] = [c.signal.addEventListener.bind(c.signal), c.signal.removeEventListener.bind(c.signal)];
  c.signal.addEventListener = (type, fn, o) => { n += 1; add(type, fn, o); };
  c.signal.removeEventListener = (type, fn, o) => { n -= 1; remove(type, fn, o); };
  return { c, left: () => n };
}

let server;
let seen = [];
const realFetch = globalThis.fetch;
before(async () => {
  server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url.includes('never')) return;
    res.writeHead(req.url.includes('refused') ? 409 : 200, { 'Content-Type': 'application/json' });
    if (req.url.includes('stalls')) { res.write('{"half":'); return; }
    if (req.url.includes('cut')) { res.write('{"half":'); setTimeout(() => res.destroy(), 20); return; }
    res.end(req.url.includes('refused') ? '{"error":"不行"}' : '{"ok":1}');
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  globalThis.fetch = (path, opts) => realFetch(`http://127.0.0.1:${server.address().port}${path}`, opts);
});
after(() => { globalThis.fetch = realFetch; server.closeAllConnections(); server.close(); });

const api = createApi({ loggedOut() {} });
const CHAT = '/api/conversations/c1';

everywhere('a chat opens with one request and leaves nothing behind', async () => {
  seen = [];
  const { c, left } = counted();
  assert.deepEqual(await api(CHAT, { signal: c.signal }), { ok: 1 });
  assert.deepEqual(seen, [CHAT]);
  assert.equal(left(), 0, 'no listener stays on the caller’s signal');
  await assert.rejects(api(`${CHAT}/refused`, { signal: c.signal }), { status: 409, message: '不行' });
  assert.equal(left(), 0);
});

everywhere('cancelled before it starts: nothing goes out, the reason is kept', async () => {
  seen = [];
  const why = new Error('switched away');
  await assert.rejects(api(CHAT, { signal: AbortSignal.abort(why) }), (err) => err === why);
  assert.equal(requestSignal(AbortSignal.abort(why), 1000).signal.reason, why);
  await sleep(20);
  assert.deepEqual(seen, []);
});

everywhere('cancelled or out of time, while connecting and while the body is read', async () => {
  for (const path of [`${CHAT}/never`, `${CHAT}/stalls`]) {
    const { c, left } = counted();
    const why = new DOMException('newer chat', 'AbortError');
    setTimeout(() => c.abort(why), 40);
    await assert.rejects(api(path, { signal: c.signal, timeoutMs: 5000 }), (err) => err === why, path);
    assert.equal(left(), 0);
    await assert.rejects(api(path, { signal: new AbortController().signal, timeoutMs: 40 }), { status: 0, message: '加载超时，请重试' }, path);
    await assert.rejects(api(path, { timeoutMs: 40 }), { status: 0, message: '加载超时，请重试' }, path);
  }
  await assert.rejects(api(`${CHAT}/cut`), { status: 0, message: '响应未完整接收，请重试' });
});

everywhere('whichever came first decides, also when the other follows', async () => {
  const c = new AbortController();
  const late = requestSignal(c.signal, 20);
  await new Promise((r) => { late.signal.addEventListener('abort', r, { once: true }); });
  c.abort(new Error('too late'));
  assert.equal(late.timedOut(), true);
  assert.equal(late.signal.reason.name, 'TimeoutError');

  const d = new AbortController();
  const early = requestSignal(d.signal, 20);
  d.abort(new Error('first'));
  await sleep(60);
  assert.equal(early.timedOut(), false);
  assert.equal(early.signal.reason.message, 'first');
});

everywhere('done() ends the timer: an answered request is not aborted later', async (missing) => {
  const { c, left } = counted();
  const s = requestSignal(c.signal, 30);
  s.done();
  await sleep(60);
  if (missing.includes('timeout')) assert.equal(s.signal.aborted, false);
  assert.equal(left(), 0);
});

test('untilAborted lets go of the signal, and of a promise that fails after the cancel', async () => {
  const { c, left } = counted();
  assert.equal(await untilAborted(Promise.resolve(7), c.signal), 7);
  await sleep(0);
  assert.equal(left(), 0);
  const late = sleep(30).then(() => { throw new Error('nobody waits for this'); });
  setTimeout(() => c.abort(), 5);
  await assert.rejects(untilAborted(late, c.signal), { name: 'AbortError' });
  await sleep(40); // an unhandled rejection would fail the test run
});

test('a send that is cancelled between two attempts ends at once', async () => {
  const c = new AbortController();
  let calls = 0;
  const deliver = createOutbox(async () => { calls += 1; throw Object.assign(new Error('down'), { status: 0 }); });
  setTimeout(() => c.abort(), 40);
  const from = Date.now();
  await assert.rejects(deliver('/x', { text: 'a' }, { signal: c.signal }), { name: 'AbortError' });
  assert.ok(Date.now() - from < 300, `took ${Date.now() - from} ms`);
  assert.equal(calls, 1);
});

test('a chat that could not be read is still that chat, and says why', () => {
  const conv = failedConversation({ id: 'c1', title: '周报', around: 'm9', message: '服务器出错' });
  assert.equal(conv.id, 'c1');
  assert.equal(conv.title, '周报');
  assert.deepEqual(conv.messages, []);
  assert.deepEqual(conv.failed, { message: '服务器出错', lost: false, around: 'm9' });
});

test('only request.js touches the two methods browsers may lack', async () => {
  const dir = new URL('../public/', import.meta.url);
  for (const name of (await readdir(dir)).filter((n) => n.endsWith('.js') && n !== 'request.js')) {
    assert.doesNotMatch(await readFile(new URL(name, dir), 'utf8'), /AbortSignal\.(any|timeout)/, name);
  }
});
