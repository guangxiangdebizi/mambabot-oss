import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeDirs, startApp, login, request } from './helpers.js';
import { fakeDevtools } from './fake-devtools.js';
import { isSafeTaskTool } from '../src/task-tool-policy.js';

let dirs; let ctx; let cookie; let browser;
const until = async (ok, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

function viewer(id, headers) {
  const ws = new WebSocket(`ws://127.0.0.1:${ctx.port}/api/takeover/${id}/ws`, { headers });
  const got = { frames: [], texts: [], closed: false, ws };
  ws.binaryType = 'arraybuffer';
  ws.onmessage = (e) => { if (typeof e.data === 'string') got.texts.push(JSON.parse(e.data)); else got.frames.push(Buffer.from(e.data).toString()); };
  ws.onclose = () => { got.closed = true; };
  ws.onerror = () => { got.closed = true; };
  return got;
}

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
  browser = await fakeDevtools();
});
after(async () => {
  browser.close();
  await ctx.app.close();
  await dirs.cleanup();
});

test('takeover: request, live pictures with flow control, the owner\'s taps, done', async () => {
  const hub = ctx.app.taskMcp.takeover;
  const made = await hub.toolCall('request_takeover', { host: null, port: browser.port, url_contains: 'example.test', reason: '过一下验证', kind: 'captcha' });
  assert.equal(made.status, 'waiting');
  const list = await request(ctx.port, 'GET', '/api/takeover', { cookie });
  assert.equal(list.json.items[0].reason, '过一下验证');
  // Asking again for the same page is the same request.
  assert.equal((await hub.toolCall('request_takeover', { host: null, port: browser.port, url_contains: 'example.test', reason: 'again' })).id, made.id);

  const origin = `http://127.0.0.1:${ctx.port}`;
  const screen = viewer(made.id, { Cookie: cookie, Origin: origin });
  await until(() => screen.frames.length >= 2);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(screen.frames.length, 2, 'unacknowledged pictures are capped');
  assert.deepEqual(screen.texts[0], { t: 'meta', width: 800, height: 600 });
  screen.ws.send(JSON.stringify({ t: 'ack' }));
  await until(() => screen.frames.length === 3);
  assert.equal(screen.frames[2], 'frame5', 'only the newest picture is sent on');

  for (const msg of [{ t: 'down', x: 0.5, y: 0.25 }, { t: 'up', x: 0.5, y: 0.25 }, { t: 'text', text: 'abc' }, { t: 'key', key: 'Enter' }, { t: 'key', key: 'F12' }]) screen.ws.send(JSON.stringify(msg));
  await until(() => browser.calls.filter((c) => c.method.startsWith('Input.')).length >= 6);
  const inputs = browser.calls.filter((c) => c.method.startsWith('Input.'));
  const pressed = inputs.find((c) => c.params.type === 'mousePressed').params;
  assert.deepEqual([pressed.x, pressed.y], [400, 150]);
  assert.equal(inputs.find((c) => c.method === 'Input.insertText').params.text, 'abc');
  assert.equal(inputs.filter((c) => c.method === 'Input.dispatchKeyEvent').length, 2, 'unknown keys are dropped');

  const waiting = hub.toolCall('await_takeover', { id: made.id, timeout_seconds: 10 });
  const done = await request(ctx.port, 'POST', `/api/takeover/${made.id}/done`, { cookie, body: {} });
  assert.equal(done.status, 200);
  assert.equal((await waiting).status, 'resolved');
  await until(() => screen.closed);
  assert.equal(screen.texts.at(-1).state, 'resolved');
});

test('takeover: a screen needs a signed-in owner from this site', async () => {
  const hub = ctx.app.taskMcp.takeover;
  const made = await hub.request({ port: browser.port, urlContains: 'example.test', reason: 'x' });
  for (const headers of [{ Origin: `http://127.0.0.1:${ctx.port}` }, { Cookie: cookie, Origin: 'https://evil.test' }]) {
    const screen = viewer(made.id, headers);
    await until(() => screen.closed);
    assert.equal(screen.frames.length, 0);
  }
  assert.equal((await request(ctx.port, 'GET', '/api/takeover')).status, 401);
  await assert.rejects(hub.request({ host: 'not-connected', urlContains: 'x', reason: 'x' }), /没有接入/);
  hub.finish(made.id, 'cancelled');
});

/* ---------- when there is no picture ---------- */

const QUICK = { command: 500, shot: 80, first: 400 };
/** A browser of its own for a test, asked for through the assistant's tool. */
async function asked(t, { ports = 1, ...args } = {}) {
  const hub = ctx.app.taskMcp.takeover;
  hub.limits = QUICK;
  const own = await fakeDevtools({ ports });
  const call = (more = {}) => hub.toolCall('request_takeover', { host: null, port: own.port, url_contains: 'example.test', reason: '登录', kind: 'login', ...args, ...more });
  t.after(() => { hub.close(); hub.limits = undefined; own.close(); });
  const screen = (id) => viewer(id, { Cookie: cookie, Origin: `http://127.0.0.1:${ctx.port}` });
  return { hub, own, call, screen, item: (id) => hub.items.get(id), wait: (id) => hub.toolCall('await_takeover', { id, timeout_seconds: 5 }) };
}
const notices = () => ctx.app.notifications.list().items.filter((n) => n.kind === 'takeover');

test('no answer to the still picture: the pushed ones are shown all the same', async (t) => {
  const { own, call, screen } = await asked(t);
  own.mute.add('Page.captureScreenshot');
  const { id } = await call();
  const s = screen(id);
  await until(() => s.frames.length === 2);
  assert.equal(s.frames[0], 'frame1');
  assert.equal(s.closed, false);
  s.ws.close();
});

test('no picture at all: the owner is told where it stopped, nothing is left behind, and trying again works', async (t) => {
  const { hub, own, call, screen, item } = await asked(t);
  own.mute.add('Page.captureScreenshot');
  own.still = true;
  const { id } = await call();
  const first = screen(id);
  await until(() => first.closed);
  assert.deepEqual(first.texts.map((m) => m.t), ['failed'], 'not the end of the request, and not a closed page');
  assert.match(first.texts[0].message, /停在「等第一张画面」这一步/);
  assert.equal(first.frames.length, 0);
  assert.equal(item(id).viewers.size, 0);
  assert.equal(item(id).link.page.casting, false);
  assert.equal(own.did('Page.stopScreencast'), 1);
  // The page shows it in its list, and the assistant hears of it while it waits.
  assert.match((await request(ctx.port, 'GET', '/api/takeover', { cookie })).json.items.find((i) => i.id === id).problem, /没有拿到画面/);
  const heard = hub.toolCall('await_takeover', { id, timeout_seconds: 5 });
  hub.items.get(id).waiters.forEach((done) => done());
  assert.deepEqual(await heard, { id, status: 'waiting', url: 'https://example.test/login?x=1', screen: 'failed', problem: first.texts[0].message });

  // The browser itself is gone: said in words for the owner, who has no `port` to pass.
  hub.tunnels.reach = async () => { throw Object.assign(new Error('用 port 指定'), { noBrowser: true }); };
  const nobody = screen(id);
  await until(() => nobody.closed);
  assert.match(nobody.texts.at(-1).message, /看看那台电脑上的浏览器是不是还开着/);
  assert.match((await request(ctx.port, 'GET', `/api/takeover/${id}/pages`, { cookie })).json.error, /是不是还开着/);
  delete hub.tunnels.reach;

  own.still = false;
  own.mute.clear();
  const again = screen(id);
  await until(() => again.frames.length === 2);
  assert.equal(item(id).problem, null);
  assert.equal(item(id).viewers.size, 1, 'only the screen that is there');
  again.ws.close();
  await until(() => item(id).viewers.size === 0);
  assert.equal(item(id).link.page.casting, false, 'pictures stop with the last screen');
});

test('a step without an answer is named, and a second screen is told too', async (t) => {
  const { own, call, screen, item } = await asked(t);
  own.mute.add('Page.bringToFront');
  const { id } = await call();
  const both = [screen(id), screen(id)];
  await until(() => both.every((s) => s.closed));
  for (const s of both) assert.match(s.texts.at(-1).message, /停在「把标签页切到前台」这一步：浏览器没有回应/);
  assert.equal(item(id).viewers.size, 0);
});

test('page closed is said only when it is; a connection that broke can be made again', async (t) => {
  const { own, call, screen, item, wait } = await asked(t);
  const { id } = await call();
  const s = screen(id);
  await until(() => s.frames.length === 2);
  own.hangUp(); // the page is still on the browser's list
  await until(() => s.closed);
  assert.deepEqual(s.texts.at(-1), { t: 'failed', message: '和浏览器的连接断了' });
  assert.equal(item(id).state, 'waiting');
  const again = screen(id);
  await until(() => again.frames.length === 2);

  own.pages = [];
  own.hangUp();
  await until(() => again.closed);
  assert.deepEqual(again.texts.at(-1), { t: 'end', state: 'lost' });
  assert.deepEqual(await wait(id), { id, status: 'lost' });
});

test('asking again: a request that works is reused and says so, one that failed is replaced and announced', async (t) => {
  const { own, call, screen, item, wait } = await asked(t);
  const before = notices().length;
  const first = await call();
  assert.deepEqual([first.reused, first.notified], [false, true]);
  const same = await call();
  assert.deepEqual([same.id, same.reused, same.notified], [first.id, true, false]);
  assert.match(same.next, /没有重新提醒/);
  assert.equal(notices().length, before + 1);

  own.mute.add('Page.enable');
  const s = screen(first.id);
  await until(() => s.closed);
  // Port and page are looked up first: as long as they are not found, the old request stays.
  const { pages } = own;
  own.pages = [];
  await assert.rejects(call(), /没有找到网址包含「example\.test」的标签页。查过：浏览器（端口 \d+）/);
  assert.equal(item(first.id).state, 'waiting');
  own.pages = pages;
  own.mute.clear();
  const waiting = wait(first.id);
  const next = await call();
  assert.notEqual(next.id, first.id);
  assert.deepEqual([next.reused, next.notified, next.replaces], [false, true, first.id]);
  assert.deepEqual(await waiting, { id: first.id, status: 'replaced', replaced_by: next.id });
  assert.equal(notices().length, before + 2);
  assert.ok(notices().find((n) => n.subject === `takeover:${first.id}`).resolved, 'the notice of the old one is over');

  const reopened = await call({ restart: true });
  assert.deepEqual([reopened.reused, reopened.replaces], [false, next.id], 'the owner asked for a new start');
  assert.deepEqual([...ctx.app.taskMcp.takeover.items.values()].filter((i) => i.state === 'waiting').map((i) => i.id), [reopened.id]);
});

test('another page for the same request: each page once, and the pictures come from the chosen one', async (t) => {
  const { hub, own, call, screen, item } = await asked(t, { ports: 2 });
  own.pages.push({ type: 'page', id: 'P2', url: 'https://example.test/two', title: 'Two' }, { type: 'page', id: 'X', url: 'chrome://settings/', title: 'Settings' });
  const { id } = await call();
  hub.tunnels.discover = async () => [{ pid: 7, name: 'electron', ports: own.ports }];
  t.after(() => { delete hub.tunnels.discover; });
  const { pages } = (await request(ctx.port, 'GET', `/api/takeover/${id}/pages`, { cookie })).json;
  assert.deepEqual(pages.map((p) => [p.title, p.browser, p.current]), [['Sign in', 'electron', true], ['Two', 'electron', false]]);
  const chosen = await request(ctx.port, 'POST', `/api/takeover/${id}/pages`, { cookie, body: { key: pages[1].key } });
  assert.equal(chosen.json.item.url, 'https://example.test/two');
  const s = screen(id);
  await until(() => s.frames.length === 2);
  assert.equal(own.calls.findLast((c) => c.method === 'Page.startScreencast').page, 'P2');
  assert.equal((await request(ctx.port, 'POST', `/api/takeover/${id}/pages`, { cookie, body: { key: 'made-up' } })).status, 409);
  assert.equal((await request(ctx.port, 'GET', `/api/takeover/${id}/pages`)).status, 401);
  assert.equal((await call()).id, id, 'still the answer to what the assistant asked for');
});

test('takeover: the tools run without a separate approval, only under this server\'s name', () => {
  assert.ok(isSafeTaskTool('mcp__assistant-tasks__request_takeover'));
  assert.ok(!isSafeTaskTool('mcp__other__request_takeover'));
});
