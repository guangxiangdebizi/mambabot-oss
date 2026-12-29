import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { stat } from 'node:fs/promises';
import { login, makeDirs, request, startApp } from './helpers.js';
import { activeProjects, archivedProjects, outsideArchive } from '../public/sidebar-archive.js';
import { ProjectStore } from '../src/projects.js';

let dirs;
let ctx;
let cookie;
before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  cookie = await login(ctx.port, ctx.password);
  await ctx.app.catalog.probing; // Creating a task requires the initial Claude model list.
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

const api = async (method, path, body, status = 200) => {
  const res = await request(ctx.port, method, path, { body, cookie });
  assert.equal(res.status, status, res.text);
  return res.json;
};
const find = (list, id) => list.projects.find((p) => p.id === id);

test('archiving keeps the project, its chats, tasks and place at the top', async () => {
  const { project } = await api('POST', '/api/projects', { name: '旧项目', pinned: true }, 201);
  const { conversation } = await api('POST', '/api/conversations', { projectId: project.id }, 201);
  const { task } = await api('POST', '/api/tasks', { name: '周报', prompt: 'p', cron: '0 9 * * *', projectId: project.id }, 201);
  assert.equal(find(await api('GET', '/api/projects'), project.id).archived, undefined);

  const after = find(await api('PATCH', `/api/projects/${project.id}`, { archived: true }), project.id);
  assert.equal(after.archived, true);
  assert.equal(after.pinned, true);
  assert.equal(after.name, '旧项目');
  assert.equal(after.conversations, 1);
  assert.equal(after.activeTasks, 1);
  assert.ok((await stat(project.dir)).isDirectory());
  const chats = await api('GET', `/api/conversations?project=${project.id}`);
  assert.deepEqual(chats.conversations.map((c) => c.id), [conversation.id]);
  const tasks = await api('GET', '/api/tasks');
  assert.equal(tasks.tasks.find((t) => t.id === task.id).enabled, true);
  assert.deepEqual(find(tasks, project.id), { id: project.id, name: '旧项目', archived: true });

  // Other changes leave it archived, and it is still archived after a restart.
  assert.equal(find(await api('PATCH', `/api/projects/${project.id}`, { name: '旧项目 2' }), project.id).archived, true);
  const reloaded = new ProjectStore({ dataDir: dirs.dataDir, claudeCwd: dirs.root });
  await reloaded.load();
  assert.equal(reloaded.get(project.id).archived, true);

  await api('PATCH', `/api/tasks/${task.id}`, { enabled: false });
  const back = find(await api('PATCH', `/api/projects/${project.id}`, { archived: false }), project.id);
  assert.equal(back.archived, undefined);
  assert.equal(back.pinned, true);
  assert.equal(back.activeTasks, 0);
});

test('an assistant can archive and restore a workspace', async () => {
  const { taskMcp } = ctx.app;
  const { created } = await taskMcp.call('create_project', { name: 'AI 归档' });
  assert.equal(created.archived, false);
  const { updated } = await taskMcp.call('update_project', { id: created.id, archived: true });
  assert.equal(updated.archived, true);
  assert.equal((await taskMcp.call('list_projects', {})).projects.find((p) => p.id === created.id).archived, true);
  assert.equal((await taskMcp.call('update_project', { id: created.id, archived: false })).updated.archived, false);
  await assert.rejects(async () => taskMcp.call('update_project', { id: created.id, archived: 'yes' }), /archived 必须是布尔值/);
  await assert.rejects(async () => taskMcp.call('update_project', { id: created.id }), /请至少提供/);
});

test('archived projects and their chats are kept out of the sidebar lists', () => {
  const projects = [{ id: 'a' }, { id: 'b', archived: true }];
  assert.deepEqual(activeProjects(projects).map((p) => p.id), ['a']);
  assert.deepEqual(archivedProjects(projects).map((p) => p.id), ['b']);
  const chats = [{ id: 1, projectId: 'a' }, { id: 2, projectId: 'b' }, { id: 3, projectId: null }];
  assert.deepEqual(outsideArchive(chats, projects).map((c) => c.id), [1, 3]);
  assert.deepEqual(activeProjects(undefined), []);
});
