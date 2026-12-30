// The owner's screen of a takeover (public/takeover.js) when no picture comes: what it says, and
// what the owner can do. Pictures, taps and layout are checked in Chromium (scripts/e2e-takeover.mjs).
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeDocument, tick } from './fake-dom.js';

fakeDocument();
document.body = document.createElement('body');
const byId = (node, id) => node.children.map((n) => (n.id === id ? n : byId(n, id))).find(Boolean) || null;
document.getElementById = (id) => byId(document.body, id);
globalThis.window = { addEventListener() {} };
globalThis.location = { protocol: 'https:', host: 'example.test' };
let kept = {};
globalThis.localStorage = { getItem: (k) => kept[k] ?? null, setItem: (k, v) => { kept[k] = String(v); } };
let stream;
globalThis.EventSource = class {
  constructor() { this.on = {}; stream = this; }
  addEventListener(type, fn) { this.on[type] = fn; }
  close() {}
};
const sockets = [];
globalThis.WebSocket = class {
  constructor(url) { this.url = url; this.readyState = 1; sockets.push(this); }
  send() {}
  close() { this.readyState = 3; }
  /** What the server says, and then its hanging up. */
  hear(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  end() { this.readyState = 3; this.onclose?.(); }
};
const later = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => { const t = later(fn, Math.min(ms, 5), ...a); t.unref(); return t; };

const { startTakeover, stopTakeover } = await import('../public/takeover.js');
let toasts; let calls; let answer;
const item = (id, more = {}) => ({ id, host: 'pc', kind: 'login', reason: '登录', state: 'waiting', url: 'https://example.test/login?x=1', title: 'Sign in', ...more });
const items = (...list) => stream.on.message({ data: JSON.stringify({ items: list }) });
const screen = () => document.body.querySelector('.tk');
const trouble = () => screen().querySelector('.tk-trouble');
const press = async (text) => {
  const b = screen().querySelectorAll('button').find((x) => x.textContent === text);
  assert.ok(b, `a button ${text}`);
  await b.click();
  await tick();
};
let n = 0;
/** Opens the screen of a new request and lets its first picture fail. */
const failed = async () => {
  const id = `r${n += 1}`;
  items(item(id));
  const ws = sockets.at(-1);
  assert.ok(ws.url.endsWith(`/api/takeover/${id}/ws`));
  ws.hear({ t: 'failed', message: '没有拿到画面，停在「等第一张画面」这一步' });
  ws.end();
  return id;
};

beforeEach(() => {
  stopTakeover();
  kept = {};
  [toasts, calls, answer] = [[], [], async () => ({})];
  startTakeover({ toast: (t) => toasts.push(t), isAuthed: () => true, api: (path, options) => { calls.push([path, options?.method || 'GET', options?.body]); return answer(path, options); } });
});

test('no picture: the reason in place of the picture, not a closed page, and no silent trying on', async () => {
  await failed();
  assert.equal(trouble().hidden, false);
  assert.equal(screen().querySelector('.tk-stage').hidden, true);
  assert.match(trouble().textContent, /暂时没有画面.*停在「等第一张画面」这一步/);
  assert.deepEqual(trouble().querySelectorAll('button').map((b) => b.textContent), ['重试取画面', '重新选页']);
  assert.deepEqual(toasts, []);
  assert.equal(screen().hidden, false, 'it does not fall back to the chat');
  const opened = sockets.length;
  await new Promise((r) => { later(r, 40); });
  assert.equal(sockets.length, opened, 'the owner decides');
});

test('trying again asks for pictures anew; a broken line still reconnects by itself', async () => {
  const id = await failed();
  const opened = sockets.length;
  await press('重试取画面');
  assert.equal(sockets.length, opened + 1);
  assert.ok(sockets.at(-1).url.includes(id));
  assert.equal(trouble().hidden, true);
  assert.equal(screen().querySelector('.tk-stage').hidden, false);
  sockets.at(-1).end();
  await new Promise((r) => { later(r, 40); });
  assert.equal(sockets.length, opened + 2);
});

test('another page: the list, the choice, and its pictures', async () => {
  const id = await failed();
  answer = async (path, { method } = {}) => (method === 'POST' ? { item: item(id) } : { pages: [
    { key: '9792:A', title: 'Sign in', url: 'https://example.test/login?token=1', browser: 'electron', current: true },
    { key: '9792:B', title: '', url: 'https://example.test/two', browser: 'electron' },
  ] });
  await press('重新选页');
  assert.deepEqual(trouble().querySelectorAll('.tk-page').map((r) => r.children.map((x) => x.textContent)),
    [['Sign in', 'electron · example.test/login'], ['example.test/two', 'electron · example.test/two']]);
  const opened = sockets.length;
  await trouble().querySelectorAll('.tk-page')[1].click();
  await tick();
  assert.deepEqual(calls.at(-1), [`/api/takeover/${id}/pages`, 'POST', { key: '9792:B' }]);
  assert.equal(sockets.length, opened + 1);
  assert.equal(trouble().hidden, true);
});

test('another page: a computer that cannot be reached says so and leads back', async () => {
  await failed();
  answer = async () => { throw new Error('连不上「pc」'); };
  await press('重新选页');
  assert.match(trouble().textContent, /连不上「pc」/);
  await press('返回');
  assert.match(trouble().textContent, /停在「等第一张画面」/);
});

test('giving up from there ends the request', async () => {
  const id = await failed();
  await press('取消');
  assert.deepEqual(calls.at(-1), [`/api/takeover/${id}/cancel`, 'POST', {}]);
  assert.equal(screen().hidden, true);
});

test('a closed page is said to be closed; a replaced request gives its place to the new one', async () => {
  const id = await failed();
  kept['mb.takeover.auto'] = '0'; // the owner turned the opening by itself off
  const next = item(`r${n += 1}`, { url: 'https://example.test/again' });
  items(item(id, { state: 'replaced' }), next);
  assert.deepEqual(toasts, []);
  assert.equal(screen().hidden, false);
  assert.match(screen().querySelector('.tk-sub').textContent, /example\.test\/again/);
  items({ ...next, state: 'lost' });
  assert.deepEqual(toasts, ['浏览器页面已关闭']);
  assert.equal(screen().hidden, true);
});
