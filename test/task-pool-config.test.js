import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from '../src/fsutil.js';
import { TaskMcp, TaskScheduler } from '../src/schedule.js';
import { idOfRuntime, parseRuntime } from '../src/runtimes.js';
import { poolMember } from '../src/task-pool-config.js';
import { client, makeDirs, request, startApp, until } from './helpers.js';

const config = {
  name: 'Morning check', prompt: 'Read the updates', cron: '0 9 * * *', enabled: false,
  runtime: 'codex', model: 'codex-test', effort: 'high', accountPool: ['codex:a', 'codex:b'],
};

function fixture(cfg) {
  const scheduler = new TaskScheduler({ cfg });
  const services = new Map();
  const ids = Array.from({ length: 26 }, (_, i) => 'codex:' + String.fromCharCode(97 + i));
  for (const id of ['codex', ...ids]) {
    const accountId = parseRuntime(id).account;
    const chatgptAccountId = 'ws-' + (accountId || 'main');
    services.set(id, {
      authState: 'ready', custom: false, remote: false, accountId, chatgptAccountId,
      who: 'codex|same@example.test|' + chatgptAccountId, efforts: ['low', 'high'],
    });
  }
  scheduler.resolveRuntime = id => id === 'codex:alias' ? parseRuntime('codex:a')
    : id === 'codex:gone' ? null : parseRuntime(id);
  scheduler.serviceOf = key => services.get(key);
  scheduler.validateModel = (model, effort, key) => {
    if (!model || !services.has(key)) return null;
    return { value: 'codex-test', efforts: services.get(key).efforts };
  };
  return { scheduler, services, ids, mcp: new TaskMcp({ scheduler }) };
}

test('pool is opt-in, requires exact local subscriptions and pins explicit choices', () => {
  const { scheduler, services, ids } = fixture({ dataDir: '.' });
  const clean = fields => scheduler.clean({ ...config, ...fields });
  const stored = clean({ accountPool: [...ids, ...ids] });
  assert.deepEqual(stored.accountPool, ids);
  assert.equal(poolMember('codex', stored, scheduler), null, 'anchor is not implicitly a member');
  for (const id of ids) assert.equal(idOfRuntime(poolMember(id, stored, scheduler)), id);
  for (const accountPool of [[], 0, false, 'codex', {}, [null], [1], [['codex']], ['codex:gone'],
    ['codex:alias'], ['codex@pc'], ['claude'], ['webhook:x'], ['codex:'], ['codex', 'codex:missing']]) {
    assert.throws(() => clean({ accountPool }), /账号池/);
  }
  for (const fields of [{ runtime: 'claude' }, { runtime: 'codex@pc' }, { runtime: 'webhook:x' },
    { runtime: 'codex:alias' }, { fallback: { runtime: 'codex:a' } }, { effort: null }, { model: null },
    { model: [config.model] }, { effort: ['high'] }, { model: 'other' }, { effort: 'auto' }]) assert.throws(() => clean(fields));
  for (const invalid of [{ custom: true }, { remote: true }, { authState: 'logged_out' }, { who: null }, { who: '  ' },
    { who: services.get('codex:a').who }, { accountId: null }, { chatgptAccountId: '' }, { efforts: ['low'] }]) {
    const before = services.get('codex:b');
    services.set('codex:b', { ...before, ...invalid });
    assert.throws(() => clean({}));
    assert.equal(poolMember('codex:b', stored, scheduler), null);
    services.set('codex:b', before);
  }
  services.get('codex:c').efforts = [];
  assert.deepEqual(clean({ accountPool: ['codex:c'], effort: null }).accountPool, ['codex:c']);
});

test('MCP and restart preserve bindings without exposing hashes, broadening a pool or erasing a stale member', async t => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const { mcp, scheduler } = fixture(dirs);
  const { created } = await mcp.call('create_scheduled_task', config);
  assert.deepEqual(created.accountPool, config.accountPool);
  assert.equal('poolIdentities' in created, false);
  const id = created.id;
  const list = await mcp.call('list_scheduled_tasks');
  assert.deepEqual(list.tasks[0].accountPool, config.accountPool);
  assert.equal('poolIdentities' in scheduler.list()[0], false);
  const saved = JSON.parse(await readFile(scheduler.path, 'utf8')).tasks[0];
  assert.equal(JSON.stringify(saved).includes('same@example.test'), false);
  assert.equal(Object.keys(saved.poolIdentities).length, 2);
  const next = fixture(dirs);
  await next.scheduler.load();
  const task = next.scheduler.get(id);
  assert.deepEqual(task.poolIdentities, saved.poolIdentities);
  const edit = fields => next.mcp.call('update_scheduled_task', { id, ...fields });
  await assert.rejects(edit({ effort: null }), /推理强度/);
  await assert.rejects(edit({ runtime: 'claude' }), /账号池/);
  await assert.rejects(edit({ fallback: { runtime: 'codex:a' } }), /后备/);
  assert.deepEqual((await edit({ effort: 'low' })).updated.accountPool, config.accountPool);
  const member = name => poolMember(name, task, next.scheduler);
  assert.equal(member('codex:a').account, 'a');
  assert.equal(poolMember('codex:a', { ...task, poolIdentities: null }, next.scheduler), null);
  next.services.get('codex:a').who = 'codex|new@example.test|ws-a';
  assert.equal(member('codex:a'), null);
  assert.equal(member('codex:b').account, 'b');
  assert.equal(member('codex'), null);
  await edit({ enabled: false, name: 'Paused' });
  await assert.rejects(edit({ accountPool: config.accountPool }), /登录身份/);
  assert.deepEqual(task.poolIdentities, saved.poolIdentities);
  await edit({ accountPool: ['codex:b'] });
  await edit({ accountPool: config.accountPool });
  assert.equal(member('codex:a').account, 'a');
  const { updated } = await edit({ accountPool: null, fallback: { runtime: 'codex:b' } });
  assert.equal(updated.accountPool, undefined);
  assert.equal(updated.fallback.runtime, 'codex:b');
  assert.equal(task.poolIdentities, null);
  assert.equal(member('codex:b'), null);
  await assert.rejects(edit({ accountPool: ['codex:a'] }), /后备/);
  const pooled = await edit({ accountPool: ['codex:a'], fallback: null });
  assert.deepEqual(pooled.updated.accountPool, ['codex:a']);
  assert.equal(pooled.updated.fallback, null);
});

test('HTTP task editor and runtime list agree on opt-in Codex profiles', async t => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  const codexHome = join(dirs.root, 'codex');
  const team = join(codexHome + '-profiles', 'p-two');
  for (const [dir, account_id] of [[codexHome, 'one'], [team, 'two']]) {
    await mkdir(dir, { recursive: true });
    await writeJsonAtomic(join(dir, 'auth.json'), { email: 'same@example.test', plan: 'team', account_id });
  }
  const cli = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const ctx = await startApp(dirs, { codexHome, codexBin: process.execPath, codexPrefixArgs: [cli], codexEmail: '' });
  try {
    const expected = ['codex', 'codex:' + team];
    await until(() => expected.every(id => ctx.app.scheduler.hasModels(id)), 'local subscription models');
    const unauth = await request(ctx.port, 'POST', '/api/tasks', { body: { ...config, accountPool: expected } });
    assert.equal(unauth.status, 401);
    const rpc = await request(ctx.port, 'POST', '/internal/mcp/tasks', {
      body: { id: 1, method: 'tools/call', params: { name: 'create_scheduled_task', arguments: { ...config, accountPool: expected } } },
    });
    assert.equal(rpc.status, 401);
    assert.equal(ctx.app.scheduler.tasks.length, 0);
    const c = await client(ctx);
    const ids = (await c.api('GET', '/api/models')).runtimes.filter(r => r.poolEligible).map(r => r.id);
    assert.deepEqual(ids, expected);
    const tool = await ctx.app.taskMcp.call('list_scheduled_tasks');
    assert.deepEqual(tool.runtimes.filter(r => r.poolEligible).map(r => r.runtime), expected);
    const result = await c.api('POST', '/api/tasks', { ...config, accountPool: ids });
    assert.equal(JSON.stringify(result).includes('poolIdentities'), false);
    const url = '/api/tasks/' + result.task.id;
    const bad = await request(ctx.port, 'PATCH', url, { cookie: c.cookie, body: { accountPool: ['codex@pc'] } });
    assert.equal(bad.status, 400);
    const edited = await c.api('PATCH', url, { name: 'Renamed' });
    assert.deepEqual(edited.tasks[0].accountPool, ids);
    const svc = ctx.app.scheduler.serviceOf(ids[1]);
    svc.chatgptAccountId = 'changed';
    const changed = await request(ctx.port, 'PATCH', url, { cookie: c.cookie, body: { accountPool: ids } });
    assert.equal(changed.status, 400);
    assert.match(changed.json.error, /登录身份/);
    assert.equal(poolMember(ids[1], ctx.app.scheduler.get(result.task.id), ctx.app.scheduler), null);
    const reset = await c.api('PATCH', url, { accountPool: null });
    assert.equal(reset.tasks[0].accountPool, null);
  } finally { await ctx.app.close(); }
});
