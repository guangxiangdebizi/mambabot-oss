// HTTP for shared projects.
// - memberApi: everything under /api/team. Members come in here and nowhere else, so what they can
//   reach is exactly the table below; a request it does not list is 404. The owner's cookie means
//   nothing here, and the cookie or key of a member means nothing outside.
// - ownerApi: /api/projects/<id>/team, behind the owner's own sign-in.
import { readFile } from 'node:fs/promises';
import { checkOrigin } from './auth.js';
import { AppEvents } from './events.js';
import { HttpError, clientKey, readBody, readCookie, sendJson, sendPart } from './http.js';
import { sendFile } from './preview.js';
import { FileError } from './projects.js';
import { CHUNK } from './team-files.js';
import { memberRpc } from './team-mcp.js';
import { snapshot } from './shares.js';
import { OWNER, TeamError } from './team-store.js';

export const TEAM_PATH = /^\/api\/team(\/|$)/;
export const TEAM_COOKIE = 'aw_team';
const COOKIE_AGE = 90 * 24 * 3600;
const DEVICE_LINK_MS = 15 * 60 * 1000;
const PER_MINUTE = 300;
const NOTE_BODY = 40 * 1024;

// A path the file system itself refuses (a file where a folder is needed, a name too long).
const BAD_PATH = new Set(['ENOTDIR', 'EISDIR', 'EEXIST', 'ENOENT', 'ENAMETOOLONG', 'EINVAL', 'ENOTEMPTY']);
const asHttp = async (fn) => {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof TeamError || err instanceof FileError) throw new HttpError(err.status, err.message);
    if (BAD_PATH.has(err.code)) throw new HttpError(400, '这个路径用不了，换个名字或位置');
    throw err;
  }
};

async function readRaw(req, max) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > max) throw new HttpError(413, '分块过大');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

export function createTeamRoutes({ cfg, log, team, files, projects, audit, notifications, store }) {
  const flags = `Path=/api/team; HttpOnly; SameSite=Strict${cfg.cookieSecure ? '; Secure' : ''}`;
  const setCookie = (value, age) => ({ 'Set-Cookie': `${TEAM_COOKIE}=${value}; Max-Age=${age}; ${flags}` });
  const originOf = (req) => `${cfg.cookieSecure ? 'https' : 'http'}://${req.headers.host}`;
  const nameOf = (projectId) => projects.get(projectId)?.name || '';
  const channels = new Map();
  const transfers = new Map();
  function track(c, stream) {
    if (!transfers.has(c.id)) transfers.set(c.id, new Set());
    const active = transfers.get(c.id);
    const entry = { c, stream };
    active.add(entry);
    c.res.once('close', () => {
      active.delete(entry);
      if (!active.size) transfers.delete(c.id);
    });
  }
  function checkTransfers(id) {
    for (const { c, stream } of transfers.get(id) || []) {
      if (team.actor(id, c.person) && (c.key ? team.byToken(c.key) : team.personOfCookie(c.cookie))) continue;
      // One last invalidation prompts the client to clear its view. No project data on this stream.
      if (stream) c.res.end('event: sync\ndata: {}\n\n');
      else c.res.destroy();
    }
  }
  function watch(c) {
    track(c, true);
    if (!channels.has(c.id)) channels.set(c.id, new AppEvents());
    const channel = channels.get(c.id);
    channel.subscribe(c.res, { sync: {} });
    c.res.once('close', () => {
      if (!channel.clients.size && channels.get(c.id) === channel) channels.delete(c.id);
    });
  }
  const tell = (title, body) => notifications.dispatch({ kind: 'team', title, body }).catch(() => {});
  const logAudit = (action, summary, projectId, ip) => audit.record({ action, summary, projectId, ip })
    .catch((err) => log.warn('共享项目记录写入失败', err.message));

  /* ---------- how much one member may ask for ---------- */
  const spent = new Map();
  function spend(who) {
    const minute = Math.floor(Date.now() / 60000);
    const s = spent.get(who);
    if (!s || s.minute !== minute) {
      if (spent.size > 500) spent.clear();
      spent.set(who, { minute, n: 1 });
    } else if ((s.n += 1) > PER_MINUTE) throw new HttpError(429, '操作太频繁，请稍后再试');
  }

  const mine = (person) => team.projectsOf(person.id).filter(({ projectId }) => projects.get(projectId))
    .map(({ projectId, ...access }) => ({ id: projectId, name: nameOf(projectId), ...access }));

  function published(id, convId) {
    const item = team.space(id)?.published?.find((x) => x.convId === convId);
    if (!item) throw new HttpError(404, '这份对话已被收回');
    return item;
  }

  function inviteInfo(link) {
    const { person, projectId, expiresAt } = team.invitation(link);
    const project = mine(person).find((p) => p.id === projectId);
    if (!project) throw new HttpError(410, '请使用项目主人生成的工作空间邀请码');
    return { project, name: person.name, expiresAt };
  }

  /* ---------- inside one project: [method, path after the project, needs editing, handler] ---------- */
  const q = (url, name) => url.searchParams.get(name) || '';
  const changed = (c, what) => team.record(c.id, c.actor, what);
  // A body can take minutes to arrive; whoever was removed meanwhile no longer gets to use it.
  const bodyOf = async (c, read = readBody, max = undefined) => {
    const body = await read(c.req, max);
    c.authorize();
    return body;
  };
  const inProject = [
    ['GET', /^\/events$/, false, watch],
    ['GET', /^$/, false, async (c) => sendJson(c.res, 200, {
      id: c.id, name: nameOf(c.id), me: { id: c.actor.id, name: c.person.name, role: c.actor.role, accessUntil: c.actor.accessUntil },
      ...team.view(c.id), ai: Boolean(team.member(c.id, c.person.id).token),
    })],
    ['GET', /^\/published\/([0-9a-f-]{36})$/, false, (c) => sendJson(c.res, 200, published(c.id, c.m[1]))],
    ['POST', /^\/discussion$/, true, async (c) => {
      const body = await bodyOf(c, readBody, NOTE_BODY);
      await team.discuss(c.id, c.actor, body.text);
      return sendJson(c.res, 201, { ok: true });
    }],
    ['PUT', /^\/manage\/about$/, true, async (c) => {
      const body = await bodyOf(c);
      if (c.actor.role !== 'manager' || c.via === 'ai') throw new HttpError(403, '仅空间管理员可操作');
      await team.setAbout(c.id, body.about);
      await changed(c, '修改了工作空间说明');
      return sendJson(c.res, 200, { ok: true });
    }],
    ['PATCH', /^\/manage\/members\/([0-9a-f-]{36})$/, true, async (c) => {
      const { role } = await bodyOf(c);
      const target = team.member(c.id, c.m[1]);
      if (c.actor.role !== 'manager' || c.via === 'ai' || !team.active(target) || target.role === 'manager' ||
          !['viewer', 'editor'].includes(role)) throw new HttpError(403, '只能调整普通成员的读写权限');
      await team.setRole(c.id, c.m[1], role, undefined, c.actor);
      return sendJson(c.res, 200, { ok: true });
    }],
    ['GET', /^\/tree$/, false, async (c) => sendJson(c.res, 200, await files.list(c.id, q(c.url, 'path')))],
    ['GET', /^\/find$/, false, async (c) => sendJson(c.res, 200, { files: await files.find(c.id, q(c.url, 'q')) })],
    ['GET', /^\/file$/, false, async (c) => sendJson(c.res, 200, { file: await files.preview(c.id, q(c.url, 'path'), { sheet: Number(q(c.url, 'sheet')) || 0, tail: q(c.url, 'tail') === '1' }) })],
    ['GET', /^\/part$/, false, async (c) => sendPart(c.res, await files.part(c.id, q(c.url, 'path'), q(c.url, 'entry')))],
    ['GET', /^\/raw$/, false, async (c) => {
      track(c, false);
      const file = await files.raw(c.id, q(c.url, 'path'));
      if (c.res.destroyed) return;
      return sendFile(c.req, c.res, { ...file, download: q(c.url, 'download') === '1', html: q(c.url, 'render') === 'html', cache: 'private, no-store' });
    }],
    ['PUT', /^\/file$/, true, async (c) => {
      const body = await bodyOf(c, readBody, 6 * 1024 * 1024 + 64 * 1024);
      const file = await files.write(c.id, body.path, body.content, { expectedMtimeMs: body.mtimeMs ?? null, authorize: c.authorize });
      await changed(c, `改了 ${file.path}`);
      return sendJson(c.res, 200, { file });
    }],
    ['DELETE', /^\/file$/, true, async (c) => {
      const { path } = await files.remove(c.id, q(c.url, 'path'), c.authorize);
      await changed(c, `删除了 ${path}`);
      return sendJson(c.res, 200, { path });
    }],
    ['POST', /^\/folder$/, true, async (c) => {
      const { path } = await files.mkdir(c.id, (await bodyOf(c)).path, c.authorize);
      await changed(c, `新建文件夹 ${path}`);
      return sendJson(c.res, 201, { path });
    }],
    ['POST', /^\/rename$/, true, async (c) => {
      const body = await bodyOf(c);
      const done = await files.rename(c.id, body.from, body.to, c.authorize);
      await changed(c, `把 ${done.from} 改名为 ${done.to}`);
      return sendJson(c.res, 200, done);
    }],
    ['POST', /^\/uploads$/, true, async (c) => sendJson(c.res, 201, await files.begin(c.id, c.person.id, await bodyOf(c)))],
    ['PUT', /^\/uploads\/([0-9a-f-]{36})$/, true, async (c) => sendJson(c.res, 200, await files.piece(c.id, c.person.id, c.m[1], Number(q(c.url, 'i') || NaN), await bodyOf(c, readRaw, CHUNK)))],
    ['POST', /^\/uploads\/([0-9a-f-]{36})\/finish$/, true, async (c) => {
      const file = await files.finish(c.id, c.person.id, c.m[1], c.authorize);
      await changed(c, `${file.replaced ? '更新了' : '上传了'} ${file.path}`);
      return sendJson(c.res, 200, { file });
    }],
    ['POST', /^\/tasks$/, true, async (c) => {
      const body = await bodyOf(c, readBody, NOTE_BODY);
      return sendJson(c.res, 201, { task: await team.addTask(c.id, c.actor, body) });
    }],
    ['PATCH', /^\/tasks\/([0-9a-f-]{36})$/, true, async (c) => {
      const body = await bodyOf(c, readBody, NOTE_BODY);
      const task = await team.stepTask(c.id, c.actor, c.m[1], body);
      if (body.action === 'submit') tell(`${c.actor.name} 交付了「${task.title}」`, `${nameOf(c.id)}：打开「共享项目」验收`);
      return sendJson(c.res, 200, { task });
    }],
  ];

  async function project(c, id, rest) {
    c.id = id;
    c.actor = team.actor(id, c.person, c.via);
    if (!c.actor || !projects.get(id)) throw new HttpError(404, '项目不存在，或者你已经不在这个项目里');
    c.authorize = () => {
      c.actor = team.actor(id, c.person, c.via);
      if (!c.actor || !projects.get(id) || !(c.key ? team.byToken(c.key) : team.personOfCookie(c.cookie))) throw new HttpError(404, '项目不存在，或者你已经不在这个项目里');
      team.mayEdit(c.actor);
    };
    for (const [method, re, edits, run] of inProject) {
      if (method !== c.method || !(c.m = re.exec(rest))) continue;
      if (edits) team.mayEdit(c.actor);
      if (method !== 'PUT' || !rest.startsWith('/uploads/')) spend(c.person.id);
      return run(c);
    }
    throw new HttpError(404, '接口不存在');
  }

  /** A member's own AI: its key opens one project, and none of the member's account. */
  async function withKey(req, res, url, path, key) {
    const hit = team.byToken(key);
    if (!hit || !projects.get(hit.projectId)) throw new HttpError(401, '接入密钥无效或已停用');
    if (path === '/mcp') {
      if (hit.mount) throw new HttpError(403, '工作空间接入不能用作 AI 密钥');
      if (req.method !== 'POST') { res.writeHead(405, { Allow: 'POST' }); return res.end(); }
      spend(hit.person.id);
      const msg = await readBody(req, 1024 * 1024);
      if (!team.byToken(key) || !projects.get(hit.projectId)) throw new HttpError(401, '接入已停用');
      const answer = await memberRpc({
        authorize: () => {
          if (!team.byToken(key) || !projects.get(hit.projectId)) throw new TeamError(401, '接入已停用');
          team.mayEdit(team.actor(hit.projectId, hit.person, 'ai'));
        },
        team, files, project: projects.get(hit.projectId), actor: team.actor(hit.projectId, hit.person, 'ai'), origin: originOf(req),
      }, msg);
      if (msg.method === 'tools/call' && msg.params?.name === 'submit_task' && !answer?.result?.isError) tell(`${hit.person.name} 的 AI 交付了一个任务`, `${nameOf(hit.projectId)}：打开「共享项目」验收`);
      if (!answer) { res.writeHead(202); return res.end(); }
      return sendJson(res, 200, answer);
    }
    const m = /^\/projects\/current(\/.*)?$/.exec(path);
    if (!m) throw new HttpError(404, '接口不存在');
    return project({ req, res, url, method: req.method, person: hit.person, key, via: hit.mount ? 'mount' : 'ai' }, hit.projectId, m[1] || '');
  }

  async function memberApi(req, res, url) {
    return asHttp(async () => {
      const path = url.pathname.slice('/api/team'.length);
      const { method } = req;
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      if (path === '/cli.mjs' && method === 'GET') {
        const script = await readFile(new URL('./team-cli.mjs', import.meta.url), 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-cache' });
        return res.end(script.replace('__ORIGIN__', originOf(req)));
      }
      const bearer = /^Bearer (\S+)$/i.exec(req.headers.authorization || '');
      if (bearer || path === '/mcp') return withKey(req, res, url, path, bearer?.[1]);

      if (method === 'POST' && ['/federation/preview', '/federation/redeem'].includes(path)) {
        if (req.headers['x-mamba-workspace'] !== '1' || req.headers.origin || req.headers.cookie) throw new HttpError(403, '请从自己的工作空间加入');
        spend(clientKey(req, cfg.trustProxy));
        const { link } = await readBody(req, 4096);
        const info = inviteInfo(link);
        if (path.endsWith('/preview')) return sendJson(res, 200, info);
        const key = await team.mount(link);
        logAudit('team_mounted', `${info.name} 添加了 ${info.project.name}`, info.project.id, clientKey(req, cfg.trustProxy));
        tell(`${info.name} 添加了共享工作空间`, info.project.name);
        return sendJson(res, 200, { ...info, key });
      }

      if (method !== 'GET' && !checkOrigin(req.headers)) throw new HttpError(403, '请求来源无效');
      if (path === '/invite' && method === 'POST') {
        const { link, detail } = await readBody(req, 4096);
        const person = team.invited(link);
        if (detail) return sendJson(res, 200, { name: person.name, projects: mine(person) });
        return sendJson(res, 200, { name: person.name, projects: mine(person).map((p) => p.name) });
      }
      if (path === '/join' && method === 'POST') {
        const { person, cookie, first, projectId } = await team.join((await readBody(req)).link, { ua: req.headers['user-agent'] });
        const names = mine(person).map((p) => p.name).join('、');
        logAudit('team_joined', `${person.name} ${first ? '加入了' : '在新的浏览器打开了'}共享项目 ${names}`, null, clientKey(req, cfg.trustProxy));
        if (first) tell(`${person.name} 加入了共享项目`, names);
        return sendJson(res, 200, { ok: true, projectId }, setCookie(cookie, COOKIE_AGE));
      }

      const cookie = readCookie(req, TEAM_COOKIE);
      const person = team.personOfCookie(cookie);
      if (!person) throw new HttpError(401, '请用项目主人发给你的邀请链接打开');
      if (path === '/me' && method === 'GET') return sendJson(res, 200, { me: { id: person.id, name: person.name }, projects: mine(person) }, setCookie(cookie, COOKIE_AGE));
      if (path === '/logout' && method === 'POST') {
        await team.signOut(cookie);
        for (const id of transfers.keys()) checkTransfers(id);
        return sendJson(res, 200, { ok: true }, setCookie('', 0));
      }
      if (path === '/device-link' && method === 'POST') return sendJson(res, 200, { link: await team.newInvite(person.id, DEVICE_LINK_MS) });
      const m = /^\/projects\/([0-9a-f-]{36})(\/.*)?$/.exec(path);
      if (!m) throw new HttpError(404, '接口不存在');
      if (m[2] === '/key' && ['POST', 'DELETE'].includes(method)) {
        if (!team.actor(m[1], person) || !projects.get(m[1])) throw new HttpError(404, '项目不存在，或者你已经不在这个项目里');
        if (method === 'POST') return sendJson(res, 201, { key: await team.newToken(m[1], person.id) });
        await team.dropToken(m[1], person.id);
        return sendJson(res, 200, { ok: true });
      }
      return project({ req, res, url, method, person, cookie, via: 'web' }, m[1], m[2] || '');
    });
  }

  /* ---------- the owner ---------- */

  async function ownerApi(req, res, method, id, rest) {
    return asHttp(async () => {
      const p = projects.get(id);
      if (!p) throw new HttpError(404, '项目不存在');
      if (p.remote) throw new HttpError(400, '远程电脑上的项目暂时不能共享，请建一个放在服务器上的项目');
      const ip = clientKey(req, cfg.trustProxy);
      const answer = (extra = {}, status = 200) => sendJson(res, status, { team: team.ownerView(id), dir: p.dir, ...extra });
      if (rest === '' && method === 'GET') return answer();
      if (rest === '' && method === 'PUT') {
        await team.setAbout(id, (await readBody(req)).about);
        return answer();
      }
      if (rest === '/members' && method === 'POST') {
        const { personId, invite } = await team.addMember(id, { role: 'viewer', ...await readBody(req) });
        logAudit('team_invited', `邀请 ${team.nameOf(personId)} 加入共享项目 ${p.name}`, id, ip);
        return answer({ link: invite, personId }, 201);
      }
      const mm = /^\/members\/([0-9a-f-]{36})(\/link)?$/.exec(rest);
      if (mm) {
        const name = team.nameOf(mm[1]);
        if (!team.member(id, mm[1])) throw new HttpError(404, '成员不存在');
        if (mm[2] && method === 'POST') return answer({ link: await team.newInvite(mm[1], undefined, id), personId: mm[1] }, 201);
        if (!mm[2] && method === 'PATCH') {
          const { role, accessUntil } = await readBody(req);
          await team.setRole(id, mm[1], role, accessUntil);
          logAudit('team_access', `更新 ${name} 在 ${p.name} 的权限或期限`, id, ip);
          return answer();
        }
        if (!mm[2] && method === 'DELETE') {
          await team.removeMember(id, mm[1]);
          logAudit('team_removed', `把 ${name} 移出共享项目 ${p.name}`, id, ip);
          return answer();
        }
      }
      if (rest === '/discussion' && method === 'POST') {
        await team.discuss(id, OWNER, (await readBody(req, NOTE_BODY)).text);
        return answer({}, 201);
      }
      if (rest === '/published' && method === 'GET') {
        return sendJson(res, 200, { choices: store.list().filter((x) => x.projectId === id).map((x) => ({ id: x.id, title: x.title || '未命名对话' })) });
      }
      const chat = /^\/published\/([0-9a-f-]{36})$/.exec(rest);
      if (chat && method === 'GET') return sendJson(res, 200, published(id, chat[1]));
      if (chat && ['PUT', 'DELETE'].includes(method)) {
        let copy = null;
        if (method === 'PUT') {
          const conv = store.get(chat[1]);
          if (!conv || conv.projectId !== id) throw new HttpError(404, '该对话不在这个项目里');
          const messages = snapshot(conv).filter((x) => x.text).map(({ role, text }) => ({ role, text }));
          if (!messages.length) throw new HttpError(400, '对话里还没有文字');
          copy = { title: conv.title || '未命名对话', messages };
        }
        await team.publish(id, chat[1], copy);
        return answer();
      }
      if (rest === '/tasks' && method === 'POST') { await team.addTask(id, OWNER, await readBody(req, NOTE_BODY)); return answer({}, 201); }
      const tm = /^\/tasks\/([0-9a-f-]{36})$/.exec(rest);
      if (tm && method === 'PATCH') { await team.stepTask(id, OWNER, tm[1], await readBody(req, NOTE_BODY)); return answer(); }
      throw new HttpError(404, '接口不存在');
    });
  }

  return {
    memberApi, ownerApi,
    notify(id) { checkTransfers(id); channels.get(id)?.emit('sync', {}); },
    close() { team.close(); for (const channel of channels.values()) channel.closeAll(); },
  };
}
