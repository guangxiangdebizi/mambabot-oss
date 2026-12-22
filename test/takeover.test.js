import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeDirs, startApp, login, request } from './helpers.js';
import { FrameParser, acceptUpgrade, encodeFrame } from '../src/ws.js';
import { parsePorts, Tunnels } from '../src/takeover-tunnel.js';
import { isSafeTaskTool } from '../src/task-tool-policy.js';

let dirs; let ctx; let cookie; let browser;
const until = async (ok, ms = 4000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A browser with one page, as its debugging port shows it. */
async function fakeBrowser() {
  const calls = [];
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    res.end(JSON.stringify([{ type: 'page', id: 'P1', url: 'https://example.test/login?x=1', title: 'Sign in' }]));
  });
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    acceptUpgrade(req, socket);
    const say = (obj) => socket.write(encodeFrame(Buffer.from(JSON.stringify(obj)), 1));
    const frame = (n) => say({ method: 'Page.screencastFrame', params: { sessionId: n, data: Buffer.from(`frame${n}`).toString('base64'), metadata: { deviceWidth: 800, deviceHeight: 600 } } });
    const parser = new FrameParser((opcode, payload) => {
      if (opcode !== 1) return;
      const m = JSON.parse(payload.toString());
      calls.push(m);
      const result = m.method === 'Page.getLayoutMetrics' ? { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } }
        : m.method === 'Page.captureScreenshot' ? { data: Buffer.from('frame0').toString('base64') } : {};
      say({ id: m.id, result });
      if (m.method === 'Page.startScreencast') for (let i = 1; i <= 5; i += 1) frame(i);
    });
    socket.on('data', (c) => parser.push(c));
    socket.on('error', () => {});
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, calls, close: () => { for (const s of sockets) s.destroy(); server.close(); } };
}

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
  browser = await fakeBrowser();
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

test('takeover: debugging ports come from browser command lines, forwarded over one connection', async () => {
  assert.deepEqual(parsePorts('msedge.exe --remote-debugging-port=54634 about:blank\nchrome --type=renderer --remote-debugging-port=1111\nchrome --remote-debugging-port=54634\nnode x'), [54634]);
  const spawned = [];
  const tunnels = new Tunnels({
    ssh: { bin: 'ssh', prefixArgs: [] },
    spawnImpl: (bin, args) => { spawned.push(args); return { on() {}, kill() {} }; },
    fetchImpl: async () => new Response('[]'),
  });
  const { ports } = await tunnels.open('pc', [9222, 9333]);
  assert.equal(ports.size, 2);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].filter((a) => a === '-L').length, 2);
  assert.ok(spawned[0].includes('-N'));
});

test('takeover: the tools run without a separate approval, only under this server\'s name', () => {
  assert.ok(isSafeTaskTool('mcp__assistant-tasks__request_takeover'));
  assert.ok(!isSafeTaskTool('mcp__other__request_takeover'));
});
