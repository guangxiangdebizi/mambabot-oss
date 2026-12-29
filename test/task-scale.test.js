// A few hundred scheduled tasks: nothing stops at a number, and what is read of them stays small.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { TaskMcp, TaskScheduler } from '../src/schedule.js';
import { TaskRunLog } from '../src/task-runs.js';
import { client, makeDirs, readEvents, startApp } from './helpers.js';

const quiet = { info() {}, warn() {}, error() {} };
const LONG = '打开内容后台，先看昨天发布的每一篇有没有违规提示，再核对标题、封面和正文里的链接是不是都能打开。'.repeat(20);

async function scheduler(t, tasks, extra = {}) {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  await mkdir(dirs.dataDir, { recursive: true });
  await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks }));
  const s = Object.assign(new TaskScheduler({ cfg: { dataDir: dirs.dataDir, port: 1 }, log: quiet }), extra);
  await s.load();
  return { s, dirs };
}
const make = (i, extra = {}) => ({
  id: `task-${i}`, name: `任务 ${i}`, prompt: `${LONG}${i % 50 === 7 ? '整理成日报' : ''}`, cron: `${i % 60} 9 * * *`, enabled: i % 3 === 0, provider: 'claude',
  projectId: null, stallTimeoutSec: 600, notifyMode: 'on_error', target: 'new', permissionMode: 'inherit', ...extra,
});
const ask = async (mcp, args = {}) => {
  const [, { result }] = await mcp.handle({ id: 1, method: 'tools/call', params: { name: 'list_scheduled_tasks', arguments: args } }, null);
  return { text: result.content[0].text, ...JSON.parse(result.content[0].text) };
};

test('the AI reads hundreds of tasks page by page, or searches them as the owner does', async (t) => {
  const { s } = await scheduler(t, Array.from({ length: 300 }, (_, i) => make(i)));
  const mcp = new TaskMcp({ scheduler: s, info: () => ({ timezone: 'Asia/Shanghai', runtimes: [] }) });
  const seen = [];
  let pages = 0;
  for (let offset = 0; offset !== undefined; pages += 1) {
    const page = await ask(mcp, offset ? { offset } : {});
    assert.ok(Buffer.byteLength(page.text) < 18 * 1024, `${Buffer.byteLength(page.text)} bytes at ${offset}`);
    assert.equal(page.total, 300);
    assert.equal(Boolean(page.runtimes), !offset, 'the services come with the first page only');
    if (page.nextOffset) assert.match(page.note, /共 300 个/);
    seen.push(...page.tasks.map((x) => x.id));
    offset = page.nextOffset;
  }
  assert.deepEqual(seen, s.tasks.map((x) => x.id), 'each task once');
  assert.ok(pages > 1 && pages < 20, `${pages} pages`);

  const found = await ask(mcp, { query: '日报', enabled: true });
  assert.deepEqual([found.tasks.map((x) => x.id), found.total, found.nextOffset], [['task-57', 'task-207'], 2, undefined]);
  assert.equal(found.tasks[0].promptPreview.length, 300, 'a few are shown with more of their instruction');
  assert.equal(found.tasks[0].notifyMode, 'on_error');
  assert.equal('fallback' in found.tasks[0], false, 'what is not set is left out');
  const { task } = await ask(mcp, { id: 'task-57' });
  assert.deepEqual([task.prompt, task.fallback, task.target], [s.get('task-57').prompt, null, 'new'], 'one alone comes whole');
});

test('no number of tasks is too many; open pages hear of a change in few words, and the list is sent once', async (t) => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, { durableRuns: false });
  t.after(async () => { await ctx.app.close(); await dirs.cleanup(); });
  const c = await client(ctx);
  await ctx.app.catalog.probing; // Creating a task requires the initial Claude model list.
  const { scheduler: s } = ctx.app;
  s.tasks = Array.from({ length: 120 }, (_, i) => make(i));
  const { task } = await c.api('POST', '/api/tasks', { name: '第 121 个', prompt: LONG, cron: '0 9 * * *' });
  const first = await c.api('GET', '/api/tasks');
  assert.equal(first.tasks.length, 121);
  assert.equal((await c.api('GET', `/api/tasks?rev=${first.rev}`)).tasks, undefined, 'nothing changed');
  await c.api('PATCH', `/api/tasks/${task.id}`, { enabled: false });
  const next = await c.api('GET', `/api/tasks?rev=${first.rev}`);
  assert.equal(next.tasks.find((x) => x.id === task.id).enabled, false);
  let saved = null;
  const { events } = await readEvents(ctx.port, '/api/events', c.cookie, (ev) => {
    if (ev.id) saved = s.save(); // the last of what a new stream begins with: from here on it hears of changes
    return ev.tasks ? 'close' : null;
  });
  await saved; // the page hears of it before it is on the disk
  const { tasks } = events.find((ev) => ev.tasks);
  assert.deepEqual([tasks.length, tasks[0]], [121, { id: 'task-0', name: '任务 0' }]);
});

test('the history of a rarely run task outlives that of busy ones, and the file does not grow for ever', async (t) => {
  const { s, dirs } = await scheduler(t, Array.from({ length: 60 }, (_, i) => make(i)));
  const file = join(dirs.dataDir, 'task-runs.jsonl');
  const lines = [];
  const run = (taskId) => {
    const n = lines.length;
    const rec = { runId: `r${n}`, taskId, trigger: 'cron', startedAt: new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString(), status: 'running' };
    lines.push(JSON.stringify(rec), JSON.stringify({ ...rec, status: 'done' }));
  };
  run('task-0');
  for (let round = 0; round < 55; round += 1) for (let i = 1; i < 60; i += 1) run(`task-${i}`);
  for (let i = 0; i < 1600; i += 1) run(`gone-${i}`);
  await writeFile(file, `${lines.join('\n')}\n`);

  const read = async () => { const log = new TaskRunLog(dirs.dataDir); log.isTask = (id) => Boolean(s.get(id)); return log.load(); };
  const log = await read();
  const kept = (l) => [l.listForTask('task-0').length, l.listForTask('task-1', 100).length, l.runs.filter((r) => r.taskId.startsWith('gone')).length];
  assert.deepEqual(kept(log), [1, 50, 1500], 'one run of long ago, the last fifty of a busy one');
  log.recordStart({ runId: 'next', taskId: 'task-0' });
  await log.writeChain;
  assert.equal((await readFile(file, 'utf8')).trim().split('\n').length, 1 + 1 + 59 * 50 + 1500, `written anew instead of ${lines.length} lines`);
  assert.deepEqual(kept(await read()), [2, 50, 1500]);
});

test('with many tasks due and few places, the one that waits longest is next', async (t) => {
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const { s } = await scheduler(t, [1, 9, 5].map((min, i) => make(i * 3, { nextRunAt: ago(min) })));
  const tried = [];
  let places = 1;
  s.fire = async (task) => {
    tried.push(task.id);
    if (!places) throw Object.assign(new Error('同时进行的回复已达上限'), { retry: true });
    places -= 1;
    return { conversationId: 'c', runId: `r-${task.id}` };
  };
  await s.tick();
  places = 1;
  await s.tick();
  assert.deepEqual(tried, ['task-3', 'task-6', 'task-0', 'task-6', 'task-0']);
});
