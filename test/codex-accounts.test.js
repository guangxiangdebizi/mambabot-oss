import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { CodexService } from '../src/codex.js';
import {
  CodexLogin, buildCodexCallbackQuery, codexIdentity, parseCodexLoginUrl, readCodexAuthMeta,
} from '../src/codex-accounts.js';
import { HostFiles } from '../src/hostfiles.js';
import { finalStatus, login, makeDirs, readEvents, request, startApp, textOf, until } from './helpers.js';

const FAKE_CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

async function writeAuth(dir, { email, plan = 'team', accountId, workspaceName = '' }) {
  await mkdir(dir, { recursive: true });
  const idToken = `${b64url({ alg: 'none' })}.${b64url({
    email,
    'https://api.openai.com/auth': { chatgpt_account_id: accountId, chatgpt_plan_type: plan },
  })}.sig`;
  await writeJsonAtomic(join(dir, 'auth.json'), {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    workspace_name: workspaceName,
    tokens: { id_token: idToken, access_token: idToken, refresh_token: `rt-${accountId}-${Math.random()}`, account_id: accountId },
  });
}

test('Codex OAuth URL & callback validation strictly restrict replay to loopback and verify state', () => {
  assert.deepEqual(
    parseCodexLoginUrl('https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=abc'),
    { url: 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=abc', port: 1455, state: 'abc' },
  );
  assert.equal(parseCodexLoginUrl('https://evil.example/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback'), null);
  assert.equal(parseCodexLoginUrl('https://auth.openai.com/oauth/authorize?redirect_uri=https%3A%2F%2Fevil.example%2Fauth%2Fcallback'), null);

  const q = buildCodexCallbackQuery('http://127.0.0.1:1455/auth/callback?code=c123&state=s1&scope=openid&iss=https%3A%2F%2Fauth.openai.com', 's1');
  const p = new URLSearchParams(q);
  assert.equal(p.get('code'), 'c123');
  assert.equal(p.get('state'), 's1');
  assert.throws(() => buildCodexCallbackQuery('http://127.0.0.1:1455/auth/callback?code=c123&state=wrong', 's1'), /不匹配/);
  assert.throws(() => buildCodexCallbackQuery('http://127.0.0.1:1455/auth/callback?error=access_denied&state=s1', 's1'), /授权未通过/);
  assert.throws(() => buildCodexCallbackQuery('code1\ncode2', 's1'), /格式不对/);
  assert.throws(() => buildCodexCallbackQuery('http://127.0.0.1:1455/auth/callback?state=s1', 's1'), /code/);

  for (const bad of [
    'http://127.0.0.1:1455/auth/callback?code=test',
    'http://127.0.0.1:1455/auth/callback?code=test&state=s1&state=s2',
    'http://localhost:3456/auth/callback?code=test&state=s1',
    'https://example.test/auth/callback?code=test&state=s1',
  ]) assert.throws(() => buildCodexCallbackQuery(bad, 's1'), /不匹配/);

  // Same email with different accountIds produces distinct identities.
  const id1 = codexIdentity({ email: 'u@example.test', accountId: 'ws-1' });
  const id2 = codexIdentity({ email: 'u@example.test', accountId: 'ws-2' });
  assert.notEqual(id1, id2);
});

test('same ChatGPT email with multiple Team workspaces: discovery, one-click switch, isolated threads, carryOver, and HostFiles protection', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'codex-main');
  const profiles = `${primary}-profiles`;
  const ws2 = join(profiles, 'p-team-2@example.test');
  const ws3 = join(profiles, 'p-team-3');
  const wsDup = join(profiles, 'p-team-dup');
  await writeAuth(primary, { email: 'user@example.test', plan: 'team', accountId: 'acct-1', workspaceName: 'TeamOne' });
  await writeAuth(ws2, { email: 'user@example.test', plan: 'team', accountId: 'acct-2', workspaceName: 'TeamTwo' });
  await writeAuth(ws3, { email: 'user@example.test', plan: 'team', accountId: 'acct-3', workspaceName: 'TeamThree' });
  await writeAuth(wsDup, { email: 'user@example.test', plan: 'team', accountId: 'acct-1', workspaceName: 'TeamOne' });
  await writeJsonAtomic(join(primary, 'fake-codex-usage.json'), { usedPercent: 25, resetsAt: 1900000000 });
  await writeJsonAtomic(join(ws2, 'fake-codex-usage.json'), { usedPercent: 5, resetsAt: 1900000000 });

  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: primary, codexEmail: '' });
  try {
    // HostFiles denies access to managed Codex profile credentials.
    const hf = new HostFiles({ ...dirs, codexHome: primary });
    await assert.rejects(() => hf.check(join(ws2, 'auth.json')), { status: 403 });

    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });

    const { accounts } = (await api('GET', '/api/codex-accounts')).json;
    // Duplicate account_id (p-team-dup) is hidden; all 3 distinct workspaces of the same email are shown!
    assert.deepEqual(accounts.map((a) => [a.id, a.name, a.primary]), [
      ['', 'TeamOne', true],
      [ws2, 'TeamTwo', false],
      [ws3, 'TeamThree', false],
    ]);

    const rts = (await api('GET', '/api/models')).json.runtimes.filter((r) => r.provider === 'codex');
    assert.deepEqual(rts.map((r) => [r.id, r.name]), [
      ['codex', 'Codex · TeamOne'],
      [`codex:${ws2}`, 'Codex · TeamTwo'],
      [`codex:${ws3}`, 'Codex · TeamThree'],
    ]);

    // Independent per-workspace usage endpoint.
    const u1 = (await api('GET', '/api/account?runtime=codex')).json;
    const u2 = (await api('GET', `/api/account?runtime=${encodeURIComponent(`codex:${ws2}`)}`)).json;
    assert.equal(u1.account.workspaceName, 'TeamOne');
    assert.equal(u1.usage.limits[0].percent, 25);
    assert.equal(u2.account.workspaceName, 'TeamTwo');
    assert.equal(u2.usage.limits[0].percent, 5);

    // One-click switch default workspace in prefs (switching from Claude directly to Workspace 2!).
    assert.equal((await api('PUT', '/api/prefs', { runtime: `codex:${ws2}` })).status, 200);
    assert.equal((await api('GET', '/api/codex-accounts')).json.accounts.find((a) => a.active).id, ws2);
    assert.equal((await api('PUT', '/api/prefs', { codexAccount: '' })).status, 200);
    assert.equal((await api('GET', '/api/codex-accounts')).json.accounts.find((a) => a.active).id, '');

    const task = await ctx.app.scheduler.create({
      name: 'Workspace job', prompt: 'test', enabled: false, cron: '0 9 * * *', runtime: `codex:${ws2}`, model: 'codex-test',
    });
    assert.equal(task.account, ws2);
    await ctx.app.scheduler.update(task.id, { runtime: 'codex' });
    assert.equal(task.account, null);
    assert.equal(task.model, null);

    // Start conversation on Workspace 1, then switch to Workspace 2: isolated threads + carryOver!
    const conv = (await api('POST', '/api/conversations', { runtime: 'codex' })).json.conversation.id;
    const t1 = await api('POST', `/api/conversations/${conv}/messages`, { text: 'hello ws1' });
    assert.equal(t1.status, 201, t1.text);
    const e1 = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${t1.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(e1.events), 'done');
    assert.equal(textOf(e1.events), 'CODEX:hello ws1');
    assert.ok(existsSync(join(primary, 'fake-codex-threads.json')));

    const change = await api('PATCH', `/api/conversations/${conv}`, { settings: { runtime: `codex:${ws2}` } });
    assert.equal(change.json.contextMeter.state, 'pending_switch');
    assert.equal(change.json.contextMeter.canCompact, false);
    const t2 = await api('POST', `/api/conversations/${conv}/messages`, { text: 'history', parentId: t1.json.assistantMessage.id });
    assert.equal(t2.status, 201, t2.text);
    const e2 = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${t2.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(e2.events), 'done');
    assert.match(textOf(e2.events), /FIRST:以下是当前分支的可见文字历史/);
    assert.ok(existsSync(join(ws2, 'fake-codex-threads.json')));
    const msg2 = (await api('GET', `/api/conversations/${conv}`)).json.conversation.messages.find((m) => m.id === t2.json.assistantMessage.id);
    assert.equal(msg2.account, ws2);
    assert.ok(msg2.parts.some((p) => p.type === 'carry' && p.from === 'codex' && p.to === `codex:${ws2}`));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('in-app Codex OAuth callback login adds multiple Team spaces for the same email, rejects bad/duplicate callbacks, renews and removes safely', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'codex-main');
  const profiles = `${primary}-profiles`;
  await writeAuth(primary, { email: 'user@example.test', plan: 'plus', accountId: 'acct-personal', workspaceName: '' });
  const ctx = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: primary, codexEmail: '' });
  const savedEnv = {
    email: process.env.FAKE_CODEX_LOGIN_EMAIL,
    ws: process.env.FAKE_CODEX_LOGIN_WORKSPACE,
    id: process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID,
    plan: process.env.FAKE_CODEX_LOGIN_PLAN,
    state: process.env.FAKE_CODEX_LOGIN_STATE,
  };
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const loginState = async () => (await api('GET', '/api/codex-accounts')).json.login;
    assert.equal((await api('GET', '/api/models')).json.serverFeatures.codexLogin, true);

    const startLogin = async (action = 'start', account) => {
      const r = await api('POST', '/api/codex-accounts/login', action === 'renew' ? { action, account } : { action });
      assert.equal(r.status, 200, r.text);
      await until(async () => (await loginState()).phase === 'awaiting_code', 'OAuth URL');
      const v = await loginState();
      assert.match(v.url, /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
      const params = new URL(v.url).searchParams;
      return (code) => `${params.get('redirect_uri')}?code=${code}&state=${params.get('state')}`;
    };

    // 1. Bad callback fails cleanly and removes temp profile.
    const stBad = await startLogin();
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: stBad('bad') });
    await until(async () => (await loginState()).phase === 'failed', 'failed callback');
    assert.deepEqual(await readdir(profiles).catch(() => []), []);

    // 2. Add Team 1 under the SAME email as primary (different accountId).
    process.env.FAKE_CODEX_LOGIN_EMAIL = 'user@example.test';
    process.env.FAKE_CODEX_LOGIN_PLAN = 'team';
    process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID = 'acct-team-1';
    process.env.FAKE_CODEX_LOGIN_WORKSPACE = 'TeamAlpha';
    const st1 = await startLogin();
    // Wrong state is rejected immediately with 400.
    assert.equal((await api('POST', '/api/codex-accounts/login', { action: 'callback', url: st1('ok').replace(/state=.*/, 'state=wrong') })).status, 400);
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: st1('redirect-ok1') });
    await until(async () => (await loginState()).phase === 'done', 'TeamAlpha added');
    assert.equal((await loginState()).workspaceName, 'TeamAlpha');

    // 3. Add Team 2 under the SAME email (different accountId): both coexist!
    process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID = 'acct-team-2';
    process.env.FAKE_CODEX_LOGIN_WORKSPACE = 'TeamBeta';
    const st2 = await startLogin();
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: st2('ok2') });
    await until(async () => (await loginState()).phase === 'done', 'TeamBeta added');

    let { accounts } = (await api('GET', '/api/codex-accounts')).json;
    assert.deepEqual(accounts.map((a) => a.name), ['user', 'TeamAlpha', 'TeamBeta']);
    const alpha = accounts.find((a) => a.name === 'TeamAlpha');
    const beta = accounts.find((a) => a.name === 'TeamBeta');

    // 4. Duplicate Team 2 is detected by accountId and cleaned up.
    const stDup = await startLogin();
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: stDup('ok3') });
    await until(async () => (await loginState()).phase === 'done', 'duplicate detected');
    assert.match((await loginState()).message, /已经在列表里/);
    assert.equal((await readdir(profiles)).length, 2);

    // 5. Per-account check + identity-guarded renew.
    const failMarker = join(alpha.id, 'fake-codex-fail-auth');
    await writeFile(failMarker, '1');
    const badCheck = (await api('POST', '/api/providers/codex/check', { account: alpha.id, force: true })).json;
    assert.equal(badCheck.availability.state, 'error');
    assert.equal((await api('GET', '/api/providers')).json.providers.find((p) => p.id === 'codex').availability.state, 'partial');
    await unlink(failMarker);

    const alphaFile = join(alpha.id, 'auth.json');
    const before = await readFile(alphaFile, 'utf8');
    // Renew with WRONG workspace (acct-team-2 instead of acct-team-1) must fail and preserve original!
    process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID = 'acct-team-2';
    process.env.FAKE_CODEX_LOGIN_WORKSPACE = 'TeamBeta';
    const stWrong = await startLogin('renew', alpha.id);
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: stWrong('r1') });
    await until(async () => (await loginState()).phase === 'failed', 'wrong renew rejected');
    assert.equal(await readFile(alphaFile, 'utf8'), before);

    // Renew with MATCHING workspace succeeds and updates auth.json!
    process.env.FAKE_CODEX_LOGIN_ACCOUNT_ID = 'acct-team-1';
    process.env.FAKE_CODEX_LOGIN_WORKSPACE = 'TeamAlpha';
    const stRight = await startLogin('renew', alpha.id);
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: stRight('redirect-r2') });
    await until(async () => (await loginState()).phase === 'done', 'matching renew succeeded');
    assert.notEqual(await readFile(alphaFile, 'utf8'), before);
    assert.equal((await api('GET', '/api/codex-accounts')).json.accounts.find((a) => a.id === alpha.id).availability.state, 'ready');

    process.env.FAKE_CODEX_LOGIN_EMAIL = 'other@example.test';
    const otherMember = await startLogin('renew', alpha.id);
    await api('POST', '/api/codex-accounts/login', { action: 'callback', url: otherMember('ok') });
    await until(async () => (await loginState()).phase === 'failed', 'wrong member rejected');
    assert.equal((await readCodexAuthMeta(alpha.id)).email, 'user@example.test');

    // 6. Remove managed workspace resets active default back to primary & prunes failover chain; primary cannot be removed.
    assert.equal((await api('PUT', '/api/prefs', { codexAccount: beta.id })).status, 200);
    assert.equal((await api('PUT', '/api/failover', { enabled: true, scope: 'all', chain: [{ runtime: 'codex' }, { runtime: `codex:${beta.id}` }] })).status, 200);
    assert.equal((await api('POST', '/api/codex-accounts/remove', { account: '' })).status, 400);
    const conv = (await api('POST', '/api/conversations', { runtime: `codex:${beta.id}` })).json.conversation.id;
    await writeFile(join(beta.id, 'config.toml'), '# owner settings');
    assert.equal((await api('POST', '/api/codex-accounts/remove', { account: beta.id })).status, 200);
    accounts = (await api('GET', '/api/codex-accounts')).json.accounts;
    assert.deepEqual(accounts.map((a) => a.name), ['user', 'TeamAlpha']);
    assert.equal(accounts.find((a) => a.active).primary, true);
    assert.deepEqual((await api('GET', '/api/failover')).json.failover.chain.map((e) => e.runtime), ['codex']);
    assert.equal(existsSync(join(beta.id, 'auth.json')), false);
    assert.equal(await readFile(join(beta.id, 'config.toml'), 'utf8'), '# owner settings');
    assert.equal((await api('POST', `/api/conversations/${conv}/messages`, { text: 'do not reroute' })).status, 409);
  } finally {
    for (const [k, v] of [['FAKE_CODEX_LOGIN_EMAIL', savedEnv.email], ['FAKE_CODEX_LOGIN_WORKSPACE', savedEnv.ws], ['FAKE_CODEX_LOGIN_ACCOUNT_ID', savedEnv.id], ['FAKE_CODEX_LOGIN_PLAN', savedEnv.plan], ['FAKE_CODEX_LOGIN_STATE', savedEnv.state]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    await ctx.app.close();
    await dirs.cleanup();
  }
});

for (const scope of ['all', 'codexChat']) test(`failover (${scope}) moves from exhausted Codex workspace 1 to Codex workspace 2`, async () => {
  const dirs = await makeDirs();
  const ws1 = join(dirs.root, 'codex-ws1');
  const ws2 = join(dirs.root, 'codex-ws2');
  await writeAuth(ws1, { email: 'user@example.test', plan: 'team', accountId: 'acct-1', workspaceName: 'TeamOne' });
  await writeAuth(ws2, { email: 'user@example.test', plan: 'team', accountId: 'acct-2', workspaceName: 'TeamTwo' });
  await writeFile(join(ws2, 'fake-codex-no-limit'), '1');

  const ctx = await startApp(dirs, {
    codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: ws1, codexEmail: '',
    codexAccounts: [{ id: 'ws2', name: 'TeamTwo', dir: ws2 }],
  });
  try {
    const cookie = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const fo = await api('PUT', '/api/failover', {
      enabled: true, scope, chain: [{ runtime: 'codex' }, { runtime: 'codex:ws2' }],
    });
    assert.equal(fo.status, 200, fo.text);

    const conv = (await api('POST', '/api/conversations', { runtime: 'codex' })).json.conversation.id;
    const sent = await api('POST', `/api/conversations/${conv}/messages`, { text: 'codex-limit' });
    assert.equal(sent.status, 201, sent.text);
    const ev1 = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
    assert.equal(finalStatus(ev1.events), 'transferred');

    await until(async () => {
      const c = (await api('GET', `/api/conversations/${conv}`)).json.conversation;
      const leaf = c.messages.find((m) => m.id === c.leafId);
      return leaf?.id !== sent.json.assistantMessage.id && leaf?.status === 'done';
    }, 'failover to ws2 completed', 10000);

    const c = (await api('GET', `/api/conversations/${conv}`)).json.conversation;
    const leaf = c.messages.find((m) => m.id === c.leafId);
    assert.equal(leaf.provider, 'codex');
    assert.equal(leaf.account, 'ws2');
    assert.equal(c.settings.provider, 'codex');
    assert.equal(c.settings.account, 'ws2');
    assert.ok(leaf.parts.some((p) => p.type === 'text' && p.text.includes('CODEX_OK:TeamTwo')));
    assert.ok(leaf.parts.some((p) => p.failover?.from === 'codex' && p.failover?.to === 'codex:ws2'));
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('CodexLogin split-URL buffering and concurrent start reuse one CLI', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'codex-main');
  process.env.FAKE_CODEX_SPLIT_URL = '1';
  try {
    const flow = new CodexLogin({ codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: primary }, {
      onSignedIn: async () => ({ email: 'a@test', workspaceName: 'W', label: 'W' }), log: { warn() {} },
    });
    const [a, b] = await Promise.all([flow.start(), flow.start()]);
    assert.equal(a.phase, 'starting');
    assert.equal(b.phase, 'starting');
    await until(() => flow.view().phase === 'awaiting_code', 'split URL parsed');
    assert.match(flow.view().url, /&scope=openid\+profile\+email$/);
    await flow.cancel();
    assert.equal(flow.view().phase, 'idle');
    const meta = await readCodexAuthMeta(join(dirs.root, 'missing'));
    assert.equal(meta.hasAuth, false);
  } finally {
    delete process.env.FAKE_CODEX_SPLIT_URL;
    await dirs.cleanup();
  }
});

test('CodexService persists account/read workspaceName across restarts and CodexLogin supports direct localhost callback', async () => {
  const dirs = await makeDirs();
  const wsDir = join(dirs.root, 'ws-real-shape');
  await writeAuth(wsDir, { email: 'user@example.test', plan: 'team', accountId: 'acct-real', workspaceName: '' });
  // Simulate real OpenAI auth.json (no workspace_name field) while app-server account/read knows workspaceName.
  await writeFile(join(wsDir, 'fake-codex-workspace-name'), 'TeamRealSpace');
  const cfg = { configDir: dirs.configDir, codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX], codexHome: wsDir, claudeCwd: dirs.root };
  try {
    await mkdir(dirs.configDir, { recursive: true });
    const svc1 = new CodexService(cfg, { dir: wsDir, accountId: wsDir });
    await svc1.load();
    assert.equal(svc1.workspaceName, '');
    await svc1.refresh();
    assert.equal(svc1.workspaceName, 'TeamRealSpace');
    // Allow async saveState() to flush.
    await until(async () => {
      const probe = new CodexService(cfg, { dir: wsDir, accountId: wsDir });
      await probe.load();
      return probe.workspaceName === 'TeamRealSpace';
    }, 'workspaceName persisted to state file');
    assert.equal((await svc1.noteFailure(new Error('usage limit reached'))).state, 'limit');
    const restarted = new CodexService(cfg, { dir: wsDir, accountId: wsDir });
    await restarted.load();
    assert.equal(restarted.availability.state, 'limit');
    assert.equal((await restarted.noteFailure(new Error('network unavailable'))).state, 'error');

    // Localhost auto-completion: browser hits 127.0.0.1:<port>/auth/callback directly without submitCallback.
    let adopted = null;
    const flow = new CodexLogin(cfg, {
      onSignedIn: async (dir) => { adopted = dir; return { email: 'local@example.test', workspaceName: 'TeamLocal', label: 'TeamLocal' }; },
      log: { warn() {} },
    });
    await flow.start();
    await until(() => flow.view().phase === 'awaiting_code', 'awaiting_code');
    const authUrl = new URL(flow.view().url);
    const redirectUri = new URL(authUrl.searchParams.get('redirect_uri'));
    const state = authUrl.searchParams.get('state');
    await new Promise((resolveReq, rejectReq) => {
      http.get(`${redirectUri.origin}${redirectUri.pathname}?code=local-ok&state=${encodeURIComponent(state)}`, { agent: false }, (res) => {
        res.resume();
        res.on('end', resolveReq);
      }).on('error', rejectReq);
    });
    await until(() => flow.view().phase === 'done', 'localhost auto-completed');
    assert.ok(adopted);
    assert.equal(flow.view().workspaceName, 'TeamLocal');
  } finally {
    await dirs.cleanup();
  }
});
