import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { brotliDecompressSync } from 'node:zlib';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { login, makeDirs, request, startApp } from './helpers.js';
import { PNG } from './zipfix.js';
import { geminiSessionPlan } from '../src/gemini-protocol.js';
import { codexThreadPlan } from '../src/codex.js';
import { closeChildTree, managedSpawnOptions } from '../src/proc.js';

let dirs;
let ctx;
let cookie;
let geminiDir;

before(async () => {
  dirs = await makeDirs();
  geminiDir = join(dirs.root, 'mambabot-antigravity');
  await mkdir(join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch'), { recursive: true });
  await mkdir(join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs'), { recursive: true });
  await writeFile(join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'), '{"access_token":"secret"}');
  await writeFile(join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token-unified'), '{"token":{"access_token":"secret"}}');
  // Copies outside the CLI's own directory.
  await mkdir(join(dirs.root, 'elsewhere'));
  for (const name of ['antigravity-oauth-token', 'antigravity-oauth-token-unified']) await writeFile(join(dirs.root, 'elsewhere', name), '{"access_token":"secret"}');
  await writeFile(join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', 'diagram.png'), PNG);
  await writeFile(join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', '.env'), 'SECRET=1');
  await writeFile(join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'), '{"secret":true}\n');
  await symlink(
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', 'escape.png'),
  );
  ctx = await startApp(dirs, { geminiDir });
  cookie = await login(ctx.port, ctx.password);
});

after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
const enc = encodeURIComponent;

function getRaw(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: ctx.port, path, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookie, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

function openSse(path) {
  return new Promise((resolve, reject) => {
    const events = [];
    let waiters = [];
    const req = http.get({
      host: '127.0.0.1', port: ctx.port, path,
      headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookie, Accept: 'text/event-stream' },
    }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          let event = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          const parsed = { event, data: JSON.parse(data) };
          events.push(parsed);
          const nextWaiters = [];
          for (const w of waiters) {
            if (w.pred(parsed)) w.resolve(parsed);
            else nextWaiters.push(w);
          }
          waiters = nextWaiters;
        }
      });
      resolve({
        events,
        waitFor(pred, ms = 3000) {
          const hit = events.find(pred);
          if (hit) return Promise.resolve(hit);
          return new Promise((resW, rejW) => {
            const t = setTimeout(() => rejW(new Error('SSE event timeout')), ms);
            waiters.push({ pred, resolve: (v) => { clearTimeout(t); resW(v); } });
          });
        },
        close() { req.destroy(); },
      });
    });
    req.on('error', reject);
  });
}

test('host files allow Antigravity brain artifacts while blocking oauth tokens, .system_generated, secrets and symlink escapes', async () => {
  const okImg = join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', 'diagram.png');
  const okRes = await getRaw(`/api/files/raw?path=${enc(okImg)}`);
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers['content-type'], 'image/png');
  assert.deepEqual(okRes.body, PNG);

  const blocked = [
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token-unified'),
    join(dirs.root, 'elsewhere', 'antigravity-oauth-token'),
    join(dirs.root, 'elsewhere', 'antigravity-oauth-token-unified'),
    join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
    join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', '.env'),
    join(geminiDir, 'antigravity-cli', 'brain', 'conv-1', 'scratch', 'escape.png'),
  ];
  for (const p of blocked) {
    const res = await getRaw(`/api/files/raw?path=${enc(p)}`);
    assert.equal(res.status, 403, `expected 403 for ${p}, got ${res.status}`);
  }
});

test('stopped or errored Gemini/Codex tip turns start fresh instead of resuming an uncommitted session', () => {
  const gConv = {
    tips: { 'gemini:s1': 'a1' },
    messages: [
      { id: 'u1', role: 'user', parentId: null },
      { id: 'a1', role: 'assistant', parentId: 'u1', provider: 'gemini', geminiPersistent: true, geminiSessionId: 's1', status: 'stopped' },
    ],
  };
  assert.deepEqual(geminiSessionPlan(gConv, 'a1'), { mode: 'new' });
  gConv.messages[1].status = 'done';
  assert.deepEqual(geminiSessionPlan(gConv, 'a1'), { mode: 'resume', sessionId: 's1' });

  const cConv = {
    tips: { 'codex:t1': 'a1' },
    messages: [
      { id: 'u1', role: 'user', parentId: null },
      { id: 'a1', role: 'assistant', parentId: 'u1', provider: 'codex', codexPersistent: true, codexThreadId: 't1', status: 'stopped' },
    ],
  };
  assert.deepEqual(codexThreadPlan(cConv, 'a1'), { mode: 'new' });
  cConv.messages[1].status = 'done';
  assert.deepEqual(codexThreadPlan(cConv, 'a1'), { mode: 'resume', threadId: 't1' });
});

test('UI config API, capabilities manifest, validation, MCP conversational customization, and live SSE push', async () => {
  const initRes = await api('GET', '/api/ui-config');
  assert.equal(initRes.status, 200);
  assert.equal(initRes.json.uiConfig.preset, 'standard');
  assert.equal(initRes.json.uiConfig.topbar.style, 'collapsed');

  const caps = await api('GET', '/api/capabilities');
  assert.equal(caps.status, 200);
  assert.equal(caps.json.platform.name, 'MambaBot');
  assert.equal(caps.json.serverFeatures.browser, false);
  assert.ok(caps.json.modules.some((m) => m.id === 'todos' && m.enabled === true));

  const bad = await api('PUT', '/api/ui-config', { topbar: { style: 'bogus' } });
  assert.equal(bad.status, 400);

  // Connect live SSE stream and mutate UI config via the AI MCP tool.
  const sse = await openSse('/api/events');
  try {
    const first = await sse.waitFor((e) => e.event === 'ui');
    assert.equal(first.data.uiConfig.preset, 'standard');

    const [, listReply] = await ctx.app.taskMcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const toolNames = listReply.result.tools.map((t) => t.name);
    assert.ok(toolNames.includes('get_platform_capabilities'));
    assert.ok(toolNames.includes('update_ui_config'));

    const [, capReply] = await ctx.app.taskMcp.handle({
      jsonrpc: '2.0', id: 2, method: 'tools/call',
      params: { name: 'get_platform_capabilities', arguments: {} },
    });
    const capJson = JSON.parse(capReply.result.content[0].text);
    assert.equal(capJson.platform.name, 'MambaBot');

    const [, updReply] = await ctx.app.taskMcp.handle({
      jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name: 'update_ui_config', arguments: { preset: 'simple', modules: { todos: true } } },
    });
    assert.equal(updReply.result.isError, undefined);
    const updJson = JSON.parse(updReply.result.content[0].text);
    assert.equal(updJson.uiConfig.preset, 'custom');
    assert.equal(updJson.uiConfig.modules.todos, true);
    assert.equal(updJson.uiConfig.modules.terminal, false);

    // Connected browser tab receives the update live over SSE without refreshing.
    const liveEv = await sse.waitFor((e) => e.event === 'ui' && e.data.uiConfig.modules.terminal === false);
    assert.equal(liveEv.data.uiConfig.modules.todos, true);

    const [, rstReply] = await ctx.app.taskMcp.handle({
      jsonrpc: '2.0', id: 4, method: 'tools/call',
      params: { name: 'reset_ui_config', arguments: {} },
    });
    assert.equal(JSON.parse(rstReply.result.content[0].text).uiConfig.preset, 'standard');
    const resetEv = await sse.waitFor((e) => e.event === 'ui' && e.data.uiConfig.preset === 'standard' && e.data.uiConfig.modules.terminal === true);
    assert.equal(resetEv.data.uiConfig.topbar.style, 'collapsed');
  } finally {
    sse.close();
  }
});

test('static index & assets support Brotli compression and ETag caching', async () => {
  const idx = await getRaw('/', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(idx.status, 200);
  assert.equal(idx.headers['content-encoding'], 'br');
  const html = brotliDecompressSync(idx.body).toString('utf8');
  assert.ok(html.includes('workspace-btn'));
  assert.ok(html.includes('ui.css?v='));

  const reval = await getRaw('/', { 'Accept-Encoding': 'br', 'If-None-Match': idx.headers.etag });
  assert.equal(reval.status, 304);

  const css = await getRaw('/ui.css', { 'Accept-Encoding': 'br, gzip' });
  assert.equal(css.status, 200);
  assert.equal(css.headers['content-encoding'], 'br');
  assert.ok(brotliDecompressSync(css.body).toString('utf8').includes('.ws-trigger'));
});

test('closeChildTree terminates a spawned process group including child workers', async () => {
  const child = spawn(process.execPath, ['-e', 'const { spawn } = require("node:child_process"); const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" }); console.log(sub.pid); setInterval(() => {}, 1000);'], managedSpawnOptions({ stdio: ['pipe', 'pipe', 'ignore'] }));
  const subPid = await new Promise((resolve) => {
    child.stdout.once('data', (d) => resolve(Number(String(d).trim())));
  });
  assert.ok(subPid > 0);
  await closeChildTree(child, { graceMs: 1000 });
  // Give the kernel a brief tick to reap the process group.
  await new Promise((r) => setTimeout(r, 80));
  let alive = true;
  try { process.kill(subPid, 0); } catch { alive = false; }
  assert.equal(alive, false, `grandchild worker ${subPid} should not survive closeChildTree`);
});
