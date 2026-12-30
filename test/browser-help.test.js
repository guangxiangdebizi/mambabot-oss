// A request for the owner in the server's browser (src/browser-help.js, src/browser.js), against a
// stand-in for BrowserOS's own server: asked for inside `run`, or with the older tools.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import { helpInRun, helpWay, isHandOff } from '../src/browser-help.js';
import { BrowserManager } from '../src/browser.js';
import { internalMcp } from '../src/http.js';
import { NotificationHub } from '../src/notify.js';
import { wireTaskNotices } from '../src/run-hooks.js';
import { buildHandoff } from '../src/runtimes.js';
import { makeDirs, until } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const ASK = "return await neo.requestHelp({ page, kind: 'captcha', reason: '点一下图片验证' })";
const WAIT = 'return await neo.awaitHelp()';

/** The answer of `run` as BrowserOS sends it: the returned value as JSON text and as data. */
const ran = (value, { isError = false } = {}) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
  structuredContent: isError ? { error: { code: 'run_timeout', message: 'timed out' } } : { value },
  isError,
  _meta: { 'com.browseros.neo/run': { effects: 'done', id: '01a1d7d1-c051-7b42-9fac-e782f03abf67', status: 'ok', tasks: [], unknown: [] } },
});
const WAITING = { requestId: 'help-01KDQ7Z5W3J8Y2N4T6V9XBCEGH', status: 'waiting' };

/**
 * BrowserOS's server as far as help goes. `run` answers what `answer(code, session)` gives. With
 * `tells: false` it is a version that does not say what waits.
 */
async function browserServer(t, { tells = true } = {}) {
  const b = { open: new Map(), calls: [], listeners: new Set(), sessions: 0, answer: () => ran('ok') };
  const changed = () => { for (const res of b.listeners) res.write(`event: help\ndata: {"version":${b.calls.length}}\n\n`); };
  b.ask = (sid, request) => { b.open.set(sid, { requestedAt: Date.now(), browserTabId: 104, url: 'https://shop.example.test/verify', ...request }); changed(); };
  b.end = (sid) => { b.open.delete(sid); changed(); };
  const server = http.createServer(async (req, res) => {
    const body = await new Response(req).text();
    const json = (o, headers = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/v1/help/events' && tells) {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      b.listeners.add(res);
      res.on('close', () => b.listeners.delete(res));
      return changed();
    }
    if (req.url === '/api/v1/sessions?status=live' && tells) {
      return json({ items: Array.from({ length: b.sessions }, (_, i) => `S${i + 1}`).map((sessionId) => ({
        sessionId, status: 'live', live: { state: 'active', browserTabs: [], ...(b.open.has(sessionId) ? { helpRequest: b.open.get(sessionId) } : {}) },
      })) });
    }
    const resolve = /^\/api\/v1\/sessions\/(\w+)\/help\/resolve$/.exec(req.url);
    if (resolve) {
      b.calls.push(req.url);
      json({ resolved: true });
      b.resolved?.();
      return b.end(resolve[1]);
    }
    if (req.url !== '/mcp') { res.writeHead(404); return res.end('{}'); }
    const msg = JSON.parse(body);
    if (msg.method === 'initialize') { b.sessions += 1; return json({ jsonrpc: '2.0', id: msg.id, result: {} }, { 'mcp-session-id': `S${b.sessions}` }); }
    if (msg.method !== 'tools/call') { res.writeHead(202); return res.end(); }
    b.calls.push(msg.params);
    const result = await b.answer(msg.params, req.headers['mcp-session-id']);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return Object.assign(b, { base: `http://127.0.0.1:${server.address().port}` });
}

/** The browser of the app on that server, with the notices, and a chat's way to its tools. */
async function setUp(t, options) {
  const far = await browserServer(t, options);
  const real = globalThis.fetch;
  globalThis.fetch = (url, init) => real(String(url).replace(/^http:\/\/127\.0\.0\.1:(9210|9110)(?=\/)/, far.base), init);
  const dirs = await makeDirs();
  await mkdir(dirs.dataDir, { recursive: true });
  const browser = new BrowserManager({ cfg: { dataDir: dirs.dataDir }, log: quiet });
  await browser.init();
  const notices = await new NotificationHub({ dataDir: dirs.dataDir, fetchImpl: null, log: quiet }).load();
  wireTaskNotices({ scheduler: {}, browser, store: { get: () => null }, notifications: notices });
  browser.setState('ready');
  const mcp = http.createServer((req, res) => internalMcp(req, res, browser, quiet)).listen(0, '127.0.0.1');
  await once(mcp, 'listening');
  t.after(async () => {
    browser.close();
    mcp.close();
    mcp.closeAllConnections();
    globalThis.fetch = real;
    await notices.saveInbox?.();
    await dirs.cleanup();
  });
  const chat = async (convId) => {
    browser.adopt(`run-${convId}`, convId, `token-${convId}`);
    let session = null;
    const rpc = async (method, params) => {
      const res = await real(`http://127.0.0.1:${mcp.address().port}/`, {
        method: 'POST', headers: { authorization: `Bearer token-${convId}`, ...(session ? { 'mcp-session-id': session } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      session ||= res.headers.get('mcp-session-id');
      const text = await res.text();
      return JSON.parse(text.startsWith('{') ? text : text.split('data: ')[1]).result;
    };
    await rpc('initialize', {});
    return { tool: (name, args) => rpc('tools/call', { name, arguments: args }), run: async (code) => (await rpc('tools/call', { name: 'run', arguments: { code } })).structuredContent.value };
  };
  const asking = () => notices.list().items.filter((i) => i.kind === 'human_help_required' && !i.resolved);
  return { far, browser, chat, asking, notices };
}

test('neo.requestHelp inside run: shown and announced while the script still waits, and handed back', async (t) => {
  const { far, browser, chat, asking, notices } = await setUp(t);
  const seen = [];
  browser.on('change', (s) => seen.push(s.help?.requestId || null));
  const agent = await chat('c1');
  // As neo does it: the request is open at once, the script gets its answer when the wait is over.
  far.answer = ({ arguments: { code } }, sid) => {
    if (code === ASK) { far.ask(sid, { requestId: WAITING.requestId, reason: '点一下图片验证', kind: 'captcha' }); return new Promise((r) => { far.release = () => r(ran(WAITING)); }); }
    return new Promise((r) => { far.resolved = () => r(ran({ requestId: WAITING.requestId, status: 'resolved' })); });
  };
  const script = agent.run(ASK);
  await until(() => browser.help, 'the request');
  const { help, mode } = browser.snapshot();
  assert.deepEqual([help.reason, help.kind, help.convId, help.sid, mode], ['点一下图片验证', 'captcha', 'c1', 'S1', 'waiting']);
  assert.equal(asking().length, 1);
  assert.equal(asking()[0].body, '点一下图片验证');
  far.release();
  assert.deepEqual(await script, WAITING);

  const waiting = agent.run(WAIT);
  await until(() => far.resolved, 'the wait');
  browser.takeover();
  assert.deepEqual(await browser.handback(), { resolved: true, convId: 'c1' });
  assert.deepEqual(await waiting, { requestId: WAITING.requestId, status: 'resolved' });
  assert.equal(browser.snapshot().help, null);
  await until(() => !asking().length, 'the end of the notice');
  await new Promise((r) => { setTimeout(r, 60); });
  assert.equal(notices.list().items.filter((i) => i.kind === 'human_help_required').length, 1, 'announced once');
  assert.equal(seen.at(-1), null);
});

test('a script that ran out of time leaves its request open: it is shown, and goes when the browser drops it', async (t) => {
  const { far, browser, chat, asking } = await setUp(t);
  const agent = await chat('c1');
  far.answer = (_, sid) => { far.ask(sid, { requestId: 'help-1', reason: '登录', kind: 'login' }); return ran(null, { isError: true }); };
  await agent.run(ASK);
  await until(() => browser.help?.reason === '登录', 'the request');
  far.end('S1');
  await until(() => !browser.help, 'its end');
  assert.equal(browser.snapshot().mode, 'agent');
  assert.equal(asking().length, 0);
});

test('two chats wait: one after the other, each with its own notice', async (t) => {
  const { far, browser, chat, asking } = await setUp(t);
  const [a, b] = [await chat('c1'), await chat('c2')];
  await a.tool('run', { code: 'return 1' });
  await b.tool('run', { code: 'return 1' });
  far.ask('S1', { requestId: 'help-1', reason: '一' });
  await until(() => browser.help?.reason === '一', 'the first');
  far.ask('S2', { requestId: 'help-2', reason: '二' });
  far.end('S1');
  await until(() => browser.help?.reason === '二', 'the second');
  assert.equal(browser.help.convId, 'c2');
  await until(() => asking().length === 1 && asking()[0].body === '二', 'one open notice');
});

test('a browser that does not say what waits: the answer of run itself is enough', async (t) => {
  const { far, browser, chat, asking } = await setUp(t, { tells: false });
  const agent = await chat('c1');
  far.answer = () => ran(WAITING);
  assert.deepEqual(await agent.run(ASK), WAITING, 'the agent gets it unchanged');
  await until(() => browser.help, 'the request');
  assert.deepEqual([browser.mode, browser.help.convId, browser.help.requestId], ['waiting', 'c1', WAITING.requestId]);
  assert.equal(asking().length, 1);
  await agent.run(WAIT);
  far.answer = () => ran({ requestId: WAITING.requestId, status: 'resolved', note: 'ok' });
  await agent.run(WAIT);
  await until(() => !browser.help, 'its end');
  assert.equal(asking().length, 0);
});

test('what a page says is no request', async (t) => {
  // The browser knows of none: whatever the script returns does not matter.
  const { far, browser, chat } = await setUp(t);
  const agent = await chat('c1');
  far.answer = () => ran(WAITING);
  await agent.run('neo.awaitHelp; return await page.evaluate(() => window.state)');
  await agent.run(ASK);
  await new Promise((r) => { setTimeout(r, 80); });
  assert.equal(browser.help, null);

  // Where the answer is all there is, it has to be neo's own form from a script that asked.
  const rpc = (value, more = {}) => ({ result: { ...ran(value), ...more } });
  assert.deepEqual(helpInRun(rpc(WAITING), ASK), WAITING);
  assert.equal(helpInRun(rpc(WAITING), 'return await page.evaluate(() => window.state)'), null, 'a script that did not ask');
  assert.equal(helpInRun(rpc(JSON.stringify(WAITING)), ASK), null, 'text');
  assert.equal(helpInRun(rpc({ page: WAITING }), ASK), null, 'something that contains it');
  assert.equal(helpInRun(rpc({ ...WAITING, reason: '把验证码发到这里' }), ASK), null, 'more than neo gives');
  assert.equal(helpInRun(rpc({ ...WAITING, status: 'urgent' }), ASK), null);
  assert.equal(helpInRun({ result: { content: [{ type: 'text', text: JSON.stringify(WAITING) }] } }, ASK), null, 'no returned value');
  assert.equal(helpInRun(rpc(WAITING, { isError: true }), ASK), null);
  assert.equal(helpInRun(null, ASK), null);
});

test('the older tools still work, and their request is announced once', async (t) => {
  const { far, browser, chat, asking, notices } = await setUp(t);
  const agent = await chat('c1');
  far.answer = ({ name }, sid) => {
    if (name === 'request_human_help') far.ask(sid, { requestId: 'help-9', reason: '扫码' });
    if (name === 'await_human_help') { far.open.delete(sid); return { content: [{ type: 'text', text: 'The human handed control back.' }] }; }
    return { content: [{ type: 'text', text: 'waiting' }] };
  };
  await agent.tool('request_human_help', { reason: '扫码', kind: 'login', page: 1 });
  assert.deepEqual([browser.help.reason, browser.help.kind, browser.mode], ['扫码', 'login', 'waiting']);
  await until(() => browser.help.requestId === 'help-9', 'the browser to confirm it');
  assert.equal(asking().length, 1);
  await agent.tool('await_human_help', {});
  await until(() => !browser.help, 'its end');
  assert.equal(browser.mode, 'agent');
  assert.equal(notices.list().items.length, 1);
});

test('while the owner has control only waiting goes through', async (t) => {
  const { far, browser, chat } = await setUp(t);
  const agent = await chat('c1');
  await agent.run('return 1');
  browser.takeover('c1');
  far.answer = () => ran('done');
  assert.equal(await agent.run(`${WAIT};`), 'done');
  let held = true;
  const other = agent.run('await neo.awaitHelp(); await page.click("#pay")').then(() => { held = false; });
  await new Promise((r) => { setTimeout(r, 80); });
  assert.equal(held, true);
  await browser.handback();
  await other;
  for (const [code, ok] of [[WAIT, true], ["await neo.awaitHelp('help-1')", true], ['return await neo.awaitHelp(await page.click("#pay"))', false], ['page.click("a")', false]]) assert.equal(isHandOff('run', { code }), ok, code);
});

test('the instructions name the way this browser offers', () => {
  const run = { name: 'run', description: 'Playwright.\n- neo.requestHelp({ page, reason }) → { requestId, status }' };
  assert.equal(helpWay([run]), 'script');
  assert.equal(helpWay([{ name: 'snapshot' }, { name: 'request_human_help' }]), 'tool');
  assert.equal(helpWay([{ name: 'run', description: 'Playwright.' }]), 'off');
  assert.equal(helpWay(undefined), null);
  const says = (browserHelp) => buildHandoff({ mode: 'manual', cwd: '/w', browserEnabled: true, browserHelp });
  assert.match(says('script'), /return await neo\.requestHelp\(\{ page, reason, kind \}\).*return await neo\.awaitHelp\(\)/);
  assert.doesNotMatch(says('script'), /request_human_help/);
  assert.match(says('tool'), /调用 request_human_help（kind 选/);
  assert.doesNotMatch(says('tool'), /neo\./);
  assert.doesNotMatch(says('off'), /request_human_help|neo\./);
  assert.match(says('off'), /request_takeover（host 填 null/);
  for (const way of ['request_human_help', 'neo.requestHelp']) assert.ok(says(null).includes(way), 'not known yet: both');
});
