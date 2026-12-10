import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { login, makeDirs, request, startApp } from './helpers.js';
import { localDate, serverClock } from '../src/planner.js';

// 用户中心: the todo list (src/todos.js), the daily tasks proxied to a planner API (src/planner.js)
// and the todo tools Claude gets on the assistant-tasks MCP server.

const TOKEN = 'planner-test-token';
const today = localDate();
const plannerSeen = [];
let planner;
let plannerToken = TOKEN;

/** A stand-in for the owner's planner API: one plan for today, check-ins merged in. */
function fakePlanner() {
  const marks = {};
  const comments = {};
  const day = () => ({
    date: today, headline: '先做最要紧的', minimum: '交一版',
    blocks: [
      { id: 'am', title: '上午', start: '09:00', end: '12:00', tasks: [
        { id: 't1', title: '写方案', status: marks.t1?.status || 'todo', ownerNote: marks.t1?.note || '', comments: comments.t1 || [] },
        { id: 't2', title: '回邮件', status: marks.t2?.status || 'todo', ownerNote: '', comments: [] },
      ] },
      { id: 'lunch', title: '午餐', start: '12:00', end: '13:00', tasks: [] },
    ],
  });
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      plannerSeen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers.authorization !== `Bearer ${plannerToken}`) return send(401, { error: 'unauthorized' });
      if (req.method === 'GET' && req.url === `/v1/day/${today}`) return send(200, day());
      if (req.method === 'GET' && req.url.startsWith('/v1/day/')) return send(404, { error: 'no plan' });
      const b = body ? JSON.parse(body) : {};
      if (req.method === 'POST' && req.url === '/v1/checkin') {
        marks[b.taskId] = { status: b.status, note: b.note || '' };
        return send(200, day());
      }
      if (req.method === 'POST' && req.url === '/v1/comment') {
        (comments[b.taskId] ||= []).push({ id: 'c1', from: 'owner', text: b.text, at: '2026-12-09T10:00:00+08:00' });
        return send(200, day());
      }
      return send(404, { error: 'not found' });
    });
  });
}

let dirs;
let ctx;
let cookie;
let bare;
let bareCookie;
const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
const plannerOpts = () => ({ plannerUrl: `http://127.0.0.1:${planner.address().port}/`, plannerTokenFile: join(dirs.root, 'planner-token') });

before(async () => {
  planner = fakePlanner();
  await new Promise((r) => planner.listen(0, '127.0.0.1', r));
  dirs = await makeDirs();
  const tokenFile = join(dirs.root, 'planner-token');
  await writeFile(tokenFile, `${TOKEN}\n`);
  ctx = await startApp(dirs, plannerOpts());
  cookie = await login(ctx.port, ctx.password);
  // A second instance without a planner, as on a fresh install.
  bare = { dirs: await makeDirs() };
  bare.ctx = await startApp(bare.dirs);
  bareCookie = await login(bare.ctx.port, bare.ctx.password);
});

after(async () => {
  await ctx.app.close();
  await bare.ctx.app.close();
  await dirs.cleanup();
  await bare.dirs.cleanup();
  planner.close();
});

test('todos: add on top, tick off, reopen, reorder, edit, clear done, delete', async () => {
  assert.equal((await request(ctx.port, 'GET', '/api/todos')).status, 401, 'needs a login');
  assert.deepEqual((await api('GET', '/api/todos')).json, { todos: [], counts: { open: 0, done: 0 } });
  assert.equal((await api('POST', '/api/todos', { text: '   ' })).status, 400);
  assert.equal((await api('POST', '/api/todos', { text: 'x'.repeat(501) })).status, 400);

  const a = (await api('POST', '/api/todos', { text: '  续签护照 ' })).json.todo;
  const b = (await api('POST', '/api/todos', { text: '整理照片', note: '先挑 2025 年的' })).json.todo;
  const c = (await api('POST', '/api/todos', { text: '学会做红烧肉' })).json;
  assert.equal(a.text, '续签护照');
  assert.deepEqual(c.todos.map((t) => t.text), ['学会做红烧肉', '整理照片', '续签护照'], 'newest on top');
  assert.equal(c.todos[1].note, '先挑 2025 年的');
  assert.equal(Object.hasOwn(a, 'due') || Object.hasOwn(a, 'deadline'), false, 'no dates to expire');

  const ticked = (await api('PATCH', `/api/todos/${b.id}`, { done: true })).json;
  assert.equal(ticked.todo.done, true);
  assert.ok(ticked.todo.doneAt);
  assert.deepEqual(ticked.counts, { open: 2, done: 1 });
  assert.deepEqual(ticked.todos.map((t) => t.text), ['学会做红烧肉', '续签护照', '整理照片'], 'done ones after the open ones');
  assert.equal((await api('PATCH', `/api/todos/${b.id}`, { done: 'yes' })).status, 400);

  const reopened = (await api('PATCH', `/api/todos/${b.id}`, { done: false })).json;
  assert.equal(reopened.todos[0].id, b.id, 'a reopened item goes back on top');
  assert.equal(reopened.todos[0].doneAt, null);

  const order = [a.id, c.todo.id, b.id];
  assert.deepEqual((await api('PUT', '/api/todos/order', { ids: order })).json.todos.map((t) => t.id), order);
  assert.equal((await api('PUT', '/api/todos/order', { ids: [a.id] })).status, 409, 'must name every open item');

  const edited = (await api('PATCH', `/api/todos/${a.id}`, { text: '续签护照（下周前）', note: '' })).json.todo;
  assert.equal(edited.text, '续签护照（下周前）');
  assert.equal((await api('PATCH', `/api/todos/${a.id}`, { text: '' })).status, 400);

  await api('PATCH', `/api/todos/${c.todo.id}`, { done: true });
  const cleared = (await api('POST', '/api/todos/clear-done', {})).json;
  assert.equal(cleared.removed, 1);
  assert.deepEqual(cleared.counts, { open: 2, done: 0 });

  assert.equal((await api('DELETE', `/api/todos/${a.id}`)).status, 200);
  assert.equal((await api('DELETE', `/api/todos/${a.id}`)).status, 404);
  assert.equal((await api('PATCH', '/api/todos/not-an-id', { done: true })).status, 404);

  // Kept across a restart.
  const saved = (await api('GET', '/api/todos')).json.todos;
  await ctx.app.close();
  ctx = await startApp(dirs, plannerOpts());
  cookie = await login(ctx.port, ctx.password);
  assert.deepEqual((await api('GET', '/api/todos')).json.todos, saved);
});

test('todos: Claude reads and adds them through the assistant-tasks MCP tools', async () => {
  const token = ctx.app.taskMcp.serverFor('run-todos').headers.Authorization.slice(7);
  const mcp = (id, name, args) => request(ctx.port, 'POST', '/internal/mcp/tasks', {
    body: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } },
    headers: { Authorization: `Bearer ${token}`, Origin: null },
  }).then((r) => r.json.result);
  const added = JSON.parse((await mcp(1, 'add_todo', { text: '给妈妈打电话' })).content[0].text).added;
  assert.equal(added.by, 'claude');
  const listed = JSON.parse((await mcp(2, 'list_todos', {})).content[0].text);
  assert.ok(listed.open.some((t) => t.id === added.id));
  await mcp(3, 'update_todo', { id: added.id, done: true });
  const owner = (await api('GET', '/api/todos')).json.todos.find((t) => t.id === added.id);
  assert.equal(owner.done, true);
  assert.equal(owner.by, 'claude');
  assert.equal((await mcp(4, 'update_todo', { id: 'nope', done: true })).isError, true);
  ctx.app.taskMcp.runEnded('run-todos');
});

test('daily tasks: today from the planner, check-ins and notes go back to it', async () => {
  const d = (await api('GET', '/api/daily')).json;
  assert.equal(d.enabled, true);
  assert.equal(d.date, today);
  assert.equal(d.day.headline, '先做最要紧的');
  assert.equal(plannerSeen.at(-1).auth, `Bearer ${TOKEN}`);
  assert.equal(d.now.date, today, 'the server clock comes with the day');

  const summary = (await api('GET', '/api/center')).json;
  assert.deepEqual(summary.daily, { date: today, planned: true, total: 2, done: 0 });
  assert.equal(typeof summary.todos.open, 'number');
  // The server's clock: the page marks the block under way from it, not from the browser's zone.
  assert.equal(summary.now.date, today);
  assert.match(summary.now.time, /^\d{2}:\d{2}$/);
  assert.equal(summary.now.offsetMin, -new Date().getTimezoneOffset());
  assert.ok(Math.abs(summary.now.epochMs - Date.now()) < 60000);
  assert.equal(typeof summary.now.tz, 'string');
  // Devices online for the 设备监控 entry: the last scan's picture, or null.
  assert.ok(summary.monitor === null || typeof summary.monitor.enabled === 'boolean');
  if (summary.monitor?.enabled) {
    assert.equal(typeof summary.monitor.total, 'number');
    assert.ok(summary.monitor.online <= summary.monitor.scanned && summary.monitor.scanned <= summary.monitor.total);
  }

  const done = (await api('POST', '/api/daily/checkin', { date: today, taskId: 't1', status: 'done', note: '初稿已发' })).json;
  assert.equal(done.day.blocks[0].tasks[0].status, 'done');
  assert.deepEqual(plannerSeen.at(-1).body, { date: today, taskId: 't1', status: 'done', note: '初稿已发' });
  assert.equal((await api('GET', '/api/center')).json.daily.done, 1);

  assert.equal((await api('POST', '/api/daily/checkin', { date: today, taskId: 't1', status: 'exploded' })).status, 400);
  assert.equal((await api('POST', '/api/daily/checkin', { date: 'today', taskId: 't1', status: 'done' })).status, 400);
  assert.equal((await api('POST', '/api/daily/checkin', { date: today, taskId: '../x', status: 'done' })).status, 400);

  const noted = (await api('POST', '/api/daily/comment', { date: today, taskId: 't1', text: '下午再补图' })).json;
  assert.equal(noted.day.blocks[0].tasks[0].comments[0].text, '下午再补图');
  assert.equal((await api('POST', '/api/daily/comment', { date: today, taskId: 't1', text: ' ' })).status, 400);

  const other = (await api('GET', '/api/daily?date=2020-01-01')).json;
  assert.equal(other.day, null, 'a date without a plan');
  assert.equal((await api('GET', '/api/daily?date=yesterday')).status, 400);

  // A rotated token is picked up from the file without a restart.
  plannerToken = 'rotated';
  await writeFile(join(dirs.root, 'planner-token'), 'rotated');
  assert.equal((await api('GET', '/api/daily')).json.day.headline, '先做最要紧的');
});

test('serverClock: date, HH:MM and UTC offset of the server', () => {
  const d = new Date(2026, 11, 9, 7, 5);
  const c = serverClock(d);
  assert.equal(c.date, '2026-12-09');
  assert.equal(c.time, '07:05');
  assert.equal(c.offsetMin, -d.getTimezoneOffset());
  assert.equal(c.epochMs, d.getTime());
});

test('daily tasks: off without a planner, and a planner that is down is reported', async () => {
  const off = await request(bare.ctx.port, 'GET', '/api/daily', { cookie: bareCookie });
  assert.equal(off.json.enabled, false);
  assert.equal(off.json.now.date, off.json.today, 'the clock comes even without a planner');
  assert.equal((await request(bare.ctx.port, 'GET', '/api/center', { cookie: bareCookie })).json.daily, null);

  const down = await makeDirs();
  const app = await startApp(down, { plannerUrl: 'http://127.0.0.1:9', plannerTokenFile: '' });
  const c = await login(app.port, app.password);
  const r = await request(app.port, 'GET', '/api/daily', { cookie: c });
  assert.equal(r.status, 502);
  assert.match(r.json.error, /连不上每日任务服务/);
  assert.match((await request(app.port, 'GET', '/api/center', { cookie: c })).json.daily.error, /连不上/);
  await app.app.close();
  await down.cleanup();
});
