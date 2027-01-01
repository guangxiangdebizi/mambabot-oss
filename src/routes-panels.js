import { MAX_EDIT_BYTES } from './file-ops.js';
import { allowsHook, requestKey } from './task-webhooks.js';
import { inputObject } from './task-workflow.js';
import { publicTask } from './task-pool-config.js';
import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { checkHost, checkOrigin } from './auth.js';
import { ID_RE } from './store.js';
import { MAX_UPLOAD } from './uploads.js';
import { RfbFilter } from './browser.js';
import { acceptUpgrade, bridge, rejectUpgrade } from './ws.js';
import { describeCron, nextRun, parseCron } from './schedule.js';
import { DEFAULT_ROOT, FileError, projectRef } from './projects.js';
import { createProjectWithRemote } from './projects-mcp.js';
import { buildPreview, previewPart, sendFile, typeOf } from './preview.js';
import { displayPath } from './machines.js';
import { PING, snapshotStream, STREAM_HEADERS } from './events.js';
import { COOKIE, HttpError, readBody, readCookie, sendJson, sendPart } from './http.js';

const MAX_COMMAND = 20000;

export function createPanelRoutes({
  cfg, log, sessions, store, runs, scheduler, serverZone, projects, machines,
  remoteHosts, remoteSvcs, runtimeList, clearRemoteDefault, terminal, browser,
  uploads, hostFiles, remoteImages, cwdOf, events = null, team = null, mounts = null,
}) {
  const tasksPayload = (projectId) => ({
    tasks: scheduler.list(projectId), projects: projects.list().map(projectRef),
    timezone: serverZone, utcOffsetMinutes: -new Date().getTimezoneOffset(), now: new Date().toISOString(),
  });

  async function receiveTaskHook(req, res, id) {
    const authorized = () => allowsHook(scheduler.hooks[id], req.headers.authorization);
    if (!authorized()) throw new HttpError(401, '凭据无效');
    const body = await readBody(req, 32000);
    if (!authorized()) throw new HttpError(401, '凭据无效');
    const task = scheduler.get(id);
    if (!task?.enabled || task.scheduleKind !== 'webhook') throw new HttpError(409, '外部触发已关闭');
    let key, input;
    try {
      key = requestKey(req.headers['idempotency-key']);
      input = inputObject(body);
    } catch (err) { throw new HttpError(400, err.message); }
    const recent = scheduler.runsFor(id, 50);
    const duplicate = key && recent.find(r => r.requestKey === key);
    if (duplicate) return sendJson(res, 200, { runId: duplicate.runId, duplicate: true });
    if (scheduler.firing.has(id) || recent.some(r => r.status === 'running' && runs.isRunning(r.conversationId))) {
      throw new HttpError(429, '任务正在运行');
    }
    try {
      const started = await scheduler.execute(task, { trigger: 'webhook', input, requestKey: key });
      return sendJson(res, 202, started);
    } catch (err) {
      throw new HttpError(err.retry ? 429 : 400, '任务未启动，请在任务历史查看');
    }
  }

  async function tasksApi(req, res, path, method, params) {
    const wrap = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(err.retry ? 429 : 400, err.message);
      }
    };
    if (path === '/api/tasks') {
      if (method === 'GET') {
        const scope = params?.get('projectId') ?? undefined;
        const { now, ...body } = tasksPayload(scope === 'global' ? null : scope);
        // The open list asks every few seconds, and hundreds of instructions are a lot for a phone: only when something changed.
        const rev = createHash('sha1').update(JSON.stringify(body)).digest('base64url');
        return sendJson(res, 200, params?.get('rev') === rev ? { unchanged: true, rev, now } : { ...body, rev, now });
      }
      if (method === 'POST') {
        const body = await readBody(req);
        return wrap(async () => sendJson(res, 201, { task: publicTask(await scheduler.create(body, 'owner')), ...tasksPayload() }));
      }
    }
    if (path === '/api/tasks/preview' && method === 'POST') {
      const cron = String((await readBody(req)).cron || '').trim();
      return wrap(async () => {
        parseCron(cron);
        const next = [];
        for (let t = new Date(), i = 0; i < 3; i += 1) {
          t = nextRun(cron, t);
          if (!t) break;
          next.push(t.toISOString());
        }
        return sendJson(res, 200, { text: describeCron(cron), next });
      });
    }
    const tm = path.match(/^\/api\/tasks\/([^/]+)(?:\/(run|runs|hook))?$/);
    if (!tm || !ID_RE.test(tm[1])) throw new HttpError(404, '接口不存在');
    if (tm[2] === 'hook' && method === 'POST') {
      const body = await readBody(req);
      return wrap(async () => sendJson(res, 200, await scheduler.configureHook(tm[1], body)));
    }
    if (tm[2] === 'runs' && method === 'GET') {
      return sendJson(res, 200, { taskId: tm[1], runs: scheduler.runsFor(tm[1], 30) });
    }
    if (!tm[2] && method === 'PATCH') {
      const body = await readBody(req);
      return wrap(async () => { await scheduler.update(tm[1], body, 'owner'); return sendJson(res, 200, tasksPayload()); });
    }
    if (!tm[2] && method === 'DELETE') return wrap(async () => { await scheduler.remove(tm[1]); return sendJson(res, 200, tasksPayload()); });
    if (tm[2] === 'run' && method === 'POST') {
      const body = req.headers['content-type'] ? await readBody(req) : {};
      return wrap(async () => sendJson(res, 200, { task: publicTask(await scheduler.runNow(tm[1], body?.input)), ...tasksPayload() }));
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  /** Chat count and running state per project, in one pass over the chats. */
  const projectStats = () => {
    const stats = new Map();
    for (const c of store.list()) {
      if (!c.projectId) continue;
      const s = stats.get(c.projectId) || { conversations: 0, running: false };
      s.conversations += 1;
      s.running ||= runs.isRunning(c.id);
      stats.set(c.projectId, s);
    }
    return stats;
  };

  const projectView = (p, stats = projectStats()) => {
    const view = {
      ...p, conversations: 0, running: false, ...stats.get(p.id),
      activeTasks: scheduler.tasks.filter((t) => t.enabled && t.projectId === p.id).length,
      members: team?.memberCount(p.id) || 0,
      // For the menu of a chat: whether members see the chats here, and which are kept from them.
      ...(team?.memberCount(p.id) ? { chatsShared: team.sharing(p.id).mode !== 'manual', chatsHidden: team.sharing(p.id).exclude } : {}),
    };
    if (p.remote) {
      const m = machines.get(p.remote.machineId);
      const mv = m ? machines.view(m) : null;
      view.remote = {
        machineId: p.remote.machineId, path: p.remote.path, display: displayPath(p.remote.path),
        machine: m ? m.name : null, host: m ? m.host : null, online: mv ? mv.online : false,
      };
    }
    return view;
  };

  const projectsPayload = () => {
    const stats = projectStats();
    return { projects: projects.list().map((p) => projectView(p, stats)), defaultDir: cfg.claudeCwd, mounts: mounts?.list() || [] };
  };

  /** Projects, and read-only browsing of a project's directory (or the default one). */
  async function projectsApi(req, res, url, method) {
    const wrap = async (fn) => {
      try {
        return await fn();
      } catch (err) {
        if (err instanceof FileError) throw new HttpError(err.status, err.message);
        throw err;
      }
    };
    const path = url.pathname;
    if (path === '/api/projects') {
      if (method === 'GET') return sendJson(res, 200, projectsPayload());
      if (method === 'POST') {
        const body = await readBody(req);
        return wrap(async () => {
          const project = await createProjectWithRemote({
            projects, machines, name: body.name, dir: body.dir,
            machineId: body.machineId, remoteDir: body.remoteDir, pinned: Boolean(body.pinned),
          });
          log.info(`新建项目 ${project.name} -> ${project.dir}${project.remote ? `（远程 ${project.remote.path}）` : ''}`);
          events?.emit('projects', { action: 'create', projectId: project.id });
          return sendJson(res, 201, { project: projectView(project), ...projectsPayload() });
        });
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    if (path === '/api/projects/order') {
      if (method !== 'PUT') throw new HttpError(405, '不支持的请求方法');
      const body = await readBody(req);
      return wrap(async () => {
        await projects.reorder(body.ids);
        events?.emit('projects', { action: 'reorder' });
        return sendJson(res, 200, projectsPayload());
      });
    }
    const pm = path.match(/^\/api\/projects\/([^/]+)(?:\/(tree|file|raw|part))?$/);
    if (!pm || !(ID_RE.test(pm[1]) || (pm[1] === DEFAULT_ROOT && pm[2]))) throw new HttpError(404, '接口不存在');
    const [, key, action] = pm;
    if (!action && method === 'PATCH') {
      const body = await readBody(req);
      const flag = (v) => (v === undefined ? undefined : Boolean(v));
      return wrap(async () => {
        await projects.update(key, { name: body.name, pinned: flag(body.pinned), archived: flag(body.archived) });
        events?.emit('projects', { action: 'update', projectId: key });
        return sendJson(res, 200, projectsPayload());
      });
    }
    if (!action && method === 'DELETE') {
      if (!projects.get(key)) throw new HttpError(404, '项目不存在');
      const bound = scheduler.list(key).length;
      if (bound) throw new HttpError(409, `这个工作空间仍有 ${bound} 个定时任务，请先在「工作空间定时任务」里更改归属或删除任务。`);
      // Remove from the registry before yielding so a concurrent create cannot bind a new task.
      await projects.remove(key);
      await team?.dropProject(key);
      for (const { id } of store.list().filter((c) => c.projectId === key)) {
        const conv = store.get(id);
        if (!conv) continue; // deleted meanwhile
        delete conv.projectId;
        await store.saveNow(conv);
      }
      events?.emit('projects', { action: 'delete', projectId: key });
      return sendJson(res, 200, projectsPayload());
    }
    if (method !== 'GET' || !action) throw new HttpError(405, '不支持的请求方法');
    const rel = url.searchParams.get('path') || '';
    return wrap(async () => {
      if (action === 'tree') return sendJson(res, 200, { root: projects.rootDir(key), ...(await projects.listDir(key, rel)) });
      if (action === 'file') return sendJson(res, 200, { file: await projects.preview(key, rel, { editBytes: MAX_EDIT_BYTES, editing: url.searchParams.get('edit') === '1', sheet: Number(url.searchParams.get('sheet')) || 0, tail: url.searchParams.get('tail') === '1' }) });
      if (action === 'part') return sendPart(res, await projects.part(key, rel, url.searchParams.get('entry') || ''));
      const file = await projects.raw(key, rel);
      return sendFile(req, res, { ...file, download: url.searchParams.get('download') === '1', html: url.searchParams.get('render') === 'html' });
    });
  }

  /** 接入 AI: the owner's computers whose Claude Code / Codex MambaBot may run replies on. */
  async function remoteHostsApi(req, res, path, method) {
    const payload = async () => ({ hosts: remoteHosts.list(), aliases: await remoteHosts.sshAliases(), runtimes: runtimeList() });
    const fail = (err) => new HttpError(err.status || 400, err.message);
    if (path === '/api/remote-hosts') {
      if (method === 'GET') return sendJson(res, 200, await payload());
      if (method === 'POST') {
        const body = await readBody(req);
        try { await remoteHosts.add(String(body.host || ''), String(body.name || '')); } catch (err) { throw fail(err); }
        log.info(`接入电脑 ${body.host} 用于运行 AI`);
        await remoteSvcs.refreshHost(String(body.host)).catch(() => {});
        return sendJson(res, 201, await payload());
      }
    }
    const m = path.match(/^\/api\/remote-hosts\/([A-Za-z0-9][A-Za-z0-9._-]{0,63})(\/check)?$/);
    if (!m) throw new HttpError(404, '接口不存在');
    const host = m[1];
    if (!remoteHosts.get(host)) throw new HttpError(404, '这台电脑没有接入');
    if (m[2] && method === 'POST') {
      await remoteSvcs.refreshHost(host).catch(() => {});
      return sendJson(res, 200, await payload());
    }
    if (!m[2] && method === 'PATCH') {
      const body = await readBody(req);
      try { await remoteHosts.rename(host, body.name); } catch (err) { throw fail(err); }
      return sendJson(res, 200, await payload());
    }
    if (!m[2] && method === 'DELETE') {
      await remoteHosts.remove(host);
      remoteSvcs.forget(host);
      await clearRemoteDefault(host);
      log.info(`取消接入电脑 ${host}`);
      return sendJson(res, 200, await payload());
    }
    throw new HttpError(405, '不支持的请求方法');
  }

  async function machinesApi(req, res, url, method) {
    const path = url.pathname;
    const payload = async () => ({ machines: machines.list(), sshHosts: await machines.hosts() });
    if (path === '/api/machines') {
      if (method === 'GET') return sendJson(res, 200, await payload());
      if (method === 'POST') {
        const m = await machines.create(await readBody(req));
        log.info(`添加远程机器 ${m.name} (${m.host})`);
        return sendJson(res, 201, { machine: machines.view(m), ...(await payload()) });
      }
      throw new HttpError(405, '不支持的请求方法');
    }
    const mm = path.match(/^\/api\/machines\/([^/]+)(?:\/(status|browse|tree|file|raw|part))?$/);
    if (!mm || !ID_RE.test(mm[1])) throw new HttpError(404, '接口不存在');
    const [, id, action] = mm;
    if (!action && method === 'PATCH') {
      const changes = await readBody(req);
      if (changes.host !== undefined && changes.host !== machines.get(id)?.host &&
          projects.list().some(p => p.remote?.machineId === id && team?.space(p.id)?.members.length)) {
        throw new HttpError(409, '请先移除这台电脑上共享项目的成员，再更换主机');
      }
      await machines.update(id, changes);
      return sendJson(res, 200, await payload());
    }
    if (!action && method === 'DELETE') {
      const using = projects.list().filter((p) => p.remote?.machineId === id);
      if (using.length) throw new HttpError(409, `项目「${using.map((p) => p.name).join('、')}」在使用这台机器，请先删除这些项目`);
      if (!(await machines.remove(id))) throw new HttpError(404, '远程机器不存在');
      return sendJson(res, 200, await payload());
    }
    if ((method !== 'GET' && method !== 'HEAD') || !action) throw new HttpError(405, '不支持的请求方法');
    if (action === 'status') return sendJson(res, 200, { machine: await machines.check(id, { force: url.searchParams.get('force') === '1' }) });
    if (action === 'browse') return sendJson(res, 200, await machines.browseDir(id, url.searchParams.get('path') || ''));
    const root = url.searchParams.get('root') || '';
    const rel = url.searchParams.get('path') || '';
    if (action === 'tree') {
      const tree = await machines.listDir(id, root, rel, { force: url.searchParams.get('force') === '1' });
      const machine = machines.get(id);
      return sendJson(res, 200, { ...tree, machine: machine ? machines.view(machine) : null });
    }
    if (action === 'file') return sendJson(res, 200, { file: await machines.preview(id, root, rel, { editBytes: MAX_EDIT_BYTES, editing: url.searchParams.get('edit') === '1', sheet: Number(url.searchParams.get('sheet')) || 0, tail: url.searchParams.get('tail') === '1' }) });
    if (action === 'part') return sendPart(res, await machines.part(id, root, rel, url.searchParams.get('entry') || ''));
    const download = url.searchParams.get('download') === '1';
    const file = await machines.raw(id, root, rel, { download });
    try {
      return sendFile(req, res, { ...file, download, html: url.searchParams.get('render') === 'html' });
    } finally {
      file.release?.();
    }
  }

  async function terminalApi(req, res, path, method) {
    const tm = path.match(/^\/api\/terminal\/([^/]+)(?:\/(events|run|input|stop|clear))?$/);
    if (!tm || !(ID_RE.test(tm[1]) || tm[1] === DEFAULT_ROOT)) throw new HttpError(404, '接口不存在');
    const [, key, action] = tm;
    let dir;
    try { dir = projects.rootDir(key); } catch (err) { throw new HttpError(err.status || 404, err.message); }
    if (!action && method === 'GET') return sendJson(res, 200, terminal.snapshot(key, dir));
    if (action === 'events' && method === 'GET') {
      res.writeHead(200, STREAM_HEADERS);
      const send = (ev) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
      send({ type: 'snapshot', ...terminal.snapshot(key, dir) });
      const listener = (k, ev) => { if (k === key) send(ev); };
      terminal.on('event', listener);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(PING); }, 15000);
      res.on('close', () => { clearInterval(ping); terminal.off('event', listener); });
      return undefined;
    }
    if (method !== 'POST' || !action || action === 'events') throw new HttpError(405, '不支持的请求方法');
    const body = await readBody(req);
    if (action === 'run') {
      const command = typeof body.command === 'string' ? body.command.trim() : '';
      if (!command) throw new HttpError(400, '命令不能为空');
      if (command.length > MAX_COMMAND) throw new HttpError(400, '命令过长');
      try {
        const entry = await terminal.run(key, dir, command);
        log.info(`终端命令 root=${key}: ${command.split('\n')[0].slice(0, 200)}`);
        return sendJson(res, 201, { entry });
      } catch (err) {
        throw new HttpError(409, err.message);
      }
    }
    if (action === 'input') {
      if (!terminal.input(key, String(body.text ?? ''))) throw new HttpError(409, '没有正在运行的命令');
      return sendJson(res, 200, { ok: true });
    }
    if (action === 'stop') {
      if (!terminal.stop(key)) throw new HttpError(409, '没有正在运行的命令');
      return sendJson(res, 200, { ok: true });
    }
    terminal.clear(key);
    return sendJson(res, 200, terminal.snapshot(key, dir));
  }

  const subscribeBrowser = snapshotStream(browser, () => browser.snapshot());
  async function browserApi(req, res, path, method) {
    if (!browser) throw new HttpError(404, '浏览器功能未启用');
    if (path === '/api/browser' && method === 'GET') return sendJson(res, 200, { browser: browser.snapshot() });
    if (path === '/api/browser/events' && method === 'GET') {
      return subscribeBrowser(res);
    }
    if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
    const body = await readBody(req);
    try {
      if (path === '/api/browser/start') await browser.start();
      else if (path === '/api/browser/stop') await browser.stop('所有者关闭');
      else if (path === '/api/browser/takeover') browser.takeover(ID_RE.test(String(body.convId || '')) ? body.convId : null);
      else if (path === '/api/browser/handback') {
        const r = await browser.handback();
        return sendJson(res, 200, { browser: browser.snapshot(), ...r });
      } else throw new HttpError(404, '接口不存在');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(409, err.message);
    }
    return sendJson(res, 200, { browser: browser.snapshot() });
  }

  /**
   * POST a whole file, or (`?id=<uuid>&at=<bytes>&size=<bytes>`) its next piece; GET `?id=` asks
   * how far that upload has got, DELETE drops it. All at one address, as the web server in front
   * only lets bodies this large through here (deploy/nginx.example.conf).
   */
  async function upload(req, res, url) {
    let name = '';
    try { name = decodeURIComponent(String(req.headers['x-file-name'] || '')); } catch { /* keep empty */ }
    const id = url.searchParams.get('id');
    if (id) {
      if (!ID_RE.test(id)) throw new HttpError(400, '上传参数无效');
      const view = (r) => (r.item ? { attachment: uploads.publicView(r.item) } : { at: r.at });
      if (req.method === 'GET') return sendJson(res, 200, view(await uploads.progress(id)));
      if (req.method === 'DELETE') { await uploads.discard(id); return sendJson(res, 200, {}); }
      const r = await uploads.append(id, req, {
        at: Number(url.searchParams.get('at')), size: Number(url.searchParams.get('size')), name, type: req.headers['content-type'],
      });
      if (res.destroyed) return undefined;
      req.resume();
      if (r.error) throw new HttpError(400, r.error);
      return sendJson(res, r.gap ? 409 : r.item ? 201 : 200, view(r));
    }
    if (req.method !== 'POST') throw new HttpError(404, '接口不存在');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_UPLOAD) throw new HttpError(413, `文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限`);
    const result = await uploads.save(req, { name, type: req.headers['content-type'] });
    if (result.error) throw new HttpError(400, result.error);
    return sendJson(res, 201, { attachment: uploads.publicView(result.item) });
  }

  async function serveUpload(req, res, id, action, url) {
    if (uploads.cleaned(id)) throw new HttpError(410, '文件已清理');
    const u = uploads.get(id);
    if (!u) throw new HttpError(404, '附件不存在');
    const st = await stat(u.path).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, '附件已丢失');
    if (action === 'preview') {
      const file = await buildPreview(u.path, { display: u.name, name: u.name, sheet: Number(url.searchParams.get('sheet')) || 0, tail: url.searchParams.get('tail') === '1' });
      return sendJson(res, 200, { file });
    }
    if (action === 'part') return sendPart(res, await previewPart(u.path, url.searchParams.get('entry') || ''));
    const type = typeOf(u.name) || (/^(image|audio|video)\//.test(u.type) ? u.type : null);
    return sendFile(req, res, {
      path: u.path, name: u.name, size: st.size, type, download: url.searchParams.get('download') === '1', cache: 'private, max-age=86400',
      html: url.searchParams.get('render') === 'html',
    });
  }

  async function hostFilesApi(req, res, url, action) {
    const convId = url.searchParams.get('conv');
    const conv = convId && ID_RE.test(convId) ? store.get(convId) : null;
    const base = conv ? cwdOf(conv) : cfg.claudeCwd;
    const raw = url.searchParams.get('path') || '';
    if (action === 'file') {
      const real = await hostFiles.locate(raw, base);
      const file = await buildPreview(real, { display: real, sheet: Number(url.searchParams.get('sheet')) || 0, tail: url.searchParams.get('tail') === '1' });
      return sendJson(res, 200, { file: { ...file, absolute: true } });
    }
    const { real, size } = await hostFiles.file(raw, base);
    if (action === 'part') return sendPart(res, await previewPart(real, url.searchParams.get('entry') || ''));
    const name = real.split('/').pop();
    return sendFile(req, res, {
      path: real, name, size, type: typeOf(name), download: url.searchParams.get('download') === '1', html: url.searchParams.get('render') === 'html',
    });
  }

  async function remoteImage(req, res, url) {
    const img = await remoteImages.get(url.searchParams.get('url'));
    return sendFile(req, res, { path: img.path, name: 'image', size: img.size, type: img.type, cache: 'private, max-age=86400' });
  }

  function onUpgrade(req, socket) {
    socket.on('error', () => {});
    let url;
    try { url = new URL(req.url, 'http://local'); } catch { return rejectUpgrade(socket, 400, 'Bad Request'); }
    if (url.pathname !== '/api/browser/vnc' || !browser) return rejectUpgrade(socket, 404, 'Not Found');
    if (!checkHost(req.headers.host, cfg.allowedHosts)) return rejectUpgrade(socket, 421, 'Misdirected Request');
    if (!checkOrigin(req.headers)) return rejectUpgrade(socket, 403, 'Forbidden');
    if (!sessions.validate(readCookie(req, COOKIE))) return rejectUpgrade(socket, 401, 'Unauthorized');
    browser.connectViewer().then((vnc) => {
      if (socket.destroyed) { vnc.destroy(); return; }
      if (!acceptUpgrade(req, socket, { protocols: ['binary'] })) { vnc.destroy(); return; }
      sessions.hold(readCookie(req, COOKIE), socket, () => socket.destroy());
      socket.setNoDelay(true);
      const filter = new RfbFilter(() => browser.canInput());
      bridge(socket, vnc, { filterIn: (chunk) => filter.push(chunk) });
    }).catch((err) => {
      log.warn('打开浏览器画面失败', err.message);
      rejectUpgrade(socket, 503, 'Service Unavailable');
    });
    return undefined;
  }

  return {
    tasksApi, receiveTaskHook, projectsApi, remoteHostsApi, machinesApi, terminalApi, browserApi,
    upload, serveUpload, hostFilesApi, remoteImage, onUpgrade,
  };
}
