import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { makeDirs, request, startApp } from './helpers.js';

// A tab left open across a release (public/update.js): the page carries its build, the stream the server's.

const firstEvents = (port, cookie) => new Promise((resolve, reject) => {
  const req = http.get({ host: '127.0.0.1', port, path: '/api/events', headers: { cookie } }, (res) => {
    let text = '';
    res.on('data', (chunk) => {
      text += chunk;
      if (/event: build\ndata: .*\n\n/.test(text)) { req.destroy(); resolve(text); }
    });
  });
  req.on('error', reject);
  setTimeout(() => { req.destroy(); reject(new Error(`no build event: ${text}`)); }, 5000).unref();
});

test('the event stream names the same build as the page it serves', async () => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs);
  try {
    const login = await request(port, 'POST', '/api/login', { body: { password } });
    const cookie = login.headers['set-cookie'][0].split(';')[0];
    const page = await fetch(`http://127.0.0.1:${port}/`, { headers: { cookie } }).then((r) => r.text());
    const inPage = page.match(/<meta name="mb-build" content="([\w-]{12})">/)?.[1];
    assert.ok(inPage, 'the page carries its build');
    const sent = JSON.parse((await firstEvents(port, cookie)).match(/event: build\ndata: (.*)\n/)[1]);
    assert.equal(sent.id, inPage);
  } finally {
    await app.close();
    await dirs.cleanup();
  }
});

test('a page from an older build offers a reload and reloads by itself only after time away', async (t) => {
  const listeners = {};
  const nodes = new Map();
  let reloads = 0;
  let draft = '';
  const session = new Map();
  globalThis.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => session.set(k, v) };
  globalThis.location = { reload: () => { reloads += 1; } };
  globalThis.document = {
    visibilityState: 'visible',
    addEventListener: (type, fn) => { listeners[type] = fn; },
    querySelector: (s) => (s.startsWith('meta') ? { content: 'old' } : null),
    querySelectorAll: () => [{ value: draft, offsetParent: {} }],
    getElementById: (id) => nodes.get(id) || null,
    createElement: () => ({ addEventListener() {}, remove() { nodes.delete('upd-chip'); } }),
    body: { append: (node) => nodes.set(node.id, node) },
  };
  t.mock.timers.enable({ apis: ['Date'], now: 1.8e12 });
  const { onBuild, watchBuild } = await import('../public/update.js');
  watchBuild();
  const away = (ms) => {
    document.visibilityState = 'hidden'; listeners.visibilitychange();
    t.mock.timers.tick(ms);
    document.visibilityState = 'visible'; listeners.visibilitychange();
  };

  onBuild('old');
  assert.equal(nodes.has('upd-chip'), false);
  onBuild('new');
  assert.equal(nodes.has('upd-chip'), true);
  assert.equal(reloads, 0, 'not while the owner is reading');
  away(5000);
  assert.equal(reloads, 0, 'a file picker is not time away');
  draft = '还没发的话';
  away(120000);
  assert.equal(reloads, 0, 'not over unsent words');
  draft = '';
  away(120000);
  assert.equal(reloads, 1);
  away(120000);
  assert.equal(reloads, 1, 'once per build, so a cached old page cannot loop');
});
