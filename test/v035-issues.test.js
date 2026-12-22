import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachmentOrigin } from '../src/config.js';
import { STREAM_HEADERS } from '../src/events.js';
import { setAlias, withAlias } from '../src/runtimes.js';
import { login, makeDirs, request, startApp } from './helpers.js';

test('computers fetch attachments from this site when it is behind HTTPS (private #14)', () => {
  const env = { AW_TRUST_PROXY: '1', AW_COOKIE_SECURE: '1', AW_ALLOWED_HOSTS: 'localhost,mb.example.com,www.mb.example.com' };
  assert.equal(attachmentOrigin(env), 'https://mb.example.com');
  assert.equal(attachmentOrigin({ ...env, AW_ALLOWED_HOSTS: 'mb.example.com:8443' }), 'https://mb.example.com:8443');
  assert.equal(attachmentOrigin({ ...env, AW_ATTACHMENT_ORIGIN: 'https://files.example.com' }), 'https://files.example.com');
  assert.equal(attachmentOrigin({ ...env, AW_ATTACHMENT_ORIGIN: 'off' }), '');
  assert.equal(attachmentOrigin({ ...env, AW_COOKIE_SECURE: '0' }), '');
  assert.equal(attachmentOrigin({ ...env, AW_ALLOWED_HOSTS: '10.0.0.5,localhost' }), '', 'an address has no certificate');
});

test('every event stream names its encoding, so no proxy compresses (and holds back) it (mambabot-oss #41)', async (t) => {
  assert.equal(STREAM_HEADERS['Content-Encoding'], 'identity');
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const ctx = await startApp(dirs);
  t.after(() => ctx.app.close());
  const cookie = await login(ctx.port, ctx.password);
  const conv = (await request(ctx.port, 'POST', '/api/conversations', { body: {}, cookie })).json.conversation.id;
  for (const path of ['/api/events', '/api/terminal/default/events', '/api/takeover/events']) {
    const headers = await new Promise((resolve, reject) => {
      const req = http.get({ host: '127.0.0.1', port: ctx.port, path, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookie, 'Accept-Encoding': 'gzip' } }, (res) => { resolve(res.headers); req.destroy(); });
      req.on('error', reject);
    });
    if (!/event-stream/.test(headers['content-type'])) assert.fail(`${path}: ${headers['content-type']}`);
    assert.equal(headers['content-encoding'], 'identity', path);
  }
  assert.ok(conv);
});

test('an AI service can carry a name of the owner\'s own (mambabot-oss #37)', async (t) => {
  assert.deepEqual(withAlias({ id: 'codex:/a', name: 'Codex · Very Long Workspace' }, '主力'), { id: 'codex:/a', name: 'Codex · 主力', short: '主力', alias: '主力', baseName: 'Codex · Very Long Workspace' });
  assert.deepEqual(setAlias({ a: 'x', b: 'y' }, 'a', '  '), { b: 'y' });
  assert.throws(() => setAlias({}, 'a', '字'.repeat(25)), /24/);

  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const start = () => startApp(dirs, {
    codexBin: process.execPath, codexPrefixArgs: [fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url))], codexHome: dirs.root,
    claudeAccounts: [{ id: '/one', name: '一号', dir: join(dirs.root, 'one') }, { id: '/two', name: '二号', dir: join(dirs.root, 'two') }],
  });
  let ctx = await start();
  t.after(() => ctx.app.close().catch(() => {}));
  let cookie = await login(ctx.port, ctx.password);
  const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
  const names = async () => Object.fromEntries((await api('GET', '/api/models')).json.runtimes.map((r) => [r.id, r.name]));
  const before = await names();
  const name = (runtime, alias) => api('PUT', '/api/prefs', { runtimeAlias: { runtime, alias } });
  assert.equal((await name('claude:/two', '写代码')).status, 200);
  assert.equal((await name('codex', '备用')).status, 200);
  assert.equal((await name('claude:/nope', 'x')).status, 400);
  assert.equal((await name('codex', '字'.repeat(25))).status, 400);
  assert.deepEqual(await names(), { ...before, 'claude:/two': 'Claude · 写代码', codex: 'Codex · 备用' });
  const settings = (await api('GET', '/api/claude-accounts')).json.accounts;
  assert.deepEqual(settings.map((a) => a.name), ['一号', '写代码']);
  await ctx.app.close();
  ctx = await start();
  cookie = await login(ctx.port, ctx.password);
  assert.equal((await names())['claude:/two'], 'Claude · 写代码', 'kept after a restart');
  await name('claude:/two', '');
  assert.equal((await names())['claude:/two'], before['claude:/two']);
});
