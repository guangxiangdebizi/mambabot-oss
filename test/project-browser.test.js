import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanBrowser, scan } from '../src/browser-scan.js';
import { ProjectBrowsers } from '../src/project-browser.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

/** A browser with an MCP server, like Waymark's: sessions, SSE answers, one tool. */
function fakeBrowser(name = 'waymark') {
  const calls = [];
  const sessions = new Set();
  const server = http.createServer(async (req, res) => {
    // As Waymark does: a loopback service answers only under its own address.
    if (req.headers.host !== `127.0.0.1:${server.address().port}`) { res.writeHead(403); res.end('{"error":"Unexpected Host"}'); return; }
    let body = '';
    for await (const c of req) body += c;
    if (req.url !== '/mcp') { res.writeHead(404); res.end(); return; }
    if (req.method === 'DELETE') { sessions.delete(req.headers['mcp-session-id']); res.writeHead(req.headers['mcp-session-id'] ? 200 : 400); res.end(); return; }
    const msg = JSON.parse(body);
    const answer = (result, headers = {}) => { res.writeHead(200, { 'content-type': 'text/event-stream', ...headers }); res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n\n`); };
    if (msg.method === 'initialize') {
      const id = `s${sessions.size + 1}-${Date.now()}`;
      sessions.add(id);
      answer({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name, version: '0.30.0' } }, { 'mcp-session-id': id });
    } else if (!sessions.has(req.headers['mcp-session-id'])) { res.writeHead(404); res.end(); } else if (msg.method === 'tools/list') answer({ tools: [{ name: 'navigate', inputSchema: { type: 'object' } }] });
    else { calls.push(msg.params); answer({ content: [{ type: 'text', text: `OPENED ${msg.params.arguments.url}` }] }); }
  });
  return new Promise((resolve) => { server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, calls, sessions, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })); });
}
const freePort = () => new Promise((r) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => r(port)); }); });
/** fake-codex reads one server per `-c` or JSON; these replies speak the fake CLIs' `mcp:` prompts. */
const parseJson = (res) => JSON.parse(res.body.includes('data:') ? res.body.split('data:')[1] : res.body);

test('a browser is found by what answers, not by a port list', async (t) => {
  const b = await fakeBrowser();
  t.after(b.close);
  const other = http.createServer((req, res) => { res.end('{}'); });
  await new Promise((r) => { other.listen(0, '127.0.0.1', r); });
  t.after(() => other.close());
  assert.deepEqual(await scan({ only: b.port }), [{ port: b.port, name: 'waymark', title: '', version: '0.30.0' }]);
  assert.equal(b.sessions.size, 0, 'the session used to look is closed again');
  assert.deepEqual(await scan({ only: other.address().port }), []);
  assert.deepEqual(cleanBrowser({ host: 'pc', port: '9541', name: 'waymark<x>' }), { host: 'pc', port: 9541, name: 'waymarkx' });
  assert.equal(cleanBrowser(null), null);
  assert.throws(() => cleanBrowser({ host: '-oProxyCommand=x', port: 1 }), { status: 400 });
  assert.throws(() => cleanBrowser({ port: 0 }), { status: 400 });
});

async function app(t, provider = 'claude') {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const codexHome = join(dirs.root, 'codex-home');
  await mkdir(codexHome);
  const ctx = await startApp(dirs, {
    port: await freePort(),
    ...(provider === 'codex' ? { codexBin: process.execPath, codexPrefixArgs: [fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))], codexHome } : {}),
  });
  t.after(() => ctx.app.close());
  const cookie = await login(ctx.port, ctx.password);
  const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
  if (provider === 'codex') assert.equal((await api('PUT', '/api/prefs', { provider })).status, 200);
  const project = (await api('POST', '/api/projects', { name: 'shop' })).json.project;
  const conv = (await api('POST', '/api/conversations', { projectId: project.id })).json.conversation.id;
  let parentId = null;
  const say = async (text) => {
    const sent = await api('POST', `/api/conversations/${conv}/messages`, { text, parentId });
    assert.equal(sent.status, 201, sent.text);
    const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
    parentId = sent.json.assistantMessage.id;
    const saved = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((m) => m.id === parentId);
    return { text: textOf(events).replace(/ FILE:.*$/s, ''), status: finalStatus(events), saved, events };
  };
  const choose = (browser) => api('PUT', `/api/projects/${project.id}/config`, { browser });
  return { ctx, api, project, say, choose };
}

for (const provider of ['claude', 'codex']) {
  test(`${provider}: chats of a project use its browser, and learn when it is not there (mambabot-oss #38)`, async (t) => {
    const b = await fakeBrowser();
    let open = true;
    t.after(() => open && b.close());
    const { api, project, say, choose } = await app(t, provider);

    let out = await say('mcp:browse:https://a.example');
    assert.equal(out.text, 'MCP_NONE:project-browser');
    assert.equal(out.saved.browser, undefined);

    assert.equal((await choose({ host: null, port: b.port, name: 'waymark' })).status, 200);
    const view = (await api('GET', `/api/projects/${project.id}/browser?check=1`)).json;
    assert.equal(view.browser.label, 'Waymark · 服务器');
    assert.deepEqual([view.browser.device.ok, view.browser.device.version], [true, '0.30.0']);

    out = await say('mcp:browse:https://a.example');
    assert.equal(out.text, 'BROWSER:waymark:navigate:OPENED https://a.example');
    assert.equal(b.calls.length, 1);
    assert.deepEqual([out.saved.browser.label, out.saved.browser.state], ['Waymark · 服务器', 'attached']);
    assert.ok(out.events.some((e) => e.type === 'meta' && e.browser?.state === 'attached'), 'shown while the reply runs');

    await b.close();
    open = false;
    out = await say('mcp:browse:https://a.example');
    assert.equal(out.status, 'done', 'the reply still starts');
    assert.match(out.text, /^BROWSER:waymark:browser_status:ERR:连不上「Waymark · 服务器」/);
    assert.match(out.text, /不要改用其他浏览器/);
    assert.equal(out.saved.browser.state, 'failed');
    const after = (await api('GET', `/api/projects/${project.id}/browser?check=1`)).json;
    assert.equal(after.browser.device.ok, false);
    assert.match(after.browser.device.reason, /端口上没有浏览器在运行/);

    assert.equal((await choose({ host: 'x y', port: 1 })).status, 400);
    assert.equal((await api('GET', '/api/project-browsers?host=nowhere')).status, 400);
  });
}

test('the token ends with the reply; the AI on the browser\'s own computer talks to it directly', async (t) => {
  const b = await fakeBrowser();
  t.after(b.close);
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const told = [];
  const browsers = new ProjectBrowsers({
    cfg: { dataDir: dirs.root, port: 1 }, log: console, projectConfig: { get: async () => ({ browser: { host: 'pc', port: b.port, name: 'waymark' } }) },
    remoteHosts: { get: (h) => (h === 'pc' ? { host: 'pc', name: '书房电脑' } : null), list: () => [], sshBin: 'none', sshPrefixArgs: [] },
    tellRun: (id, patch) => told.push([id, patch.state]), scanImpl: async () => [{ port: b.port, name: 'waymark', version: '1' }],
  });
  t.after(() => browsers.close());
  const conv = { projectId: 'p', leafId: null, messages: [] };
  const direct = await browsers.forRun('r1', conv, null, { provider: 'codex', machine: 'pc' }, 'hi');
  assert.deepEqual(direct.server, { type: 'http', url: `http://127.0.0.1:${b.port}/mcp`, headers: {} });
  assert.match(direct.content, /选定的浏览器是「Waymark · 书房电脑」/);
  browsers.fromCli({ id: 'r1', msg: { browser: direct.info } }, [{ name: 'project-browser', status: 'ready' }]);
  browsers.fromCli({ id: 'r1', msg: { browser: { ...direct.info, direct: false } } }, [{ name: 'project-browser', status: 'failed' }]);
  assert.deepEqual(told, [['r1', 'attached']]);

  // The note is not repeated to an AI that already has it.
  conv.messages.push({ id: 'a1', role: 'assistant', parentId: null, status: 'done', provider: 'codex', machine: 'pc', parts: [], browser: direct.info });
  assert.equal((await browsers.forRun('r2', conv, 'a1', { provider: 'codex', machine: 'pc' }, 'hi')).content, 'hi');
  assert.notEqual((await browsers.forRun('r3', conv, 'a1', { provider: 'claude', machine: 'pc' }, 'hi')).content, 'hi');

  // From elsewhere: through here, with a token of its own.
  const relay = createServer((s) => { const c = connect(b.port, '127.0.0.1'); s.pipe(c).pipe(s); s.on('error', () => c.destroy()); c.on('error', () => s.destroy()); });
  await new Promise((r) => { relay.listen(0, '127.0.0.1', r); });
  t.after(() => relay.close());
  browsers.open = async () => `http://127.0.0.1:${relay.address().port}`; // the forward's own port
  const via = await browsers.forRun('r4', conv, 'a1', { provider: 'claude' }, 'hi');
  const ask = async (authorization) => {
    const res = { headers: null, body: '', writeHead(s, hd) { this.status = s; this.headers = hd; }, write(c) { this.body += Buffer.from(c).toString(); }, end(c) { if (c) this.body += c; } };
    await browsers.handleMcp({ method: 'POST', headers: { authorization } }, res, Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })));
    return res;
  };
  const ok = await ask(via.server.headers.Authorization);
  assert.equal(parseJson(ok).result.serverInfo.name, 'waymark');
  assert.ok(ok.headers['mcp-session-id']);
  const again = new Map(browsers.tokens);
  browsers.tokens.clear();
  await browsers.restore('r4');
  assert.deepEqual([...browsers.tokens.keys()], [...again.keys()], 'kept across a restart');
  await browsers.revoke('r4');
  assert.equal((await ask(via.server.headers.Authorization)).status, 401);
});
