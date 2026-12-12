import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { appendFile, cp, mkdtemp, readFile, readdir, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import { createStaticHandlers } from '../src/http.js';
import { AppEvents } from '../src/events.js';
import { BOOT_FETCHES, staticImports } from '../src/static-assets.js';
import { login, makeDirs, request, startApp } from './helpers.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
let dirs;
let ctx;
let cookie;

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

function getBytes(path, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: ctx.port, path, headers: { Host: `127.0.0.1:${ctx.port}`, ...headers } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}
const importMap = (html) => JSON.parse(html.match(/<script type="importmap">(.*?)<\/script>/)[1]).imports;
const hrefs = (html, rel) => [...html.matchAll(new RegExp(`<link rel="${rel}"[^>]*href="([^"]+)"`, 'g'))].map((m) => m[1].replace(/&amp;/g, '&'));

test('the page preloads the whole static module graph of app.js, at the import-map versions', async () => {
  const page = await request(ctx.port, 'GET', '/');
  const imports = importMap(page.text);
  // The closure, worked out here from the sources.
  const want = new Set();
  const queue = ['app.js'];
  while (queue.length) {
    const rel = queue.shift();
    for (const spec of staticImports(await readFile(join(PUBLIC, rel), 'utf8'))) {
      const dep = posix.normalize(posix.join(posix.dirname(rel), spec));
      if (!want.has(dep) && dep !== 'app.js') { want.add(dep); queue.push(dep); }
    }
  }
  assert.ok(want.has('live.js') && want.has('monitor.js'), 'modules app.js imports that index.html never listed');
  const preloads = hrefs(page.text, 'modulepreload');
  assert.equal(new Set(preloads).size, preloads.length, 'each module once');
  assert.deepEqual(new Set(preloads), new Set([...want].map((f) => imports[`/${f}`] || `/${f}`)));
  for (const p of preloads) assert.match(p, /^\/[\w.-]+\.js\?v=[\w-]{12}$/);
  assert.ok(!preloads.some((p) => p.startsWith('/pdfview.js')), 'dynamically imported modules stay lazy');
  assert.ok(page.text.indexOf('importmap') < page.text.indexOf('modulepreload'));
});

test('versions come from the bytes: a deploy that only resets mtimes keeps every URL and ETag', async () => {
  const pub = await mkdtemp(join(tmpdir(), 'aw-pub-'));
  try {
    await cp(PUBLIC, pub, { recursive: true, filter: (src) => !src.includes('vendor') });
    const serve = async (h, path, headers = {}) => {
      const out = { headers: {} };
      const res = { getHeader: () => null, writeHead: (s, hd) => { out.status = s; Object.assign(out.headers, hd); }, end: (d) => { out.body = d ? String(d) : ''; } };
      await h.serveStatic({ method: 'GET', url: path, headers }, res, path.split('?')[0]);
      return out;
    };
    let h = createStaticHandlers(pub);
    const first = importMap((await serve(h, '/')).body);
    const etag = (await serve(h, '/sidebar.js')).headers.ETag;
    const when = new Date(Date.now() + 60000);
    for (const n of await readdir(pub)) await utimes(join(pub, n), when, when);
    h = createStaticHandlers(pub); // a restarted server
    assert.deepEqual(importMap((await serve(h, '/')).body), first);
    assert.equal((await serve(h, '/sidebar.js')).headers.ETag, etag);
    assert.equal((await serve(h, '/sidebar.js', { 'if-none-match': etag })).status, 304);
    await appendFile(join(pub, 'sidebar.js'), '\n// changed\n');
    const next = importMap((await serve(h, '/')).body);
    assert.notEqual(next['/sidebar.js'], first['/sidebar.js']);
    assert.equal(Object.keys(next).filter((k) => next[k] !== first[k]).join(), '/sidebar.js');
    const fresh = await serve(h, next['/sidebar.js']);
    assert.match(fresh.headers['Cache-Control'], /immutable/);
    assert.ok(fresh.body.endsWith('// changed\n'));
    assert.equal((await serve(h, first['/sidebar.js'])).headers['Cache-Control'], 'no-cache', 'an outdated version is not cached for good');
  } finally {
    await rm(pub, { recursive: true, force: true });
  }
});

test('a signed-in page starts the boot requests from the HTML; the CSP allows exactly its script', async () => {
  const plain = await request(ctx.port, 'GET', '/');
  assert.deepEqual(hrefs(plain.text, 'preload'), []);
  assert.doesNotMatch(plain.text, /<script>/);
  const page = await request(ctx.port, 'GET', '/', { cookie });
  assert.deepEqual(hrefs(page.text, 'preload'), BOOT_FETCHES);
  assert.match(page.text, /<link rel="preload" as="fetch" crossorigin href="\/api\/session">/);
  const script = page.text.match(/<script>(.*?)<\/script>/)[1];
  assert.match(script, /\/api\/conversations\/'\+h\+'\?view=window/);
  const csp = page.headers['content-security-policy'];
  assert.ok(csp.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`));
  const map = page.text.match(/<script type="importmap">(.*?)<\/script>/)[1];
  assert.ok(csp.includes(`'sha256-${createHash('sha256').update(map).digest('base64')}'`));
  assert.ok(page.text.indexOf('<script>') < page.text.indexOf('rel="stylesheet"'), 'runs before the styles block scripts');
  assert.notEqual(page.headers.etag, plain.headers.etag);
  assert.equal((await request(ctx.port, 'GET', '/', { cookie, headers: { 'If-None-Match': page.headers.etag } })).status, 304);
  assert.equal((await request(ctx.port, 'GET', '/', { headers: { 'If-None-Match': page.headers.etag } })).status, 200);
  // Each boot request answers as the app expects (the app's fetch() takes over the preloaded response).
  for (const url of BOOT_FETCHES) assert.equal((await request(ctx.port, 'GET', url, { cookie })).status, 200, url);
});

test('the boot requests are the addresses the app asks for first', async () => {
  // When the app's first requests change, change BOOT_FETCHES (src/static-assets.js) with them.
  const src = async (f) => readFile(join(PUBLIC, f), 'utf8');
  const sidebar = await src('sidebar.js');
  const checks = [
    [await src('app.js'), /await api\('\/api\/session'\)/, '/api/session'],
    [await src('app.js'), /\?view=window'[\s\S]{0,120}api\(`\/api\/conversations\/\$\{id\}\$\{qs\}`/, 'the conversation in the address'],
    [await src('model-picker.js'), /h\.api\('\/api\/models'\)/, '/api/models'],
    [await src('machines.js'), /h\.api\('\/api\/machines'\)/, '/api/machines'],
    [sidebar, /api\('\/api\/projects'\), api\('\/api\/conversations\?pinned=1'\)/, '/api/projects, pinned chats'],
    [sidebar, /const LIST_PAGE = 40;[\s\S]*new URLSearchParams\(\{ limit: String\(extra\.limit \|\| LIST_PAGE\) \}\)[\s\S]{0,300}p\.set\('project', 'none'\); p\.set\('pinned', '0'\);/, 'the first page of the list'],
  ];
  for (const [text, re, what] of checks) assert.match(text, re, `${what}: the app no longer asks for it this way; update BOOT_FETCHES`);
});

test('icons asked for by bare address are cached for a day; the page asks for them by version', async () => {
  const icon = await getBytes('/icon.svg');
  assert.equal(icon.headers['cache-control'], 'public, max-age=86400');
  const page = await request(ctx.port, 'GET', '/');
  const v = page.text.match(/href="(\/icon\.svg\?v=[\w-]+)"/)[1];
  assert.match((await getBytes(v)).headers['cache-control'], /immutable/);
  assert.equal((await getBytes('/app.js')).headers['cache-control'], 'no-cache');
});

test('static files: brotli right away, the best brotli once it is ready', async () => {
  const raw = await readFile(join(PUBLIC, 'sidebar.js'));
  const first = await getBytes('/sidebar.js', { 'Accept-Encoding': 'br' });
  assert.equal(first.headers['content-encoding'], 'br');
  assert.deepEqual(brotliDecompressSync(first.body), raw);
  let later = first;
  for (let i = 0; i < 40 && later.body.length >= first.body.length; i++) {
    await new Promise((r) => setTimeout(r, 50));
    later = await getBytes('/sidebar.js', { 'Accept-Encoding': 'br' });
  }
  assert.ok(later.body.length < first.body.length, `${later.body.length} < ${first.body.length}`);
  assert.deepEqual(brotliDecompressSync(later.body), raw);
  assert.equal(later.headers.etag, first.headers.etag);
});

test('a new event stream first gets the latest change of each conversation from the last minute', () => {
  const events = new AppEvents();
  events.emit('conv', { action: 'upsert', conversation: { id: 'a', title: 'one' } });
  events.emit('conv', { action: 'state', conversation: { id: 'b', running: true } });
  events.emit('conv', { action: 'upsert', conversation: { id: 'a', title: 'two' } });
  events.emit('conv', { action: 'delete', id: 'c' });
  events.emit('tasks', { changed: true });
  events.recent.get('b').at -= 61000;
  const written = [];
  const res = { writableEnded: false, destroyed: false, writeHead() {}, write: (s) => written.push(s), on() {}, end() {} };
  events.subscribe(res, { ui: { init: true } });
  const frames = written.filter((s) => s.startsWith('event: conv'));
  assert.deepEqual(frames.map((s) => JSON.parse(s.split('data: ')[1])), [
    { action: 'upsert', conversation: { id: 'a', title: 'two' } }, { action: 'delete', id: 'c' },
  ]);
  assert.ok(written.findIndex((s) => s.startsWith('event: ui')) < written.findIndex((s) => s.startsWith('event: conv')));
  assert.ok(!written.some((s) => s.startsWith('event: tasks')));
  for (let i = 0; i < 100; i++) events.emit('conv', { action: 'upsert', conversation: { id: `x${i}` } });
  assert.equal(events.recent.size, 64);
  events.closeAll();
});
