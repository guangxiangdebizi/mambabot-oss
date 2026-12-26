import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-claude.mjs', import.meta.url));
// Run hosts started by tests leave soon after the test is done with them.
process.env.MAMBABOT_HOST_IDLE_MS = '1';
process.env.MAMBABOT_HOST_ORPHAN_MS = '10000';
const quiet = { info() {}, warn() {}, error() {} };

export async function makeDirs() {
  const root = await mkdtemp(join(tmpdir(), 'aw-test-'));
  // A just-exited run host can briefly keep the test cwd locked on Windows.
  return { root, configDir: join(root, 'config'), dataDir: join(root, 'data'), claudeCwd: root,
    cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }) };
}

export async function startApp(dirs, { log = quiet, ...overrides } = {}) {
  const cfg = loadConfig({
    host: '127.0.0.1', port: 0, configDir: dirs.configDir, dataDir: dirs.dataDir, claudeCwd: dirs.claudeCwd,
    claudeBin: process.execPath, claudePrefixArgs: [FAKE], stopGraceMs: 300, browserEnabled: false,
    autoCheckServices: false, versionCheckEnabled: false,
    geminiBin: '', codexBin: '', codexHome: join(dirs.root, 'codex'), codexProfilesDir: '', claudeAccounts: [], geminiAccounts: [], codexAccounts: [],
    plannerUrl: '', plannerTokenFile: '', localPlanner: false, monitorExclude: [], monitorHosts: [], accountLinks: [],
    ...overrides,
  });
  const app = await createApp(cfg, log);
  const { port } = await app.listen();
  const password = (await readFile(app.secretPath, 'utf8')).trim();
  return { app, port, password, origin: `http://127.0.0.1:${port}` };
}

export function request(port, method, path, { body, cookie, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const h = { Host: `127.0.0.1:${port}`, ...headers };
    if (data !== null) h['Content-Type'] = 'application/json';
    if (method !== 'GET' && !('Origin' in headers)) h.Origin = `http://127.0.0.1:${port}`;
    if (cookie) h.Cookie = cookie;
    for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('error', reject);
    if (data !== null) req.write(data);
    req.end();
  });
}

export async function login(port, password) {
  const res = await request(port, 'POST', '/api/login', { body: { password } });
  if (res.status !== 200) throw new Error(`login failed ${res.status}`);
  return res.headers['set-cookie'][0].split(';')[0];
}

/** Reads SSE events until `end`/`gone`, or until onEvent returns 'close'. */
export function readEvents(port, path, cookie, onEvent = () => {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const events = [];
    let gone = false;
    const req = http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, Cookie: cookie } }, (res) => {
      let buf = '';
      res.setEncoding('utf8');
      res.on('data', async (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (block.startsWith('event: gone')) { gone = true; continue; }
          const line = block.split('\n').find((l) => l.startsWith('data: '));
          if (!line) continue;
          if (block.startsWith('event: ping')) continue;
          const ev = JSON.parse(line.slice(6));
          events.push(ev);
          if ((await onEvent(ev, events)) === 'close') { req.destroy(); resolve({ events, gone }); return; }
        }
      });
      res.on('end', () => resolve({ events, gone }));
    });
    req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
    setTimeout(() => { req.destroy(); reject(new Error('SSE timeout')); }, timeoutMs).unref();
  });
}

export const textOf = (events) => events.filter((e) => e.type === 'text').map((e) => e.delta).join('');
export const finalStatus = (events) => events.filter((e) => e.type === 'status').pop()?.status;

export function rawPost(port, path, buf, headers = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Length': buf.length, ...headers };
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path, headers: h }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(buf);
  });
}

/* ---------- replies through a restart ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function until(fn, what, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(30)) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}`);
}

/** The text of a 'slow' reply counts up: every line once, in order, whatever happened meanwhile. */
export function assertCounting(text, atLeast = 1) {
  const lines = text.trim().split('\n');
  assert.ok(lines.length >= atLeast, `${lines.length} lines, expected at least ${atLeast}`);
  assert.deepEqual(lines, lines.map((_, i) => `第${i + 1}行`));
  return lines.length;
}

export async function client(ctx, cookie = null) {
  const jar = cookie || await login(ctx.port, ctx.password);
  const api = async (method, path, body) => {
    const res = await request(ctx.port, method, path, { body, cookie: jar });
    if (res.status >= 300) throw new Error(`${method} ${path}: ${res.status} ${res.text}`);
    return res.json;
  };
  const conv = async (id) => (await api('GET', `/api/conversations/${id}`)).conversation;
  return {
    cookie: jar, api, conv,
    start: async (text, body = {}) => {
      const { conversation } = await api('POST', '/api/conversations', body);
      return { id: conversation.id, ...(await api('POST', `/api/conversations/${conversation.id}/messages`, { text })) };
    },
    reply: async (id) => (await conv(id)).messages.filter((m) => m.role === 'assistant').at(-1),
    text: async (id) => (await conv(id)).messages.filter((m) => m.role === 'assistant').at(-1).parts.filter((p) => p.type === 'text').map((p) => p.text).join(''),
    follow: (id, run, after = 0, on = () => {}) => readEvents(ctx.port, `/api/conversations/${id}/events?run=${run}&after=${after}`, jar, on, 20000),
  };
}
