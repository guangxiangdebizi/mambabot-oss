import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { GeminiService } from '../src/gemini.js';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, until } from './helpers.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
const token = (dir, email) => writeJsonAtomic(join(dir, 'antigravity-cli', 'antigravity-oauth-token'), { access_token: 't', id_token_email: email });

async function boot() {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  const profiles = `${primary}-profiles`;
  await token(primary, 'main@example.test');
  return { dirs, primary, profiles };
}

test('per-account checks, summary, picker and explicit renewal preserve identity', async () => {
  const { dirs, primary } = await boot();
  const secondary = join(dirs.root, 'secondary');
  const file = join(secondary, 'antigravity-cli', 'antigravity-oauth-token');
  await token(secondary, 'added@example.test');
  const before = await readFile(file, 'utf8');
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary,
    geminiAccounts: [{ dir: secondary, id: 'B', name: 'Secondary' }] });
  const prev = process.env.FAKE_AGY_LOGIN_EMAIL;
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (path, body, method = body ? 'POST' : 'GET') => request(ctx.port, method, '/api/' + path, { body, cookie });
    const list = async () => (await api('gemini-accounts')).json;
    const check = (account) => api('providers/gemini/check', { account, force: true });
    assert.equal((await check('not-a-profile')).status, 400);
    await api('prefs', { geminiAccount: 'B' }, 'PUT');
    for (const [bad, id, healthy] of [[primary, '', 'B'], [secondary, 'B', '']]) {
      const marker = join(bad, 'fake-no-quota');
      await writeFile(marker, '1');
      const ready = (await check(healthy)).json.availability;
      assert.equal(ready.state, 'ready');
      const failure = await check(id);
      assert.equal(failure.json.availability.state, 'authentication_required');
      assert.doesNotMatch(failure.text, /sensitive-diagnostic/);
      const accounts = (await list()).accounts;
      assert.deepEqual(accounts.find((a) => a.id === healthy).availability, ready);
      assert.deepEqual(accounts.find((a) => a.id === id).availability, failure.json.availability);
      const provider = (await api('providers')).json.providers.find((p) => p.id === 'gemini');
      assert.equal(provider.availability.state, 'partial');
      assert.equal(provider.account, 'B');
      const item = (await api('models')).json.runtimes.find((r) => r.id === (id ? 'gemini:B' : 'gemini'));
      assert.equal(item.available, false);
      assert.equal(item.message, failure.json.availability.message);
      await unlink(marker);
    }
    const renew = async (email, cancel = false) => {
      process.env.FAKE_AGY_LOGIN_EMAIL = email;
      const endpoint = 'gemini-accounts/login';
      assert.equal((await api(endpoint, { action: 'renew', account: 'B' })).status, 200);
      await until(async () => (await list()).login.phase === 'awaiting_code', 'renewal URL');
      assert.equal((await api(endpoint, { action: 'renew', account: '' })).status, 400);
      if (cancel) return api(endpoint, { action: 'cancel' });
      await api(endpoint, { action: 'code', code: 'good-code' });
      await until(async () => ['done', 'failed'].includes((await list()).login.phase), 'renewal complete');
      return (await list()).login.phase;
    };
    await renew('added@example.test', true);
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(await renew('another@example.test'), 'failed');
    assert.equal(await readFile(file, 'utf8'), before);
    assert.equal(await renew('added@example.test'), 'done');
    assert.notEqual(await readFile(file, 'utf8'), before);
    const { accounts } = await list();
    assert.equal(accounts.length, 2);
    assert.equal(accounts.find((a) => a.active).id, 'B');
    assert.equal(accounts.find((a) => a.active).availability.state, 'ready');
    assert.equal((await api('account?runtime=gemini:B')).json.usage.available, true);
  } finally {
    if (prev === undefined) delete process.env.FAKE_AGY_LOGIN_EMAIL; else process.env.FAKE_AGY_LOGIN_EMAIL = prev;
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('a failed quota read keeps its diagnostics to itself, marks a lost sign-in and recovers', async () => {
  const { dirs, primary } = await boot();
  const svc = new GeminiService({ ...dirs, geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary });
  const marker = join(primary, 'fake-no-quota');
  try {
    for (const [kind, state] of [['timeout', 'timeout'], ['quota_exhausted', 'quota_exhausted'], ['unknown', 'error']]) {
      assert.equal((await svc.noteFailure({ kind, message: 'oauth connection failed' })).state, state);
    }
    await writeFile(marker, '1');
    await assert.rejects(svc.readUsage(), (err) => !/sensitive-diagnostic/.test(err.message) && /没有给出额度/.test(err.message));
    assert.equal(svc.availability.state, 'authentication_required');
    await unlink(marker);
    const usage = await svc.readUsage();
    assert.deepEqual([usage.available, usage.limits.length], [true, 4]);
    const info = await svc.get();
    assert.equal(info.account.email, 'main@example.test');
    assert.equal(info.usage, undefined, 'who is signed in says nothing of the quota');
  } finally { await dirs.cleanup(); }
});

test('Antigravity accounts are discovered from disk: primary stays `gemini`, others appear without config or restart', async () => {
  const { dirs, primary, profiles } = await boot();
  await token(join(profiles, 'p-old'), 'second@example.test');
  await token(join(profiles, 'p-same'), 'main@example.test'); // same Google account twice: shown once
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    let list = (await api('GET', '/api/gemini-accounts')).json.accounts;
    assert.deepEqual(list.map((a) => [a.id, a.name, a.primary]), [['', 'main', true], [join(profiles, 'p-old'), 'second', false]]);

    const rts = (await api('GET', '/api/models')).json.runtimes.filter((r) => r.provider === 'gemini');
    assert.deepEqual(rts.map((r) => r.id), ['gemini', `gemini:${join(profiles, 'p-old')}`], 'the primary keeps its old runtime id');

    // A profile signed in outside the page shows up on the next listing.
    await token(join(profiles, 'p-new'), 'third@example.test');
    await new Promise((r) => setTimeout(r, 5100));
    list = (await api('GET', '/api/gemini-accounts')).json.accounts;
    assert.deepEqual(list.map((a) => a.email), ['main@example.test', 'second@example.test', 'third@example.test']);

    // Picking the primary again for new chats works with its empty id.
    assert.equal((await api('PUT', '/api/prefs', { geminiAccount: join(profiles, 'p-old') })).status, 200);
    assert.equal((await api('GET', '/api/gemini-accounts')).json.accounts.find((a) => a.active).email, 'second@example.test');
    assert.equal((await api('PUT', '/api/prefs', { geminiAccount: '' })).status, 200);
    assert.equal((await api('GET', '/api/gemini-accounts')).json.accounts.find((a) => a.active).email, 'main@example.test');

    // A chat on the added account runs in that profile.
    const conv = (await api('POST', '/api/conversations', { runtime: `gemini:${join(profiles, 'p-old')}` })).json.conversation.id;
    const turn = await api('POST', `/api/conversations/${conv}/messages`, { text: 'hi' });
    assert.equal(turn.status, 201, turn.text);
    const evs = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${turn.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(evs.events), 'done');
    assert.ok(existsSync(join(profiles, 'p-old', 'fake-acp-sessions.json')) || existsSync(join(profiles, 'p-old', '.agy-home')));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('in-app Antigravity sign-in: URL, code, new account in the picker; bad code and duplicates leave nothing behind', async () => {
  const { dirs, primary, profiles } = await boot();
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary });
  const prevEmail = process.env.FAKE_AGY_LOGIN_EMAIL;
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const loginState = async () => (await api('GET', '/api/gemini-accounts')).json.login;
    const startLogin = async () => {
      const r = await api('POST', '/api/gemini-accounts/login', { action: 'start' });
      assert.equal(r.status, 200, r.text);
      await until(async () => (await loginState()).phase === 'awaiting_code', 'sign-in URL');
      const v = await loginState();
      assert.match(v.url, /^https:\/\/accounts\.google\.com\//);
      return v;
    };
    assert.equal((await api('GET', '/api/models')).json.serverFeatures.geminiLogin, true);

    // Wrong code: the sign-in fails and its profile is removed.
    await startLogin();
    await api('POST', '/api/gemini-accounts/login', { action: 'code', code: 'bad' });
    await until(async () => (await loginState()).phase === 'failed', 'failed sign-in');
    assert.match((await loginState()).message, /invalid authorization code/);
    assert.deepEqual(await readdir(profiles).catch(() => []), []);

    // Right code: the account is listed at once.
    process.env.FAKE_AGY_LOGIN_EMAIL = 'added@example.test';
    await startLogin();
    assert.equal((await api('POST', '/api/gemini-accounts/login', { action: 'code', code: 'line1\nline2' })).status, 400);
    await api('POST', '/api/gemini-accounts/login', { action: 'code', code: 'good-code' });
    await until(async () => (await loginState()).phase === 'done', 'finished sign-in');
    assert.equal((await loginState()).email, 'added@example.test');
    const rts = (await api('GET', '/api/models')).json.runtimes.filter((r) => r.provider === 'gemini');
    assert.deepEqual(rts.map((r) => r.name), ['Antigravity · main', 'Antigravity · added']);

    // The same Google account again: reported, and the extra profile removed.
    await startLogin();
    await api('POST', '/api/gemini-accounts/login', { action: 'code', code: 'good-code' });
    await until(async () => (await loginState()).phase === 'done', 'duplicate sign-in');
    assert.match((await loginState()).message, /已经在列表里/);
    assert.equal((await readdir(profiles)).length, 1);

    // Cancel stops the CLI and removes the half-made profile.
    await startLogin();
    assert.equal((await api('POST', '/api/gemini-accounts/login', { action: 'cancel' })).json.login.phase, 'idle');
    assert.equal((await readdir(profiles)).length, 1);
  } finally {
    if (prevEmail === undefined) delete process.env.FAKE_AGY_LOGIN_EMAIL; else process.env.FAKE_AGY_LOGIN_EMAIL = prevEmail;
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('sign-in flow guards: concurrent starts share one CLI, split output waits for the whole URL, configured duplicates stay', async () => {
  const { GeminiLogin } = await import('../src/gemini-accounts.js');
  const { dirs, primary } = await boot();
  try {
    let adopted = 0;
    const flow = new GeminiLogin({ geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary, geminiFlavor: 'agy' }, {
      onSignedIn: async () => { adopted += 1; return { email: 'x@example.test' }; }, log: { warn() {} },
    });
    const [a, b] = await Promise.all([flow.start(), flow.start()]);
    assert.ok(['starting', 'awaiting_code'].includes(a.phase) && ['starting', 'awaiting_code'].includes(b.phase));
    await until(() => flow.view().phase === 'awaiting_code', 'url');
    assert.match(flow.view().url, /state=x$/, 'the URL is taken only once complete');
    assert.equal((await readdir(`${primary}-profiles`)).length, 1, 'one profile, one CLI');
    flow.submitCode('good-code');
    await until(() => flow.view().phase === 'done', 'done');
    assert.equal(adopted, 1);
  } finally {
    await dirs.cleanup();
  }
});
