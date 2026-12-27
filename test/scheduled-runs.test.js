import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { isUntakenRun, runsByTask, scheduledTaskOf, taskHistory, taskRows } from '../src/scheduled-runs.js';
import { client, makeDirs, startApp, until } from './helpers.js';

const TASK = { id: 't1', name: '早报' };
const day = (n) => new Date(Date.UTC(2026, 10, n, 1)).toISOString();

/** A chat of `turns`: 'task' for a run of the task, any other text for a message of the owner's. */
function chat(id, turns, extra = {}, task = TASK) {
  const messages = [];
  let parentId = null;
  turns.forEach((turn, i) => {
    const createdAt = extra.at || day(1);
    messages.push({ id: `${id}-u${i}`, role: 'user', parentId, createdAt, parts: [{ type: 'text', text: turn }], ...(turn === 'task' ? { scheduledTask: task } : {}) });
    messages.push({ id: `${id}-a${i}`, role: 'assistant', parentId: `${id}-u${i}`, createdAt, finishedAt: createdAt, status: 'done', parts: [{ type: 'text', text: '好' }] });
    parentId = `${id}-a${i}`;
  });
  const { at = day(1), ...rest } = extra;
  return { id, title: '定时：早报', updatedAt: at, leafId: parentId, messages, ...rest };
}

test('a run stays with its task until the owner takes it over', () => {
  assert.equal(scheduledTaskOf(chat('a', ['你好'])), null);
  assert.equal(scheduledTaskOf(chat('a', [])), null);
  assert.deepEqual(scheduledTaskOf(chat('a', ['task'])), { ...TASK, at: day(1) });
  assert.ok(isUntakenRun(chat('a', ['task', 'task'])), 'a task that always writes in one chat');
  assert.ok(!isUntakenRun(chat('a', ['task', '再详细些'])), 'followed up on');
  assert.ok(!isUntakenRun(chat('a', ['task', '再详细些', 'task'])), 'and it stays the owner\'s');
  assert.ok(!isUntakenRun(chat('a', ['你好', 'task'])), 'a chat the owner started');
  assert.ok(!isUntakenRun(chat('a', ['task'], { forkedFrom: { convId: 'b' } })), 'a fork');
  assert.ok(!isUntakenRun(chat('a', ['task'], { taken: true })), 'put in a project by the owner');
  for (const change of [(m) => { m.queued = [{ text: '顺便' }]; }, (m) => { m.parts.push({ type: 'followup', text: '顺便' }); }]) {
    const conv = chat('a', ['task']);
    change(conv.messages[1]);
    assert.ok(!isUntakenRun(conv), 'a follow-up sent while it ran');
  }
  assert.equal(scheduledTaskOf(chat('a', ['task']), () => '晨报').name, '晨报', 'the name the task has now');
  assert.equal(scheduledTaskOf(chat('a', ['task']), () => undefined).name, '早报', 'a deleted task keeps its last name');
});

test('rows: one per task, by when it ran; pinned, archived and archived-project runs are elsewhere', () => {
  const other = { id: 't2', name: '巡检' };
  const convs = [
    chat('old', ['task'], { at: day(1), updatedAt: day(20) }), // renamed later: not the latest run
    chat('new', ['task'], { at: day(3) }),
    chat('pinned', ['task'], { at: day(9), pin: 0 }),
    chat('away', ['task'], { at: day(9), archived: true }),
    chat('shelved', ['task'], { at: day(9), projectId: 'p-archived' }),
    chat('check', ['task'], { at: day(5) }, other),
  ];
  const byTask = runsByTask(convs, { archivedProjects: new Set(['p-archived']) });
  const view = (c) => ({ id: c.id, projectId: null, scheduledTask: scheduledTaskOf(c), unread: c.id === 'old', activityState: c.id === 'check' ? 'error' : 'idle' });
  const rows = taskRows(byTask, view, (id) => (id === 't1' ? '早报' : undefined));
  assert.deepEqual(rows.map((r) => [r.name, r.latest.id, r.runs, r.unread, r.failed, Boolean(r.deleted)]),
    [['巡检', 'check', 1, 0, true, true], ['早报', 'new', 2, 1, false, false]]);
});

test('a history comes page by page, whole and without repeats', () => {
  const convs = Array.from({ length: 7 }, (_, i) => chat(`r${i}`, ['task'], { at: day(1 + Math.floor(i / 2)) })); // equal times too
  const runs = runsByTask(convs).get('t1');
  const seen = [];
  let before = '';
  do {
    const { page, nextCursor } = taskHistory(runs, { limit: 3, before });
    seen.push(...page.map((c) => c.id));
    before = nextCursor;
  } while (before);
  assert.deepEqual(seen, ['r6', 'r5', 'r4', 'r3', 'r2', 'r1', 'r0']);
});

/* ---------- over HTTP ---------- */

let dirs;
let ctx;
let c;
before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs, { autoCheckServices: false });
  c = await client(ctx);
  await ctx.app.catalog.probing;
});
after(async () => { await ctx.app.close(); await dirs.cleanup(); });

const MAIN = '/api/conversations?limit=40&project=none&pinned=0&scheduled=tasks';
const list = (q) => c.api('GET', q);
const settled = (id) => until(async () => { const conv = await c.conv(id); return !conv.running && conv; }, 'the reply');
async function run(taskId) {
  const { task } = await c.api('POST', `/api/tasks/${taskId}/run`);
  return settled(task.lastConversationId);
}
const newTask = async (body) => (await c.api('POST', '/api/tasks', { prompt: 'echo 早报', cron: '0 9 * * *', ...body })).tasks.find((t) => t.name === body.name);

test('the main list keeps full pages of the owner\'s chats; runs come as rows', async () => {
  const task = await newTask({ name: '早报' });
  const mine = [];
  for (let i = 0; i < 5; i += 1) {
    const { conversation } = await c.api('POST', '/api/conversations', { message: { text: `echo 我的 ${i}` } });
    await settled(conversation.id);
    mine.unshift(conversation.id);
    await run(task.id);
  }
  const first = await list(MAIN.replace('limit=40', 'limit=3'));
  assert.deepEqual(first.conversations.map((x) => x.id), mine.slice(0, 3), 'a full page');
  const next = await list(`${MAIN.replace('limit=40', 'limit=3')}&before=${encodeURIComponent(first.nextCursor)}`);
  assert.deepEqual(next.conversations.map((x) => x.id), mine.slice(3));
  assert.equal(next.scheduledTasks, undefined, 'the rows come with the first page only');
  const [row] = first.scheduledTasks;
  assert.deepEqual([first.scheduledTasks.length, row.name, row.runs, row.unread], [1, '早报', 5, 5]);
  assert.equal(row.latest.scheduledTask.id, task.id);
  const history = await list(`/api/conversations?task=${task.id}&limit=2`);
  assert.equal(history.conversations[0].id, row.latest.id);
  assert.ok(history.nextCursor);

  // Searching and filtering still list every chat, and so does a page from before this feature.
  assert.equal((await list('/api/conversations?limit=40&state=unread')).conversations.length, 10);
  assert.equal((await list(`/api/conversations?limit=40&q=${encodeURIComponent('早报')}`)).conversations.length, 5);
  assert.equal((await list('/api/conversations?limit=40&project=none&pinned=0')).conversations.length, 10);

  // Read here, read there.
  await c.api('POST', `/api/conversations/${row.latest.id}/read`, {});
  assert.equal((await list(MAIN)).scheduledTasks[0].unread, 4);

  // Renamed, then deleted.
  await c.api('PATCH', `/api/tasks/${task.id}`, { name: '晨报' });
  assert.equal((await list(MAIN)).scheduledTasks[0].name, '晨报');
  await c.api('DELETE', `/api/tasks/${task.id}`);
  const [gone] = (await list(MAIN)).scheduledTasks;
  assert.deepEqual([gone.name, gone.deleted, gone.runs], ['早报', true, 5], 'its runs can still be reached');

  // Followed up on: back among the chats.
  const conv = await c.conv(row.latest.id);
  await c.api('POST', `/api/conversations/${conv.id}/messages`, { text: 'echo 再详细些', parentId: conv.leafId });
  await settled(conv.id);
  const after_ = await list(MAIN);
  assert.equal(after_.conversations[0].id, conv.id);
  assert.equal(after_.conversations[0].scheduledTask.taken, true);
  assert.equal(after_.scheduledTasks[0].runs, 4);
});

test('runs in projects: rows of the group, not of the project; moved, pinned and archived ones', async () => {
  const project = (await c.api('POST', '/api/projects', { name: '甲' })).project;
  const task = await newTask({ name: '项目巡检', projectId: project.id });
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push((await run(task.id)).id);
  const row = async () => (await list(MAIN)).scheduledTasks.find((t) => t.id === task.id);
  const inProject = async (q = '&pinned=0&scheduled=0') => (await list(`/api/conversations?project=${project.id}${q}`)).conversations.map((x) => x.id);
  assert.deepEqual(await inProject(), []);
  assert.deepEqual([(await row()).projectId, (await row()).runs], [project.id, 4]);

  await c.api('PATCH', `/api/conversations/${ids[0]}`, { pinned: true });
  assert.equal((await row()).runs, 3);
  assert.ok((await list('/api/conversations?pinned=1')).conversations.some((x) => x.id === ids[0]));

  const second = (await c.api('POST', '/api/projects', { name: '乙' })).project;
  await c.api('PATCH', `/api/conversations/${ids[1]}`, { projectId: second.id });
  assert.deepEqual((await list(`/api/conversations?project=${second.id}&pinned=0&scheduled=0`)).conversations.map((x) => x.id), [ids[1]]);
  assert.equal((await row()).runs, 2);

  await c.api('PATCH', `/api/projects/${project.id}`, { archived: true });
  assert.equal(await row(), undefined, 'an archived project keeps its runs');
  assert.equal((await inProject('')).length, 3);
  await c.api('PATCH', `/api/projects/${project.id}`, { archived: false });
  assert.equal((await row()).runs, 2);
});

test('the setting puts runs back among the chats', async () => {
  const before_ = (await list(MAIN)).conversations.length;
  const { uiConfig } = await c.api('PUT', '/api/ui-config', { sidebar: { groupScheduled: false } });
  assert.equal(uiConfig.sidebar.groupScheduled, false);
  const flat = await list(MAIN);
  assert.ok(flat.conversations.length > before_);
  assert.deepEqual(flat.scheduledTasks ?? [], []);
  await assert.rejects(c.api('PUT', '/api/ui-config', { sidebar: { groupScheduled: 'no' } }), /400/);
  await c.api('PUT', '/api/ui-config', { sidebar: { groupScheduled: true } });
  assert.equal((await list(MAIN)).conversations.length, before_);
});
