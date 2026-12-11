import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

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
