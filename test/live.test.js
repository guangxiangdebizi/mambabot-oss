import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { storage } from './browser-storage.js';

// The page's connection (public/live.js, public/outbox.js) against a network that misbehaves.

const listeners = {};
const opened = []; // every EventSource ever opened
class FakeEventSource {
  constructor(url) {
    Object.assign(this, { url, on: {}, closed: false });
    opened.push(this);
  }

  addEventListener(type, fn) { this.on[type] = fn; }

  close() { this.closed = true; }

  say(type, data = '{}') { this.on[type]?.({ data }); }
}
globalThis.EventSource = FakeEventSource;
globalThis.window = { addEventListener: (type, fn) => { listeners[type] = fn; } };
globalThis.document = { visibilityState: 'visible', addEventListener: (type, fn) => { listeners[type] = fn; } };

mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1.8e12 });
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const pass = async (ms) => { for (let t = 0; t < ms; t += 250) { mock.timers.tick(250); await settle(); } };

const { initLive, openLive } = await import('../public/live.js');
const { createOutbox } = await import('../public/outbox.js');

let reachable = true;
const told = [];
initLive({
  check: async () => { if (!reachable) throw new Error('unreachable'); },
  onChange: (lost) => told.push(lost),
});

const last = () => opened.at(-1);

test('a broken stream is opened again where it was, once the server answers', async () => {
  let seq = 0;
  const stream = openLive((gap) => `/events?after=${seq}&gap=${gap}`, { onMessage: () => { seq += 1; } });
  assert.equal(last().url, '/events?after=0&gap=0');
  last().say('open');
  for (let i = 0; i < 3; i += 1) last().say('message');

  reachable = false;
  const first = last();
  first.onerror();
  assert.ok(first.closed);
  await pass(10000);
  assert.equal(opened.length, 1, 'not while the server cannot be reached');
  assert.deepEqual(told, [true], 'the owner is told, once');

  reachable = true;
  await pass(20000);
  assert.equal(opened.length, 2);
  assert.match(last().url, /after=3&gap=1\d/);
  assert.equal(told.at(-1), false);
  // What the old one still had to say no longer counts.
  first.say('message');
  assert.equal(seq, 3);
  stream.close();
});

test('a short interruption is repaired without a word', async () => {
  told.length = 0;
  const stream = openLive(() => '/events', { onMessage() {} });
  last().say('open');
  last().onerror();
  await pass(1250);
  assert.ok(!last().closed, 'open again');
  assert.ok(!told.includes(true));
  stream.close();
});

test('a stream that has gone silent is given up; one with a heartbeat is not', async () => {
  const stream = openLive(() => '/events', { onMessage() {} });
  const es = last();
  es.say('open');
  for (let i = 0; i < 6; i += 1) { await pass(15000); es.say('ping'); }
  assert.ok(!es.closed, 'heartbeats keep it');
  await pass(47000);
  assert.ok(es.closed, 'silence does not');
  assert.notEqual(last(), es);
  stream.close();
});

test('waking up checks at once instead of waiting for the watch', async () => {
  const stream = openLive(() => '/events', { onMessage() {} });
  const es = last();
  es.say('open');
  mock.timers.setTime(Date.now() + 25000); // asleep: no timer ran
  listeners.visibilitychange();
  assert.ok(es.closed);
  await pass(1000);
  assert.ok(!last().closed && last() !== es);
  stream.close();
  const n = opened.length;
  await pass(60000);
  assert.equal(opened.length, n, 'a closed stream stays closed');
});

test('a message is tried until it is answered, always under one id', async () => {
  const error = (status) => Object.assign(new Error(String(status)), { status });
  const calls = [];
  const answers = [error(0), error(502), error(504), { ok: 1 }];
  const deliver = createOutbox(async (path, opts) => {
    calls.push(opts.body);
    const a = answers.shift();
    if (a instanceof Error) throw a;
    return a;
  });
  const sent = deliver('/api/conversations', { text: 'hi' });
  await pass(60000);
  assert.deepEqual(await sent, { ok: 1 });
  assert.equal(calls.length, 4);
  assert.equal(new Set(calls.map((b) => b.clientId)).size, 1);

  // A refusal is an answer.
  answers.push(error(409));
  await assert.rejects(deliver('/api/conversations', { text: 'hi' }), { status: 409 });
  assert.equal(calls.length, 5);
  assert.notEqual(calls[4].clientId, calls[0].clientId, 'a new message has an id of its own');
});

test('a message given up on keeps its id when the owner sends it again', async () => {
  const error = Object.assign(new Error('0'), { status: 0 });
  const ids = [];
  let up = false;
  const deliver = createOutbox(async (path, opts) => {
    ids.push(opts.body.clientId);
    if (!up) throw error;
    return {};
  }, { giveUpMs: 5000 });
  const sent = assert.rejects(deliver('/m', { text: 'hi' }), { status: 0 });
  await pass(30000);
  await sent;
  up = true;
  await deliver('/m', { text: 'hi' });
  assert.equal(new Set(ids).size, 1);
});

/* ---------- a send outlives the page ---------- */

const disk = new Map();
globalThis.localStorage = storage(disk);
const pendingIds = () => [...disk.keys()].filter((k) => k.startsWith('aw.outbox/')).map((k) => k.slice(10));
const held = new Set(); // by the tabs that are alive
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: {
  async request(name, _options, work) {
    if (held.has(name)) return work(null);
    held.add(name);
    try { return await work({ name }); } finally { held.delete(name); }
  },
} } });
const draft = { key: 'c:1', text: 'hello', files: [] };
const never = () => new Promise(() => {});
const page = (api) => { // what a page does with the sends an earlier one left
  const seen = { sent: [], back: [] };
  const deliver = createOutbox(api);
  return { deliver, seen, resume: () => deliver.resume({ sent: (path) => seen.sent.push(path), back: (d, why) => seen.back.push([d.text, why]) }) };
};

test('a message whose page is reloaded in the middle of the send arrives once, under the same id', async () => {
  reachable = true;
  const got = [];
  page(async (_p, o) => { got.push(o.body.clientId); return never(); }).deliver('/api/conversations/1/messages', { text: 'hello' }, { draft });
  await settle();
  const other = page(async () => assert.fail('another tab is still sending it'));
  await other.resume();
  assert.deepEqual(other.seen, { sent: [], back: [] });
  assert.equal(pendingIds().length, 1, 'and its record stays');

  held.clear(); // the page is gone
  const next = page(async (_p, o) => { got.push(o.body.clientId); return { ok: true }; });
  await next.resume();
  assert.deepEqual(next.seen, { sent: ['/api/conversations/1/messages'], back: [] });
  assert.equal(new Set(got).size, 1, 'the server can tell it is the same one');
  assert.equal(disk.size, 0);
  await next.resume();
  assert.equal(got.length, 2, 'finished once');
});

test('one that is refused, or too old to send by itself, goes back to its draft unless it had arrived', async () => {
  const leave = async (text) => { page(never).deliver('/api/conversations/1/messages', { text }, { draft: { ...draft, text } }); await settle(); held.clear(); };
  await leave('refused');
  const a = page(async () => { throw Object.assign(new Error('已有回复'), { status: 409 }); });
  await a.resume();
  assert.deepEqual(a.seen.back, [['refused', '已有回复']]);

  await leave('old');
  const [id] = pendingIds();
  mock.timers.tick(2 * 60 * 60 * 1000);
  const asked = [];
  const b = page(async (path, o) => { asked.push([path, o?.method]); return { conversationId: null }; });
  await b.resume();
  assert.deepEqual([asked, b.seen], [[[`/api/conversations/sent?clientId=${id}`, undefined]], { sent: [], back: [['old', '']] }], 'nothing is sent hours later');

  await leave('old but there');
  const [id2] = pendingIds();
  assert.notEqual(id, id2);
  mock.timers.tick(2 * 60 * 60 * 1000);
  const c = page(async () => ({ conversationId: '1' }));
  await c.resume();
  assert.deepEqual([c.seen, disk.size], [{ sent: [], back: [] }, 0]);

  await leave('its chat is gone');
  mock.timers.tick(2 * 60 * 60 * 1000);
  const d = page(async () => { throw Object.assign(new Error('对话不存在'), { status: 404 }); });
  await d.resume();
  await d.resume();
  assert.deepEqual([d.seen.back.length, disk.size], [1, 0], 'given back once, not on every load');
});

test('time the device slept is not time it tried', async () => {
  let tries = 0;
  const { deliver } = page(async () => {
    tries += 1;
    if (tries > 1) return { ok: true };
    mock.timers.setTime(Date.now() + 16 * 60 * 1000); // locked in a pocket while it waited for the answer
    throw Object.assign(new Error('network'), { status: 0 });
  });
  const sent = deliver('/api/x', { text: 'a' });
  await pass(5000);
  assert.deepEqual([await sent, tries], [{ ok: true }, 2]);
});

test('a second tab finishing an item must not resurrect a stale image of the next one', async () => {
  disk.clear();
  held.clear();
  for (const text of ['one', 'two']) {
    page(never).deliver('/api/conversations', { text }, { draft: { ...draft, text } });
    await settle();
  }
  held.clear();
  const seen = [];
  const b = page(async (_, o) => { seen.push(o.body.text); return {}; });
  const a = page(async (_, o) => {
    seen.push(o.body.text);
    if (seen.length === 1) await b.resume();
    return {};
  });
  await a.resume();
  assert.equal(seen.length, 2);
  assert.equal(new Set(seen).size, 2);
});

test('without Web Locks a fresh orphan gets one deferred recovery without another page load', async () => {
  disk.clear();
  held.clear();
  const locks = navigator.locks;
  navigator.locks = undefined;
  try {
    page(never).deliver('/api/conversations', { text: 'waiting' }, { draft });
    await settle();
    const b = page(async () => ({}));
    await b.resume();
    await b.resume();
    assert.deepEqual(b.seen.sent, []);
    mock.timers.tick(5 * 60 * 1000 + 1);
    await settle();
    assert.deepEqual(b.seen.sent, ['/api/conversations']);
    assert.equal(disk.size, 0);
  } finally { navigator.locks = locks; }
});

test('a legacy follow-up is checked, never reposted to an unrelated turn', async () => {
  disk.clear();
  const legacy = { path: '/api/conversations/c1/followups', at: Date.now(), body: { text: 'hello' }, draft };
  disk.set('aw.outbox', JSON.stringify({ beforeUpgrade: legacy }));
  const offline = page(async () => { throw Object.assign(new Error('login'), { status: 401 }); });
  await offline.resume();
  assert.equal(disk.has('aw.outbox'), true);
  assert.deepEqual(offline.seen.back, []);
  const next = page(async (path, options) => {
    assert.equal(options, undefined);
    assert.equal(path, '/api/conversations/sent?clientId=beforeUpgrade');
    return { conversationId: null };
  });
  await next.resume();
  assert.deepEqual(next.seen.back, [['hello', '']]);
  assert.equal(disk.size, 0);
});
