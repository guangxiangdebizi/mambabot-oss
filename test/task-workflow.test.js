import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { TaskScheduler } from '../src/schedule.js';
import { renderPrompt } from '../src/task-workflow.js';
import { deliverHook } from '../src/task-webhooks.js';
import { placeholdersIn, fillSnippet } from '../public/snippet-fill.js';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, login, request, startApp, until } from './helpers.js';

const root = { name: '采集', prompt: 'echo {{input.topic}}', dynamicPrompt: true, variables: { topic: '科技' }, cron: '0 8 * * *' };
const after = id => ({ name: '总结', prompt: '{{upstream.name}} / {{upstream.output}}', dynamicPrompt: true, scheduleKind: 'after', afterTaskId: id });

test('literal legacy prompts, one pass, nested input, missing keys and size limits', () => {
  const ctx = { now: new Date(2026, 11, 5, 9, 6), input: { topic: '{{time}}', list: [{ ok: false }] } };
  assert.equal(renderPrompt({ ...root, dynamicPrompt: false }, ctx), root.prompt);
  assert.equal(renderPrompt({ ...root, prompt: '{{ date }} {{time}} {{input.topic}} {{input.list.0.ok}}' }, ctx), '2026-12-05 09:06 {{time}} false');
  for (const key of ['input.noSuch', 'input.constructor', 'input.__proto__', 'upstream.output', 'now()']) {
    assert.throws(() => renderPrompt({ ...root, prompt: '{{' + key + '}}' }, ctx), /缺少/);
  }
  assert.throws(() => renderPrompt(after('a'), { ...ctx, upstream: { name: 'A', output: '1'.repeat(32000) } }), /超过/);
  assert.deepEqual(placeholdersIn('{{input.Item}} {{input.Item}} {{input.名称}}'), ['input.Item', 'input.名称']);
  assert.equal(fillSnippet('{{input.名称}}', { 'input.名称': '{{date}}' }), '{{date}}');
});

test('once → parallel children → grandchild, restart, duplicate completion and failover', async t => {
  const cfg = await makeDirs();
  t.after(cfg.cleanup);
  let now = new Date('2026-12-21T00:00:00Z');
  const fired = [];
  async function open() {
    const s = new TaskScheduler({ cfg, now: () => now });
    await s.load();
    s.fire = async task => {
      fired.push(task.prompt);
      return { runId: 'r' + fired.length, conversationId: 'c' + fired.length };
    };
    return s;
  }
  let s = await open();
  const a = await s.create({ ...root, cron: '', scheduleKind: 'once', runAt: '2026-12-21T00:01:00Z' });
  const b = await s.create(after(a.id));
  const c = await s.create(after(b.id));
  const d = await s.create(after(a.id));
  const e = await s.create({ ...after(a.id), enabled: false });
  await assert.rejects(s.update(a.id, after(c.id)), /循环/);
  await assert.rejects(s.update(a.id, { projectId: 'new' }), /工作空间/);
  await assert.rejects(s.create({ ...after(a.id), projectId: 'x' }), /工作空间/);
  await assert.rejects(s.remove(b.id), /下游/);
  now = new Date('2026-12-21T00:02:00Z');
  await s.tick();
  assert.equal(a.enabled, false);
  s.runLog.alias('r1', 'moved');
  await s.runLog.writeChain;
  s = await open();
  assert.equal(s.get(b.id).nextRunAt, null);
  const done = { status: 'done', output: '报告 {{date}}' };
  await Promise.all(['moved', 'r1'].map(id => s.recordRunResult(a.id, id, done)));
  assert.deepEqual(fired, ['echo 科技', '采集 / 报告 {{date}}', '采集 / 报告 {{date}}']);
  assert.equal(s.runsFor(b.id)[0].parentRunId, 'r1');
  assert.equal(s.runsFor(e.id).length, 0);
  await s.recordRunResult(b.id, 'r2', done);
  assert.equal(s.runsFor(c.id)[0].trigger, 'after');
  await s.recordRunResult(d.id, 'r3', { status: 'error' });
  await s.runLog.writeChain;
});

test('failure, timeout, stop, revoked delivery and failed child do not run unintended actions', async t => {
  const cfg = await makeDirs();
  t.after(cfg.cleanup);
  const s = new TaskScheduler({ cfg, log: { warn() {} } });
  await s.load();
  let runs = 0;
  s.fire = async () => ({ runId: String(++runs), conversationId: String(runs) });
  const a = await s.create(root);
  const invalid = await s.create({ ...after(a.id), prompt: '{{input.missing}}' });
  const b = await s.create(after(a.id));
  const deliveries = [];
  s.deliver = async (hook, event) => deliveries.push(event);
  await s.configureHook(a.id, { action: 'connect', url: 'https://example.com/old' });
  for (const status of ['error', 'timeout', 'stopped']) {
    await s.runNow(a.id);
    await s.recordRunResult(a.id, String(runs), { status });
  }
  assert.equal(runs, 3);
  await s.runNow(a.id);
  await s.configureHook(a.id, { action: 'connect', url: 'https://example.com/new' });
  await s.recordRunResult(a.id, '4', { status: 'done', output: 'old' });
  assert.equal(deliveries.length, 0);
  assert.equal(s.runsFor(invalid.id)[0].status, 'error');
  assert.equal(s.runsFor(b.id).length, 1);
  await s.runNow(a.id);
  await s.recordRunResult(a.id, String(runs), { status: 'done', output: 'new' });
  assert.deepEqual(deliveries.map(x => x.output), ['new']);
  await s.runLog.writeChain;
});

test('task-only bearer, request isolation, idempotency, one-time disclosure and revocation', async t => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs, { durableRuns: false });
  t.after(async () => { await app.close(); await dirs.cleanup(); });
  const cookie = await login(port, password);
  await app.catalog.probing;
  const a = (await app.taskMcp.call('create_scheduled_task', { ...root, scheduleKind: 'webhook', cron: '' })).created;
  const b = (await app.taskMcp.call('create_scheduled_task', after(a.id))).created;
  const config = '/api/tasks/' + a.id + '/hook';
  const hook = '/api/task-hooks/' + a.id;
  const owner = body => request(port, 'POST', config, { cookie, body });
  assert.equal((await request(port, 'POST', config, { body: { action: 'issue' } })).status, 401);
  const { token } = (await owner({ action: 'issue' })).json;
  const headers = { Authorization: 'Bearer ' + token, 'Idempotency-Key': 'flow-1', Origin: null };
  const call = (path = hook) => request(port, 'POST', path, { headers, body: { topic: 'robot', prompt: 'override', permissionMode: 'override' } });
  assert.equal((await request(port, 'POST', hook, { cookie, body: {} })).status, 401);
  assert.equal((await call('/api/task-hooks/' + b.id)).status, 401);
  assert.equal((await owner({ action: 'connect', url: 'http://localhost/test' })).status, 400);
  const sent = [];
  app.scheduler.deliver = async (_, event) => sent.push(event);
  await owner({ action: 'connect', url: 'https://example.org/hidden-path', secret: 'private-value' });
  const r = await call();
  assert.equal(r.status, 202, r.text);
  const replay = await call();
  assert.equal(replay.json.duplicate, true);
  assert.equal(replay.json.runId, r.json.runId);
  await until(() => app.scheduler.get(b.id).lastStatus === 'done', 'webhook → CLI → downstream');
  assert.equal(app.scheduler.runsFor(a.id).length, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].output, /echo:echo robot/);
  const tasks = (await request(port, 'GET', '/api/tasks', { cookie })).text;
  const privateFile = await readFile(join(dirs.dataDir, 'task-webhooks.json'), 'utf8');
  assert.ok(!privateFile.includes(token));
  assert.ok(!tasks.includes(token) && !tasks.includes('hidden-path') && !tasks.includes('private-value'));
  assert.equal(app.scheduler.get(a.id).permissionMode, 'inherit');
  await app.scheduler.update(a.id, { enabled: false });
  assert.equal((await call()).status, 409);
  await owner({ action: 'revoke' });
  assert.equal((await call()).status, 401);
});

test('outbound blocks mixed DNS, pins connection, refuses redirects and sends only event payload', async () => {
  const cfg = { url: 'https://example.org/hook' };
  const event = { runId: 'run', output: 'text' };
  const ip = { address: '93.184.216.34', family: 4 };
  await assert.rejects(deliverHook(cfg, event, async () => [ip, { address: '127.0.0.1', family: 4 }]), /公网/);
  for (const statusCode of [204, 302]) {
    const promise = deliverHook(cfg, event, async () => [ip], (url, opts, respond) => {
      assert.equal(url.href, cfg.url);
      opts.lookup(url.hostname, {}, (_, address) => assert.equal(address, ip.address));
      assert.equal(opts.headers['Idempotency-Key'], event.runId);
      const req = new EventEmitter();
      req.end = data => { assert.deepEqual(JSON.parse(data), event); respond({ statusCode, destroy() {} }); };
      return req;
    });
    if (statusCode === 302) await assert.rejects(promise, /未接收/);
    else await promise;
  }
});

test('a task with its own backup moves the moment its account runs out, then hands on', async (t) => {
  const dirs = await makeDirs();
  const codex = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
  const { app, port, password } = await startApp(dirs, { codexBin: process.execPath, codexPrefixArgs: [codex], codexHome: dirs.root });
  t.after(async () => { await app.close(); await dirs.cleanup(); });
  const c = await client({ app, port, password });
  await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'codex models');
  await app.catalog.probing;
  const call = (name, args) => app.taskMcp.call(name, args);
  const backup = { runtime: 'codex', model: 'codex-test', effort: 'high' };
  const settled = async (convId, count) => until(async () => {
    const conv = await c.conv(convId);
    const replies = conv.messages.filter((m) => m.role === 'assistant');
    return !conv.run && replies.length >= count && replies.every((m) => !['running', 'stopping'].includes(m.status)) && replies;
  }, `${count} settled replies`);

  await assert.rejects(call('create_scheduled_task', { ...root, fallback: { runtime: 'nowhere' } }), /没有这个后备/);
  await assert.rejects(call('create_scheduled_task', { ...root, runtime: 'codex', fallback: backup }), /同一个服务/);
  await assert.rejects(call('create_scheduled_task', { ...root, fallback: { ...backup, effort: 'max' } }), /推理强度/);

  const a = (await call('create_scheduled_task', { name: '文案', prompt: 'claude-limit 写稿', cron: '0 3 * * *', runtime: 'claude', fallback: backup })).created;
  assert.deepEqual(a.fallback, backup);
  const b = (await call('create_scheduled_task', { name: '制片', prompt: '开拍', scheduleKind: 'after', afterTaskId: a.id, runtime: 'claude' })).created;
  await assert.rejects(call('update_scheduled_task', { id: a.id, runtime: 'codex' }), /同一个服务/);

  // The global chain stays off: the task's backup is enough, and nothing else is started to watch.
  assert.equal((await c.api('GET', '/api/failover')).failover.enabled, false);
  await call('run_scheduled_task', { id: a.id });
  const replies = await settled(app.scheduler.get(a.id).lastConversationId, 2);
  assert.deepEqual(replies.map((m) => [m.provider, m.status]), [['claude', 'transferred'], ['codex', 'done']]);
  assert.equal(replies[1].requested.effort, 'high');
  await until(() => app.scheduler.get(b.id).lastStatus === 'done', 'the chain goes on after the backup');
  assert.equal(app.scheduler.runsFor(a.id).length, 1);
  assert.equal(app.scheduler.runsFor(a.id)[0].status, 'done');

  // The owner goes on in the task's chat on the task's service: the backup still covers it.
  const own = (await call('create_scheduled_task', { name: '制片', prompt: '开始', cron: '0 3 * * *', runtime: 'claude', fallback: backup })).created;
  await call('run_scheduled_task', { id: own.id });
  const convId = app.scheduler.get(own.id).lastConversationId;
  const [first] = await settled(convId, 1);
  await c.api('POST', `/api/conversations/${convId}/messages`, { text: 'claude-limit 继续', parentId: first.id });
  const after3 = await settled(convId, 3);
  assert.deepEqual(after3.map((m) => [m.provider, m.status]), [['claude', 'done'], ['claude', 'transferred'], ['codex', 'done']]);

  // Without a backup a chat keeps its error, as before.
  const plain = await c.start('claude-limit 普通聊天');
  assert.deepEqual((await settled(plain.id, 1)).map((m) => m.status), ['error']);

  // Listings cut long prompts; one task by id has all of it.
  await call('update_scheduled_task', { id: own.id, prompt: '长'.repeat(2000), fallback: null });
  const row = (await call('list_scheduled_tasks', {})).tasks.find((x) => x.id === own.id);
  assert.deepEqual([row.prompt, row.promptPreview.length, row.promptLength, 'fallback' in row], [undefined, 300, 2000, false]);
  const { task } = await call('list_scheduled_tasks', { id: own.id });
  assert.deepEqual([task.prompt.length, task.fallback], [2000, null]);
  await assert.rejects(call('list_scheduled_tasks', { id: 'missing' }), /不存在/);
});
