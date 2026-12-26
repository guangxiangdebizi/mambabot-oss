// Agents on other platforms through the whole app: in a chat, for a scheduled task, across a restart,
// after they were removed, and next to the switches that must leave them alone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, makeDirs, rawPost, request, startApp, until } from './helpers.js';
import { TASK_ID, fakeFeishu } from './fixtures/fake-feishu.mjs';

const CODEX = fileURLToPath(new URL('./fixtures/fake-codex.mjs', import.meta.url));
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup(t, overrides = {}) {
  const feishu = await fakeFeishu();
  const dirs = await makeDirs();
  const apps = [];
  const open = async () => {
    const ctx = await startApp(dirs, { agentTransport: feishu.transport, maxRuns: 6, ...overrides });
    apps.push(ctx.app);
    const c = await client(ctx);
    // Read from the CLI after the start; without it a chat or task on Claude is refused.
    await until(async () => (await c.api('GET', '/api/models')).runtimes[0].models.length, 'the models of Claude');
    return { ctx, app: ctx.app, c };
  };
  t.after(async () => {
    for (const app of apps) await app.close().catch(() => {});
    await feishu.close();
    await dirs.cleanup().catch(() => {});
  });
  const { ctx, app, c } = await open();
  const h = {
    feishu, dirs, ctx, app, c, open,
    add: async (answer, extra = {}) => {
      const { url, token, entry } = feishu.trigger(answer);
      const { agent } = await c.api('POST', '/api/webhook-agents', { kind: 'aily', org: '公司', name: `智能体${feishu.count = (feishu.count || 0) + 1}`, url, token, ...extra });
      return Object.assign(agent, { shown: `${agent.id}@${agent.rev}`, secrets: [url, token, new URL(url).pathname, url.split('/').at(-1)], entry });
    },
    /** What the server says to a request, whatever its status. */
    ask: (method, path, body, on = ctx) => request(on.port, method, path, { body, cookie: c.cookie }),
    start: async (agent, text, extra = {}) => {
      const { conversation, assistantMessage, run } = await c.api('POST', '/api/conversations', { runtime: agent.runtime, message: { text }, confirmed: agent.shown, ...extra });
      return { id: conversation.id, first: assistantMessage, run };
    },
    /** The last reply once it is over. */
    settled: async (id, on = c) => {
      await until(async () => !(await on.conv(id)).run, 'the reply is over');
      return on.reply(id);
    },
  };
  return h;
}

test('a chat asks once where the message goes, sends exactly its text, and nothing else ever', async (t) => {
  const { feishu, c, add, ask, start, settled } = await setup(t);
  const other = await c.start('你好');
  await settled(other.id);
  const agent = await add('echo');
  const text = `看看这个对话 http://127.0.0.1/#${other.id}\n"引号" {{text}}`;

  const refused = await ask('POST', '/api/conversations', { runtime: agent.runtime, message: { text } });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json.confirmSend, { shown: agent.shown, label: agent.label, host: 'tenant.feishu.cn', text, again: false });
  assert.equal(feishu.requests.length, 0);
  assert.equal((await c.api('GET', '/api/conversations')).conversations.length, 1, 'no empty chat is left behind');

  const { id } = await start(agent, text);
  const reply = await settled(id);
  assert.deepEqual([reply.status, reply.parts, reply.delivery.to], ['done', [{ type: 'text', text: `收到：${text}` }], agent.label]);
  assert.deepEqual(feishu.requests.map((r) => r.body), [{ input: text }], 'no history, no rules, no note on the linked chat');

  // The next one is asked about again, until the owner says it need not be.
  const next = { text: '第二条', parentId: reply.id };
  assert.equal((await ask('POST', `/api/conversations/${id}/messages`, next)).json.confirmSend.text, '第二条');
  await c.api('POST', `/api/conversations/${id}/messages`, { ...next, confirmed: agent.shown, dontAskAgain: true });
  const second = await settled(id);
  await c.api('POST', `/api/conversations/${id}/messages`, { text: '第三条', parentId: second.id });
  const third = await settled(id);
  assert.deepEqual(feishu.requests.slice(1).map((r) => r.body.input), ['第二条', '第三条']);
  const fork = await c.api('POST', `/api/conversations/${id}/fork`, {});
  assert.equal((await ask('POST', `/api/conversations/${fork.conversation.id}/messages`, { text: 'x', parentId: (await c.conv(fork.conversation.id)).leafId })).status, 409, 'another chat is asked for itself');

  // The same agent at another address is not what was agreed to.
  const moved = feishu.trigger('echo');
  await c.api('PATCH', `/api/webhook-agents/${agent.id}`, { url: moved.url, token: moved.token });
  assert.equal((await ask('POST', `/api/conversations/${id}/messages`, { text: '第四条', parentId: third.id })).status, 409);
  assert.equal((await ask('POST', `/api/conversations/${id}/messages`, { text: '第四条', parentId: third.id, confirmed: agent.shown })).status, 409, 'nor is what was shown before');
  assert.equal(feishu.requests.length, 3);
});

test('attachments are refused before anything is sent', async (t) => {
  const { feishu, ctx, c, add, ask } = await setup(t);
  const agent = await add('echo');
  const { json } = await rawPost(ctx.port, '/api/uploads', Buffer.from('hello'), { Cookie: c.cookie, 'Content-Type': 'text/plain', 'X-File-Name': 'a.txt' });
  const got = await ask('POST', '/api/conversations', { runtime: agent.runtime, message: { text: '看附件', attachments: [json.attachment.id] }, confirmed: agent.shown });
  assert.deepEqual([got.status, got.json.error], [400, '外部智能体只收文字，附件发不过去。去掉附件再发']);
  assert.equal(feishu.requests.length, 0);
  assert.equal((await c.api('GET', '/api/conversations')).conversations.length, 0);
});

test('taken is not done: 已提交 with the task id, for the page, the list, the notice and the next AI', async (t) => {
  const { app, c, add, start, settled } = await setup(t);
  const agent = await add('async', { link: 'https://applink.feishu.cn/chat/7' });
  const { id } = await start(agent, '写日报');
  const reply = await settled(id);
  assert.equal(reply.status, 'submitted');
  assert.deepEqual([reply.delivery.taskId, reply.delivery.link, reply.error, reply.parts], [TASK_ID, 'https://applink.feishu.cn/chat/7', undefined, []]);
  assert.ok(Math.abs(Date.now() - Date.parse(reply.delivery.sentAt)) < 60_000);
  assert.match(reply.delivery.note, /对方已收下/);
  const [notice] = app.notifications.list().items;
  assert.match(notice.title, /^已提交：/);
  const usage = app.usageLedger.records?.at(-1) || null;
  if (usage) assert.equal(usage.status, 'submitted');

  await c.api('POST', `/api/conversations/${id}/messages`, { text: 'echo 接着', runtime: 'claude', parentId: reply.id });
  const claude = await settled(id);
  assert.equal(claude.status, 'done');
  const carried = JSON.stringify((await c.conv(id)).messages.find((m) => m.id === claude.id).parts);
  assert.match(carried, /外部智能体/);
});

test('sending again is always asked about, and is the only way it happens', async (t) => {
  const { feishu, c, add, ask, start, settled } = await setup(t);
  const agent = await add('drop');
  const { id } = await start(agent, '付款', { dontAskAgain: true });
  const reply = await settled(id);
  assert.deepEqual([reply.status, (await c.conv(id)).activityState], ['unknown', 'error']);
  assert.match(reply.error, /不确定对方有没有收到/);
  await pause(300);
  assert.equal(feishu.requests.length, 1);
  const again = { userMessageId: reply.parentId };
  const refused = await ask('POST', `/api/conversations/${id}/regenerate`, again);
  assert.deepEqual([refused.status, refused.json.confirmSend.again], [409, true], 'also where nothing is asked any more');
  agent.entry.answer = (_req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: { code: '0', data: { r: '好了' } }, status_code: '0' })); };
  await c.api('POST', `/api/conversations/${id}/regenerate`, { ...again, confirmed: agent.shown });
  assert.equal((await settled(id)).parts[0].text, '好了');
  assert.equal(feishu.requests.length, 2);
});

test('what never left, or went to somebody else, is no repeat', async (t) => {
  const { feishu, c, add, ask, start, settled } = await setup(t);
  const agent = await add('echo');
  feishu.unknown.add('tenant.feishu.cn');
  const { id } = await start(agent, '发一次');
  const reply = await settled(id);
  assert.deepEqual([reply.status, reply.error, reply.delivery.sentAt], ['error', '没有发出去：找不到这个地址的服务器。', undefined]);
  feishu.unknown.clear();
  const once = await ask('POST', `/api/conversations/${id}/regenerate`, { userMessageId: reply.parentId });
  assert.equal(once.json.confirmSend.again, false);

  const { conversation, assistantMessage, run } = await c.api('POST', '/api/conversations', { message: { text: '先问 Claude' } });
  await c.follow(conversation.id, run.id);
  const moved = { userMessageId: assistantMessage.parentId, runtime: agent.runtime, model: agent.id };
  const refused = await ask('POST', `/api/conversations/${conversation.id}/regenerate`, moved);
  assert.deepEqual([refused.status, refused.json.confirmSend.again], [409, false]);
  await c.api('POST', `/api/conversations/${conversation.id}/regenerate`, { ...moved, confirmed: agent.shown });
  assert.equal((await settled(conversation.id)).parts[0].text, '收到：先问 Claude');
  assert.deepEqual(feishu.requests.map((r) => r.text), ['{"input":"先问 Claude"}'], 'its text, without what Claude said');
});

test('while one is waited for, nothing joins it and nothing else is sent; stopping says what stopping can', async (t) => {
  const { feishu, c, add, ask, start, settled } = await setup(t);
  const agent = await add('slow');
  const { id } = await start(agent, '慢慢来');
  await until(() => feishu.requests.length === 1, 'it was sent');
  for (const [path, body] of [['followups', { text: '再加一句' }], ['steer', { text: '改主意了' }]]) {
    const got = await ask('POST', `/api/conversations/${id}/${path}`, body);
    assert.deepEqual([got.status, got.json.error], [409, '外部智能体一次只收一条。等这条有回应，或先点停止，再发送'], path);
  }
  assert.ok((await c.conv(id)).run, 'and it is still waited for');
  await c.api('POST', `/api/conversations/${id}/stop`, {});
  const reply = await settled(id);
  assert.deepEqual([reply.status, reply.delivery.note], ['stopped', '对方可能已经收到，那边的执行这里停不了。']);
  assert.equal(feishu.requests.length, 1);
});

for (const how of ['ended in order', 'gone without a word']) {
  test(`a restart while the answer is awaited (${how}): nobody knows, and it is not sent again`, async (t) => {
    const h = await setup(t);
    const agent = await h.add('slow');
    const { id } = await h.start(agent, '重启前的一条');
    await until(() => h.feishu.requests.length === 1, 'it was sent');
    if (how === 'ended in order') await h.app.close(); // else: the next process finds what was on disk
    const { c } = await h.open();
    const reply = await h.settled(id, c);
    assert.deepEqual([reply.status, reply.ifCut], ['unknown', undefined]);
    assert.match(reply.error, /^发出后服务重启了，没有等到回应，不确定对方有没有收到/);
    await pause(300);
    assert.equal(h.feishu.requests.length, 1);
  });
}

test('nothing leaves before it is on disk, neither the chat nor the record of a scheduled run', async (t) => {
  const { feishu, app, c, add, start, settled } = await setup(t);
  const agent = await add('async');
  const save = app.store.saveNow;
  app.store.saveNow = async () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
  const { id } = await start(agent, '磁盘满了').catch((err) => ({ id: null, err }));
  await pause(200);
  app.store.saveNow = save;
  if (id) assert.match((await settled(id)).error, /^没有发出去/);
  assert.equal(feishu.requests.length, 0);

  const { task } = await c.api('POST', '/api/tasks', { name: '日报', prompt: '写日报', cron: '0 9 * * *', runtime: agent.runtime });
  let release;
  app.scheduler.runLog.writeChain = new Promise((r) => { release = r; });
  await c.api('POST', `/api/tasks/${task.id}/run`, {});
  await pause(300);
  assert.equal(feishu.requests.length, 0, 'a run nobody would remember is not started');
  release();
  await until(() => feishu.requests.length === 1, 'then it goes out');
});

async function taskSetup(t, overrides) {
  const h = await setup(t, overrides);
  const make = async (body) => (await h.c.api('POST', '/api/tasks', { cron: '0 9 * * *', prompt: '写日报', notifyMode: 'always', ...body })).task;
  const run = async (task) => {
    await h.c.api('POST', `/api/tasks/${task.id}/run`, {});
    return until(() => h.app.scheduler.runsFor(task.id).find((r) => r.status !== 'running'), 'the run is over');
  };
  const notices = () => h.app.notifications.list().items.map((n) => n.title);
  return { ...h, make, run, notices };
}

test('a scheduled run hands over the text without asking; only a result counts as done and goes on', async (t) => {
  const { feishu, app, c, add, make, run, notices } = await taskSetup(t);
  const agent = await add('async');
  const task = await make({ name: '日报', runtime: agent.runtime });
  const child = await make({ name: '接力', scheduleKind: 'after', cron: undefined, afterTaskId: task.id, runtime: 'claude', dynamicPrompt: true, prompt: 'echo {{upstream.output}}' });

  assert.equal((await run(task)).status, 'submitted');
  await pause(300);
  assert.deepEqual(feishu.requests.map((r) => r.body), [{ input: '写日报' }]);
  assert.deepEqual([app.scheduler.get(task.id).lastStatus, app.scheduler.get(task.id).lastError], ['submitted', null]);
  assert.equal(app.scheduler.runsFor(child.id).length, 0, 'there is no result to go on with');
  assert.deepEqual(notices(), ['定时任务已提交：日报']);
  assert.deepEqual(app.scheduler.runLog.statsForTask(task.id), { total: 0, done: 0, failed: 0, open: 1, rate: null });

  agent.entry.answer = (_req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: { code: '0', data: { report: '今日三件事' } }, status_code: '0' })); };
  assert.equal((await run(task)).status, 'done');
  const followed = await until(() => app.scheduler.runsFor(child.id)[0], 'the next task');
  await until(async () => !(await c.conv(followed.conversationId)).run, 'it is over');
  assert.match((await c.conv(followed.conversationId)).messages[0].parts[0].text, /今日三件事/);

  agent.entry.answer = (_req, res) => res.socket.destroy();
  assert.equal((await run(task)).status, 'unknown');
  await until(() => notices().includes('定时任务不确定有没有送到：日报'), 'and that is told');
  assert.equal(app.scheduler.get(task.id).lastStatus, 'unknown');
  assert.equal(feishu.requests.length, 3);
});

test('a scheduled run cut off by a restart is over, and its time does not come twice', async (t) => {
  const h = await taskSetup(t);
  const agent = await h.add('slow');
  const task = await h.make({ name: '日报', runtime: agent.runtime });
  const own = h.app.scheduler.get(task.id);
  own.nextRunAt = new Date(Date.now() - 1000).toISOString();
  await h.app.scheduler.save();
  await h.app.scheduler.tick();
  await until(() => h.feishu.requests.length === 1, 'it was sent');
  // The process is gone before it could note the next time.
  own.nextRunAt = new Date(Date.now() - 1000).toISOString();
  await h.app.scheduler.save();
  const next = await h.open();
  await until(() => next.app.scheduler.runsFor(task.id)[0].status === 'unknown', 'the record is closed');
  await next.app.scheduler.tick();
  await pause(300);
  assert.equal(h.feishu.requests.length, 1);
  assert.ok(Date.parse(next.app.scheduler.get(task.id).nextRunAt) > Date.now());
});

test('one that was removed is missed, not replaced', async (t) => {
  const { feishu, app, c, add, ask, start, settled, make } = await taskSetup(t);
  const [agent, other] = [await add('echo'), await add('echo')];
  const { id } = await start(agent, '第一条', { dontAskAgain: true });
  const reply = await settled(id);
  const task = await make({ name: '日报', runtime: agent.runtime });
  const { agents } = await c.api('GET', '/api/webhook-agents');
  assert.deepEqual(agents.map((a) => a.uses), [{ chats: 1, tasks: ['日报'] }, { chats: 0, tasks: [] }]);
  await c.api('DELETE', `/api/webhook-agents/${agent.id}`);
  assert.deepEqual((await c.api('GET', '/api/models')).runtimes.filter((r) => r.agent).map((r) => r.account), [other.id]);

  const sent = feishu.requests.length;
  for (const body of [{}, { runtime: agent.runtime }]) {
    const got = await ask('POST', `/api/conversations/${id}/messages`, { text: '还在吗', parentId: reply.id, ...body });
    assert.deepEqual([got.status, got.json.error], [409, '这个外部智能体已移除，消息没有发出去。请先换一个 AI 服务']);
  }
  assert.equal((await c.conv(id)).settings.account, agent.id, 'the chat still knows whose it was');
  const run = await ask('POST', `/api/tasks/${task.id}/run`, {});
  assert.match(run.json.error, /任务所用的外部智能体已移除/);
  assert.equal(app.scheduler.runsFor(task.id)[0].status, 'error');
  assert.equal(feishu.requests.length, sent);
});

test('never part of switching by itself, neither away from one nor to one', async (t) => {
  const { feishu, app, c, add, ask, start, settled, make, run } = await taskSetup(t, { codexBin: process.execPath, codexPrefixArgs: [CODEX] });
  await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'codex')?.models.length, 'codex models');
  const agent = await add({ status: 200, body: { data: { code: '7', message: "You've hit your usage limit" }, status_code: '0' } });
  const chain = await ask('PUT', '/api/failover', { enabled: true, chain: [{ runtime: 'codex' }, { runtime: agent.runtime }] });
  assert.deepEqual([chain.status, chain.json.error], [400, '外部智能体不能加入换用顺序：内容只发给你选定的那一个']);
  await c.api('PUT', '/api/failover', { enabled: true, chain: [{ runtime: 'codex' }] });

  const { id } = await start(agent, '额度');
  const reply = await settled(id);
  await pause(300);
  assert.equal(reply.status, 'error', 'words of the other side do not move it');
  assert.equal((await c.conv(id)).messages.length, 2);

  // A chat on Claude moves along the chain, not to the backup of some task.
  const own = await ask('POST', '/api/tasks', { name: 'x', prompt: 'x', cron: '0 9 * * *', runtime: agent.runtime, fallback: { runtime: 'claude' } });
  assert.match(own.json.error, /不能设后备/);
  await c.api('PUT', '/api/failover', { enabled: false });
  agent.entry.answer = (_req, res) => { res.writeHead(200); res.end(JSON.stringify({ data: { code: '0', data: '42' }, status_code: '0' })); };
  const task = await make({ name: '有后备', prompt: 'claude-limit 写日报', runtime: 'claude', fallback: { runtime: agent.runtime } });
  const before = feishu.requests.length;
  assert.equal((await run(task)).status, 'submitted', 'the owner picked it there for that task');
  assert.deepEqual(feishu.requests.slice(before).map((r) => r.body), [{ input: 'claude-limit 写日报' }], 'and it gets the message only');
  const conv = await c.conv(app.scheduler.get(task.id).lastConversationId);
  await c.api('POST', `/api/conversations/${conv.id}/messages`, { text: 'claude-limit 继续', runtime: 'claude', parentId: conv.leafId });
  assert.equal((await settled(conv.id)).status, 'error', 'going on by hand is not that task');
  assert.equal(feishu.requests.length, before + 1);
  await assert.rejects(app.taskMcp.call('create_scheduled_task', { name: 'y', prompt: 'y', cron: '0 9 * * *', fallback: { runtime: agent.runtime } }), /只能由所有者/);
});

test('it is offered as what it is: no default, no model, no quota, no side question, no context', async (t) => {
  const { app, c, add, ask, start, settled } = await setup(t);
  const agent = await add('sync');
  const entry = (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === agent.runtime);
  assert.deepEqual([entry.name, entry.short, entry.agent.host], [agent.label, agent.name, 'tenant.feishu.cn']);
  assert.ok(Object.values(entry.features).every((on) => on === false));
  assert.match((await ask('PUT', '/api/prefs', { runtime: agent.runtime })).json.error, /不能设为新对话的默认/);
  const { id } = await start(agent, '你好');
  await settled(id);
  const { usage, account } = await c.api('GET', `/api/account?runtime=${encodeURIComponent(agent.runtime)}`);
  assert.deepEqual([usage, account], [null, null]);
  assert.equal((await ask('POST', `/api/conversations/${id}/btw`, { text: '问一下' })).status, 400);
  assert.equal((await c.conv(id)).contextMeter.state, 'unsupported');
  assert.equal((await c.api('GET', `/api/conversations/${id}/status`)).model.displayName, agent.name);
  const listed = await app.taskMcp.call('list_scheduled_tasks', {});
  const mine = listed.runtimes.find((r) => r.runtime === agent.runtime);
  assert.deepEqual([mine.name, mine.models], [agent.label, undefined]);
  assert.ok(!(await app.taskMcp.call('get_failover_chain', {})).runtimes.some((r) => r.runtime === agent.runtime));
  app.quota.alerts = {};
  await app.planUsage.look();
  assert.deepEqual(Object.keys(app.quota.alerts).filter((k) => k.startsWith('webhook')), []);
  assert.ok(!(await c.api('GET', '/api/doctor')).checks.find((x) => x.id === 'runtimes').detail.includes(agent.name));
});

test('a test from the settings is really sent, and its outcome is kept for the page', async (t) => {
  const { feishu, c, add, ask } = await setup(t);
  const agent = await add('async');
  assert.equal((await ask('POST', `/api/webhook-agents/${agent.id}/test`, { text: ' ' })).status, 400);
  const { agents } = await c.api('POST', `/api/webhook-agents/${agent.id}/test`, { text: '测试一下' });
  assert.equal(agents[0].test.running, true);
  const done = await until(async () => {
    const { test: last } = (await c.api('GET', '/api/webhook-agents')).agents[0];
    return !last.running && last;
  }, 'the test is over');
  assert.deepEqual([done.status, done.taskId], ['submitted', TASK_ID]);
  assert.deepEqual(feishu.requests.map((r) => r.body), [{ input: '测试一下' }]);
  assert.equal((await ask('POST', '/api/webhook-agents', { kind: 'aily', name: 'x', url: 'http://a.example/' })).json.error, '请使用公网 HTTPS 域名');
});

test('address and token are in one file of the config directory and nowhere else', async (t) => {
  const lines = [];
  const note = (...a) => lines.push(a.map((x) => (x instanceof Error ? x.stack : typeof x === 'string' ? x : JSON.stringify(x))).join(' '));
  const { dirs, app, c, add, ask, start, settled, make, run } = await taskSetup(t, { log: { info: note, warn: note, error: note } });
  const leaky = (req, res) => { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ msg: `${req.headers.authorization} was refused at ${req.path}` })); };
  const agents = [await add('sync'), await add(leaky), await add('drop')];
  const answers = [];
  for (const agent of agents) {
    const { id } = await start(agent, '你好');
    await settled(id);
    await run(await make({ name: `任务 ${agent.name}`, runtime: agent.runtime }));
    await c.api('POST', `/api/webhook-agents/${agent.id}/test`, { text: '测试' });
    for (const path of ['', '/status', '/share']) answers.push(await ask('GET', `/api/conversations/${id}${path}`));
    answers.push(await ask('POST', `/api/conversations/${id}/share`, {}));
    answers.push({ status: 200, text: JSON.stringify(await app.taskMcp.call('read_conversation', { id })) });
  }
  await until(async () => (await c.api('GET', '/api/webhook-agents')).agents.every((a) => a.test && !a.test.running), 'the tests are over');
  await c.api('PATCH', `/api/webhook-agents/${agents[0].id}`, { name: '改名' });
  for (const path of ['webhook-agents', 'models', 'conversations', 'tasks', 'capabilities', 'doctor', 'providers', 'notifications', 'failover', 'prefs', 'ui-config', 'shares', 'usage/analytics', 'audit', `account?runtime=${encodeURIComponent(agents[1].runtime)}`]) answers.push(await ask('GET', `/api/${path}`));
  for (const tool of ['list_scheduled_tasks', 'get_failover_chain', 'get_platform_capabilities']) answers.push({ status: 200, text: JSON.stringify(await app.taskMcp.call(tool, {})) });
  await app.store.flushAll();

  const places = [['the log', lines.join('\n')], ...answers.map((a, i) => [`answer ${i}`, a.text])];
  assert.ok(answers.filter((a) => a.status === 200).length > 20, 'the answers are real ones');
  const walk = async (dir) => {
    for (const name of await readdir(dir)) {
      const path = join(dir, name);
      if ((await stat(path)).isDirectory()) await walk(path);
      else places.push([path, await readFile(path, 'latin1')]);
    }
  };
  await walk(dirs.dataDir);
  for (const agent of agents) {
    for (const secret of agent.secrets) {
      for (const [where, text] of places) assert.ok(!text.includes(secret), `${secret} in ${where}`);
    }
  }
  const kept = await readFile(join(dirs.configDir, 'webhook-agents.json'), 'utf8');
  for (const agent of agents) assert.ok(kept.includes(agent.secrets[1]));
  assert.ok(!(await readdir(dirs.dataDir)).includes('webhook-agents.json'), 'so it is in no backup and no snapshot');
});
