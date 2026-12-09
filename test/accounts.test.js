import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { claudeEnv, isClaudeAuthenticated, parseClaudeAccounts } from '../src/claude-accounts.js';
import { login, makeDirs, readEvents, request, startApp, textOf } from './helpers.js';

test('claude accounts: names and absolute dirs; the default dir runs without CLAUDE_CONFIG_DIR', () => {
  assert.deepEqual(parseClaudeAccounts('主账号|~/.claude, 第二个 | ~/.claude-2 ,bad,|/x,rel|claude-3,dup|/home/u/.claude-2', '/home/u'), [
    { id: '/home/u/.claude', name: '主账号', dir: null },
    { id: '/home/u/.claude-2', name: '第二个', dir: '/home/u/.claude-2' },
  ]);
  assert.deepEqual(parseClaudeAccounts(undefined, '/home/u'), []);

  const saved = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = '/elsewhere';
  try {
    assert.equal(claudeEnv(undefined).CLAUDE_CONFIG_DIR, '/elsewhere', 'no accounts: environment untouched');
    assert.equal('CLAUDE_CONFIG_DIR' in claudeEnv(null), false);
    assert.equal(claudeEnv('/home/u/.claude-2').CLAUDE_CONFIG_DIR, '/home/u/.claude-2');
    assert.equal(claudeEnv(null).NO_COLOR, '1');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved;
  }

  const savedTz = process.env.TZ;
  const savedClaudeTz = process.env.AW_CLAUDE_TZ;
  process.env.TZ = 'Asia/Shanghai';
  delete process.env.AW_CLAUDE_TZ;
  try {
    assert.equal(claudeEnv(null).TZ, 'Asia/Shanghai', 'unset AW_CLAUDE_TZ keeps server TZ');
    process.env.AW_CLAUDE_TZ = 'America/Los_Angeles';
    assert.equal(claudeEnv(null).TZ, 'America/Los_Angeles');
    assert.equal(claudeEnv(null, { TZ: 'UTC' }).TZ, 'UTC', 'explicit extra TZ wins');
    process.env.AW_CLAUDE_TZ = 'system';
    assert.equal('TZ' in claudeEnv(null), false, 'system drops server TZ to follow OS timezone');
    process.env.AW_CLAUDE_TZ = 'HOST';
    assert.equal('TZ' in claudeEnv(null), false, 'host drops server TZ case-insensitively');
  } finally {
    if (savedTz === undefined) delete process.env.TZ; else process.env.TZ = savedTz;
    if (savedClaudeTz === undefined) delete process.env.AW_CLAUDE_TZ; else process.env.AW_CLAUDE_TZ = savedClaudeTz;
  }
});

let dirs;
let ctx;
let cookie;
let main;
let second;

before(async () => {
  dirs = await makeDirs();
  const projects = join(dirs.root, 'projects-shared');
  main = join(dirs.root, 'acct-main');
  second = join(dirs.root, 'acct-second');
  await mkdir(projects);
  await mkdir(main);
  await mkdir(second);
  await symlink(projects, join(main, 'projects'));
  ctx = await startApp(dirs, {
    claudeProjectsDir: projects,
    claudeAccounts: parseClaudeAccounts(`主账号|${main},第二个|${second}`, '/nonexistent-home'),
  });
  cookie = await login(ctx.port, ctx.password);
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });

async function whoami() {
  const conv = (await api('POST', '/api/conversations', {})).json.conversation.id;
  const sent = await api('POST', `/api/conversations/${conv}/messages`, { text: 'whoami?' });
  assert.equal(sent.status, 201, sent.text);
  const { events } = await readEvents(ctx.port, `/api/conversations/${conv}/events?run=${sent.json.run.id}&after=0`, cookie);
  return textOf(events);
}

test('switching the Claude account moves replies and usage to it', async () => {
  assert.equal((await request(ctx.port, 'GET', '/api/claude-accounts')).status, 401);
  let list = (await api('GET', '/api/claude-accounts')).json.accounts;
  assert.deepEqual(list.map((a) => [a.name, a.active, a.sharedHistory]), [['主账号', true, true], ['第二个', false, false]]);
  assert.equal(await whoami(), `config=${main}`);
  assert.equal((await api('GET', '/api/account')).json.account.email, 'acct-main@example.test');

  assert.equal((await api('PUT', '/api/prefs', { claudeAccount: '/nope' })).status, 400);
  const put = await api('PUT', '/api/prefs', { claudeAccount: second });
  assert.equal(put.status, 200, put.text);
  list = (await api('GET', '/api/claude-accounts')).json.accounts;
  assert.deepEqual(list.map((a) => a.active), [false, true]);
  assert.equal(await whoami(), `config=${second}`);
  const acct = (await api('GET', '/api/account')).json;
  assert.equal(acct.account.email, 'acct-second@example.test');
  assert.equal(acct.claudeAccount, second);
});

test('unauthenticated secondary Claude accounts (zombie slots) stay hidden until signed in', async () => {
  assert.equal(isClaudeAuthenticated({ email: null, plan: null, provider: 'firstParty' }), false);
  assert.equal(isClaudeAuthenticated({ email: 'a@b.test', plan: null, provider: 'firstParty' }), true);
  assert.equal(isClaudeAuthenticated({ email: null, plan: null, provider: 'bedrock' }), true);

  const d = await makeDirs();
  const m1 = join(d.root, 'claude-primary');
  const z2 = join(d.root, 'claude2-zombie');
  await mkdir(m1);
  await mkdir(z2);
  process.env.FAKE_UNLOGGED_DIRS = z2;
  const c = await startApp(d, {
    claudeAccounts: parseClaudeAccounts(`主账号|${m1},claude2|${z2}`, '/nonexistent-home'),
  });
  try {
    const ck = await login(c.port, c.password);
    const call = (method, path, body) => request(c.port, method, path, { body, cookie: ck });
    const accounts = (await call('GET', '/api/claude-accounts')).json.accounts;
    assert.deepEqual(accounts.map((a) => a.name), ['主账号'], 'unlogged-in claude2 is hidden');
    const models = (await call('GET', '/api/models')).json;
    assert.deepEqual(models.runtimes.map((r) => [r.id, r.name]), [[`claude:${m1}`, 'Claude']]);
    assert.match(models.runtimes[0].detail, /claude-primary@example\.test/);
    const prov = (await call('GET', '/api/providers')).json.providers[0];
    assert.match(prov.email, /claude-primary@example\.test · Claude Pro/);
    assert.equal((await call('PUT', '/api/prefs', { claudeAccount: z2 })).status, 400);
    assert.equal((await call('GET', `/api/account?runtime=${encodeURIComponent(`claude:${z2}`)}`)).status, 400);
  } finally {
    delete process.env.FAKE_UNLOGGED_DIRS;
    await c.app.close();
    await d.cleanup();
  }
});
