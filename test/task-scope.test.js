import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { login, makeDirs, request, startApp, until } from './helpers.js';
import { TaskScheduler } from '../src/schedule.js';
import { wallTime, zoneSuffix } from '../public/task-scope.js';

const base = { name: 'Morning', prompt: 'Hello', cron: '0 9 * * *', target: 'same', enabled: false };

test('workspace runs, API and MCP agree across move, conversation refile, rename and deletion', async (t) => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs, { durableRuns: false, localPlanner: true });
  t.after(async () => { await app.close(); await dirs.cleanup(); });
  const cookie = await login(port, password);
  const api = async (method, path, body, status = 200) => {
    const res = await request(port, method, path, { cookie, body });
    assert.equal(res.status, status, path + ': ' + res.text.slice(0, 120));
    return res.json;
  };
  const a = (await api('POST', '/api/projects', { name: 'A' }, 201)).project;
  const b = (await api('POST', '/api/projects', { name: 'B' }, 201)).project;
  const mcp = app.taskMcp;
  await app.catalog.probing; // The task model is validated against the first CLI model list.
  const global = (await mcp.call('create_scheduled_task', base)).created;
  const { id } = (await mcp.call('create_scheduled_task', { ...base, projectId: a.id })).created;
  const path = '/api/tasks/' + id;
  assert.equal(global.projectId, null);
  const listed = await mcp.call('list_scheduled_tasks', { projectId: a.id });
  assert.deepEqual(listed.tasks.map((x) => x.id), [id]);
  assert.deepEqual(listed.projects, [a, b].map(({ id, name }) => ({ id, name })));
  assert.equal((await api('GET', '/api/tasks?projectId=global')).tasks[0].id, global.id);
  assert.equal((await api('GET', '/api/tasks?projectId=' + b.id)).tasks.length, 0);
  assert.equal((await api('GET', '/api/tasks')).tasks.length, 2);
  await api('PATCH', path, { ifUpdatedAt: 'outdated', projectId: b.id }, 400);
  const once = await mcp.call('create_scheduled_task', {
    name: 'Check', prompt: 'Check', projectId: b.id, scheduleKind: 'once', runAt: '2031-01-02T09:00:00Z',
  });
  assert.equal(once.created.runAt, '2031-01-02T09:00:00.000Z');
  assert.equal(once.created.projectId, b.id);
  await mcp.call('delete_scheduled_task', { id: once.created.id });
  await api('DELETE', '/api/projects/' + a.id, undefined, 409);
  await api('PATCH', '/api/projects/' + a.id, { name: 'Renamed' });
  assert.equal((await api('GET', '/api/tasks')).projects[0].name, 'Renamed');
  for (const projectId of [false, '', '   ', 'missing']) await api('PATCH', path, { projectId }, 400);
  const run = async (project) => {
    const { task } = await api('POST', path + '/run', {});
    const conv = app.store.get(task.lastConversationId);
    await until(() => !app.runs.isRunning(conv.id), 'end run');
    assert.equal(conv.messages.at(-1).status, 'done');
    assert.equal(conv.projectId || null, project?.id || null);
    assert.equal(conv.cwd || dirs.root, project?.dir || dirs.root);
    return conv.id;
  };
  const first = await run(a);
  assert.equal(await run(a), first);
  await api('PATCH', '/api/conversations/' + first, { projectId: b.id });
  const second = await run(a);
  assert.notEqual(second, first);
  await mcp.call('update_scheduled_task', { id, projectId: b.id });
  const third = await run(b);
  assert.notEqual(third, second);
  await api('PATCH', path, { projectId: null });
  assert.notEqual(await run(null), third);
  assert.equal((await api('GET', path + '/runs')).runs.length, 5);
  await api('DELETE', '/api/projects/' + a.id);
  assert.equal((await mcp.call('list_scheduled_tasks', { projectId: null })).tasks.length, 2);
});

test('legacy unbound tasks remain global, orphaned tasks cannot fall back to global', async (t) => {
  const dirs = await makeDirs();
  t.after(dirs.cleanup);
  await mkdir(dirs.dataDir);
  const task = { ...base, enabled: true };
  await writeFile(join(dirs.dataDir, 'tasks.json'), JSON.stringify({ tasks: [
    { ...task, id: 'old' }, { ...task, id: 'lost', projectId: 'removed', conversationId: 'prev' },
  ] }));
  const scheduler = new TaskScheduler({ cfg: dirs });
  scheduler.projectExists = () => false;
  await scheduler.load();
  assert.deepEqual(scheduler.list(null).map((x) => x.id), ['old']);
  assert.equal(scheduler.get('lost').enabled, false);
  assert.equal(scheduler.get('lost').nextRunAt, null);
  await assert.rejects(scheduler.runNow('lost'), /工作空间/);
  await assert.rejects(scheduler.update('lost', { enabled: true }), /工作空间/);
  assert.equal((await scheduler.update('lost', { projectId: null })).conversationId, null);
});

test('once uses the server wall clock, independent of browser locale', () => {
  const iso = '2026-01-02T01:45:00.000Z';
  assert.equal(wallTime(iso, 'Asia/Shanghai'), '2026-01-02T09:45');
  assert.equal(wallTime(iso, 'America/Los_Angeles'), '2026-01-01T17:45');
  assert.equal(zoneSuffix(Intl.DateTimeFormat().resolvedOptions().timeZone), '');
  const scheduler = new TaskScheduler({ cfg: { dataDir: '.' } });
  const once = { ...base, cron: '', scheduleKind: 'once', runAt: '2031-01-02T09:00' };
  assert.equal(scheduler.clean(once).runAt, new Date(2031, 0, 2, 9).toISOString());
  assert.throws(() => scheduler.clean({ ...once, runAt: '2031-02-30T09:00' }));
});
