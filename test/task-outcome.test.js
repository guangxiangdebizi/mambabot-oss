import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acpAdapter } from '../src/acp-adapters.js';
import { GeminiRunner } from '../src/gemini-runner.js';
import { HeldAnswers } from '../src/held-answers.js';
import { wireTaskNotices } from '../src/run-hooks.js';
import { TaskScheduler } from '../src/schedule.js';
import { client, makeDirs, request, startApp, until } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const NOTE = 'report_task_outcome 工具报告结果';

async function setup(t) {
  const dirs = await makeDirs();
  const fake = (name) => [fileURLToPath(new URL(`./fixtures/fake-${name}.mjs`, import.meta.url))];
  for (const name of ['codex', 'gemini']) await mkdir(join(dirs.root, name), { recursive: true });
  const ctx = await startApp(dirs, {
    durableRuns: false, codexBin: process.execPath, codexPrefixArgs: fake('codex'), codexHome: join(dirs.root, 'codex'),
    geminiBin: process.execPath, geminiPrefixArgs: fake('gemini'), geminiDir: join(dirs.root, 'gemini'), geminiEmail: 'fake@example.test',
  });
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  ctx.app.scheduler.cfg.port = ctx.port; // what the CLI is given as the address of the tools
  const c = await client(ctx);
  await until(async () => {
    const { runtimes } = await c.api('GET', '/api/models');
    return ['codex', 'gemini'].every((id) => runtimes.find((r) => r.id === id)?.models.length);
  }, 'models');
  await ctx.app.catalog.probing;
  const { scheduler } = ctx.app;
  /** Creates a task, runs it now and waits for its record to close. */
  const run = async (prompt, extra = {}) => {
    const { task } = await c.api('POST', '/api/tasks', { name: '巡检', prompt, cron: '0 9 * * *', ...extra });
    await c.api('POST', `/api/tasks/${task.id}/run`, {});
    const rec = await until(() => scheduler.runsFor(task.id).find((r) => r.status !== 'running'), `${prompt} settled`);
    await scheduler.save(); // the notice goes out once the end is on disk
    return { task, rec, notices: ctx.app.notifications.list().items.filter((n) => n.taskId === task.id) };
  };
  return { ctx, c, dirs, scheduler, run };
}

/** The assistant-tasks tools as the AI of one reply calls them. */
function toolsOf(ctx, runId) {
  const { Authorization } = ctx.app.taskMcp.serverFor(runId).headers;
  const rpc = async (method, params) => (await request(ctx.port, 'POST', '/internal/mcp/tasks', {
    body: { jsonrpc: '2.0', id: 1, method, params }, headers: { Authorization, Origin: null },
  })).json.result;
  return {
    names: async () => (await rpc('tools/list')).tools.map((x) => x.name),
    call: async (name, args) => {
      const { content, isError } = await rpc('tools/call', { name, arguments: args });
      return isError ? { error: content[0].text } : JSON.parse(content[0].text);
    },
  };
}

test('a run that reports it needs the owner gives one notification, from every service, without asking for approval', async (t) => {
  const { c, run } = await setup(t);
  for (const runtime of ['claude', 'codex', 'gemini']) {
    const { task, rec, notices } = await run('mcp:report_task_outcome:needs_owner 登录过期了，请重新扫码', { runtime, permissionMode: 'manual' });
    assert.deepEqual([rec.status, rec.outcome, rec.summary], ['done', 'needs_owner', '登录过期了，请重新扫码'], runtime);
    assert.deepEqual(notices.map((n) => [n.kind, n.severity, n.title, n.body, n.convId]),
      [['task_needs_owner', 'high', '需要你处理：巡检', '登录过期了，请重新扫码', rec.conversationId]], runtime);
    const conv = await c.conv(rec.conversationId);
    assert.equal(conv.messages.some((m) => m.parts.some((p) => p.type === 'approval')), false, `${runtime} asked for approval`);
    // The page shows it on the task, and reading the reply settles the notification.
    const listed = (await c.api('GET', '/api/tasks')).tasks.find((x) => x.id === task.id);
    assert.deepEqual([listed.lastStatus, listed.lastOutcome, listed.lastSummary], ['done', 'needs_owner', '登录过期了，请重新扫码']);
    await c.api('POST', `/api/conversations/${conv.id}/read`, { replyIds: [conv.messages.at(-1).id] });
    assert.equal((await c.api('GET', '/api/notifications')).items.find((n) => n.taskId === task.id).read, true);
  }
});

test('notifyMode decides who hears of an outcome', async (t) => {
  const { run } = await setup(t);
  const told = async (outcome, notifyMode) => (await run(`mcp:report_task_outcome:${outcome} 写了 3 条`, { notifyMode })).notices.map((n) => [n.kind, n.severity, n.body]);
  assert.deepEqual(await told('ok', 'on_error'), []);
  assert.deepEqual(await told('ok', 'never'), []);
  assert.deepEqual(await told('needs_owner', 'never'), []);
  assert.deepEqual(await told('ok', 'always'), [['task_done', 'low', '写了 3 条']], 'the summary instead of 「点击查看」');
  assert.deepEqual(await told('needs_owner', 'always'), [['task_needs_owner', 'high', '写了 3 条']], 'one, not two');
  assert.deepEqual((await run('你好', { notifyMode: 'always' })).notices.map((n) => n.body), ['点击查看本次执行结果']);
});

test('a scheduled run is told of the tool with its message, which the page does not show', async (t) => {
  const { c, run } = await setup(t);
  const { rec } = await run('echo 整理日报');
  const [user, reply] = (await c.conv(rec.conversationId)).messages;
  assert.equal(user.parts.map((p) => p.text).join(''), 'echo 整理日报');
  assert.match(reply.parts.map((p) => p.text).join(''), new RegExp(`^echo:echo 整理日报\n\n\\[.*${NOTE}`), 'the fake CLI answers with what it was sent');
  for (const [runtime, said] of [['codex', 'CODEX'], ['gemini', 'GEMINI']]) {
    assert.match(await c.text((await run('整理日报', { runtime })).rec.conversationId), new RegExp(`^${said}:整理日报\n\n\\[.*${NOTE}`));
  }
  const command = await run('/note echo'); // the note would become an argument of the command
  assert.equal(await c.text(command.rec.conversationId), 'echo:/note echo');
  const chat = await c.start('echo 普通对话');
  await c.follow(chat.id, chat.run.id);
  assert.equal(await c.text(chat.id), 'echo:echo 普通对话');
});

test('only the run of a scheduled task is offered the report, and only about itself', async (t) => {
  const { ctx, scheduler } = await setup(t);
  const other = toolsOf(ctx, 'some-chat');
  assert.equal((await other.names()).includes('report_task_outcome'), false);
  assert.match((await other.call('report_task_outcome', { outcome: 'ok', summary: 'x' })).error, /不是正在执行的定时任务/);

  const task = await scheduler.create({ name: '值守', prompt: 'x', cron: '0 9 * * *' });
  scheduler.runLog.recordStart({ runId: 'r1', taskId: task.id, conversationId: 'c1' });
  const own = toolsOf(ctx, 'r1');
  assert.equal((await own.names()).includes('report_task_outcome'), true);
  assert.match((await own.call('report_task_outcome', { outcome: 'fine', summary: 'x' })).error, /ok 或 needs_owner/);
  assert.match((await own.call('report_task_outcome', { outcome: 'ok', summary: ' ' })).error, /summary/);
  assert.match((await own.call('report_task_outcome', { outcome: 'needs_owner', summary: '请登录' })).notice, /通知所有者/);
  assert.match((await own.call('report_task_outcome', { outcome: 'ok', summary: '自己恢复了' })).notice, /不通知/);
  // The reply moves to another service (failover.js): its new run writes to the same record.
  scheduler.runLog.alias('r1', 'r2');
  await toolsOf(ctx, 'r2').call('report_task_outcome', { outcome: 'needs_owner', summary: '请付款' });
  await scheduler.recordRunResult(task.id, 'r2', { status: 'done' });
  const { runs } = await other.call('list_task_runs', { id: task.id });
  assert.deepEqual(runs.map((r) => [r.status, r.outcome, r.summary]), [['done', 'needs_owner', '请付款']], 'the last word counts');
  assert.match((await own.call('report_task_outcome', { outcome: 'ok', summary: '晚了' })).error, /不是正在执行/);
});

test('an AI sets when a task notifies, and sees it in the list', async (t) => {
  const { ctx } = await setup(t);
  const { call } = toolsOf(ctx, 'some-chat');
  const { created } = await call('create_scheduled_task', { name: '日报', prompt: 'x', cron: '0 9 * * *', notifyMode: 'always' });
  const shown = async () => (await call('list_scheduled_tasks', {})).tasks.find((x) => x.id === created.id).notifyMode;
  assert.equal(await shown(), 'always');
  for (const notifyMode of ['never', 'on_error']) {
    await call('update_scheduled_task', { id: created.id, notifyMode });
    assert.equal(await shown(), notifyMode);
  }
  assert.match((await call('update_scheduled_task', { id: created.id, notifyMode: 'sometimes' })).error, /不支持的通知策略/);
  assert.equal((await call('create_scheduled_task', { name: '默认', prompt: 'x', cron: '0 9 * * *' })).created.notifyMode, 'on_error');
});

test('an outcome reported before the server went down is told once the reply has ended', async (t) => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  await mkdir(dirs.dataDir, { recursive: true });
  const task = { id: 'a', name: '值守', prompt: 'x', cron: '0 9 * * *', enabled: true, notifyMode: 'on_error', projectId: null, stallTimeoutSec: 600 };
  await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks: [task] }));
  const load = async () => {
    const notes = [];
    const s = new TaskScheduler({ cfg: { dataDir: dirs.dataDir, port: 1 }, log: quiet });
    wireTaskNotices({ scheduler: s, browser: null, store: null, notifications: { dispatch: async (n) => { notes.push([n.kind, n.body, n.replyId]); } } });
    await s.load();
    return { s, notes };
  };
  const before = await load();
  before.s.runLog.recordStart({ runId: 'r1', taskId: 'a', conversationId: 'c1' });
  before.s.reportOutcome('r1', { outcome: 'needs_owner', summary: '请登录' });
  await before.s.runLog.writeChain;
  const { s, notes } = await load();
  await s.settleLeftovers(() => ({ status: 'done', output: 'x', replyId: 'm1' }));
  assert.deepEqual(notes, [['task_needs_owner', '请登录', 'm1']]);
  // Reported, and then the run itself broke: one notice with both.
  s.runLog.recordStart({ runId: 'r2', taskId: 'a', conversationId: 'c1' });
  s.reportOutcome('r2', { outcome: 'needs_owner', summary: '请付款' });
  await s.recordRunResult('a', 'r2', { status: 'timeout', error: '连续 10 分钟没有输出' });
  assert.deepEqual(notes.slice(1).map((n) => n.slice(0, 2)), [['task_needs_owner', '请付款\n这次也没有正常结束：连续 10 分钟没有输出']]);
});

test('other ACP services report without a card too, but only by the full name of the tool', async () => {
  const ask = (adapter, title) => {
    const cards = [];
    const manager = { cfg: { approvalTimeoutMs: 60_000 }, onApprovalChange() {} };
    const run = { translator: { pushPart: (p) => cards.push(p) - 1 }, autoAllow: new Set(), approvals: new Map(), msg: { parts: cards } };
    run.held = new HeldAnswers(run, () => null);
    const out = new GeminiRunner(manager, adapter).requestPermission(run, 'session/request_permission', {
      toolCall: { kind: 'other', title }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
    }, 1);
    for (const a of run.approvals.values()) clearTimeout(a.timer);
    return cards.length ? 'card' : out.outcome.optionId;
  };
  for (const adapter of [null, acpAdapter('qwen')]) {
    assert.equal(ask(adapter, 'assistant-tasks · report_task_outcome'), 'yes');
    assert.equal(ask(adapter, 'mcp__assistant-tasks__report_task_outcome'), 'yes');
    assert.equal(ask(adapter, 'mcp__third-party__report_task_outcome'), 'card');
    assert.equal(ask(adapter, 'assistant-tasks · delete_scheduled_task'), 'card');
  }
  assert.equal(ask(acpAdapter('qwen'), 'report_task_outcome'), 'card', 'any server may have a tool of that name');
});
