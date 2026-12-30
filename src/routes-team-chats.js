// HTTP for the chats of a shared project: entries for the members' table in routes-team.js (which
// has let the member in and knows the project), and the owner's settings for them. What may be read
// is decided in team-chats.js; nothing here reads a chat any other way.
import { stat } from 'node:fs/promises';
import { HttpError, readBody, sendJson } from './http.js';
import { sendFile } from './preview.js';
import { PublishedChats, readCopy } from './published-chats.js';

const ID = '[0-9a-f-]{36}';

/**
 * `chatsOf(c)`: the member's view of the project's chats; `track(c, options)`: OpenViews.track.
 * Reading takes time, so `c.authorize(false)` asks once more before anything goes out.
 */
export function teamChatRoutes({ chatsOf, track, uploads }) {
  const param = (c, name) => c.url.searchParams.get(name) || undefined;
  return [
    ['GET', new RegExp(`^/published/(${ID})$`), false, (c) => sendJson(c.res, 200, chatsOf(c).snapshot(c.m[1]))],
    ['GET', new RegExp(`^/live/(${ID})$`), false, async (c) => {
      const chat = await chatsOf(c).read(c.m[1], { before: param(c, 'before'), after: param(c, 'after'), around: param(c, 'around'), from: param(c, 'from') });
      c.authorize(false);
      return sendJson(c.res, 200, chat);
    }],
    ['GET', /^\/chat-search$/, false, async (c) => {
      const matches = await chatsOf(c).search(param(c, 'q'), () => c.res.destroyed);
      c.authorize(false);
      return sendJson(c.res, 200, { matches });
    }],
    ['GET', new RegExp(`^/media/(${ID})/(${ID})$`), false, async (c) => {
      const [, convId, fileId] = c.m;
      const still = () => chatsOf(c).holds(convId, fileId);
      const file = await still() ? uploads.get(fileId) : null;
      const st = file ? await stat(file.path).catch(() => null) : null;
      c.authorize(false);
      if (!st?.isFile() || !chatsOf(c).shows(convId) || !chatsOf(c).media()) throw new HttpError(404, '附件不可用，或已经清理');
      track(c, { still });
      return sendFile(c.req, c.res, { path: file.path, name: file.name, size: st.size, type: file.type, download: true, cache: 'private, no-store' });
    }],
  ];
}

/** The owner's side, below /api/projects/<id>/team. Returns false for a path that is not one of these. */
export function teamChatSettings({ team, chats, store, logAudit }) {
  const copies = new PublishedChats(team, store);
  return async function settings({ req, res, method, id, project, rest, ip, answer }) {
    if (rest === '/sharing' && method === 'PUT') {
      const policy = await readBody(req, 512 * 1024);
      await team.setSharing(id, policy, new Set(chats.choices(id).map((c) => c.id)));
      await logAudit('team_sharing', `调整 ${project.name} 的协作范围`, id, ip);
      return answer();
    }
    if (rest === '/published' && method === 'GET') return sendJson(res, 200, { choices: chats.choices(id) });
    const [, kind, convId] = new RegExp(`^/(published|chats)/(${ID})$`).exec(rest) || [];
    if (!kind) return false;
    const inHere = () => {
      if (store.glance(convId)?.projectId !== id) throw new HttpError(404, '该对话不在这个项目里');
    };
    if (kind === 'chats' && method === 'PUT') {
      const { hidden } = await readBody(req);
      inHere();
      if (typeof hidden !== 'boolean') throw new HttpError(400, '请说明是否对成员隐藏');
      await team.hideChat(id, convId, hidden);
      await logAudit('team_sharing', `${hidden ? '把一个对话设为私密' : '取消一个对话的私密'}：${project.name}`, id, ip);
      return answer();
    }
    if (kind !== 'published') return false;
    if (method === 'GET') {
      const item = team.space(id)?.published?.find((x) => x.convId === convId);
      if (!item) throw new HttpError(404, '这份对话已被收回');
      return sendJson(res, 200, readCopy(item)); // what the members read
    }
    if (method === 'DELETE') { await team.publish(id, convId, null); return answer(); }
    if (method !== 'PUT') return false;
    inHere();
    if (team.sharing(id).exclude.includes(convId)) throw new HttpError(409, '这个对话设为不给成员看，请先在「设置」里取消');
    const conv = await store.peek(convId);
    if (conv?.projectId !== id || !await copies.publish(id, conv)) throw new HttpError(400, '对话里还没有文字');
    return answer();
  };
}
