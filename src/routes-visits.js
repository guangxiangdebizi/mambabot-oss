import { checkOrigin } from './auth.js';
import { AppEvents } from './events.js';
import { clientKey, HttpError, readBody, readCookie, sendJson } from './http.js';
import { VisitStore } from './visit-store.js';

const COOKIE = 'aw_text_visit';
const gone = () => new HttpError(410, '参观已结束或已撤销，请联系邀请人');
const profile = ({ name, count, createdAt, expiresAt }) => ({ name, count, createdAt, expiresAt, now: Date.now() });

export function createVisitRoutes({ cfg, store, audit }) {
  const visits = new VisitStore(cfg);
  const channels = new Map();
  const cookie = (value, seconds) => ({
    'Set-Cookie': COOKIE + '=' + value + '; Max-Age=' + seconds + '; Path=/api/visit; HttpOnly; SameSite=Strict' + (cfg.cookieSecure ? '; Secure' : ''),
  });
  const record = (req, action, entry) => audit.record({
    action, actor: 'visitor', summary: entry.name + ' · 对话只读参观', ip: clientKey(req, cfg.trustProxy),
  }).catch(() => {});

  function disconnect(id) {
    const channel = channels.get(id);
    if (!channel) return;
    clearTimeout(channel.timer);
    channel.emit('ended', {});
    channel.closeAll();
    channels.delete(id);
  }

  function watch(res, entry) {
    if (!channels.has(entry.id)) {
      const stream = new AppEvents();
      channels.set(entry.id, stream);
      const expire = () => {
        const remaining = entry.expiresAt - Date.now();
        if (remaining <= 0) disconnect(entry.id);
        else stream.timer = setTimeout(expire, Math.min(2147483647, remaining)).unref();
      };
      expire();
    }
    const active = channels.get(entry.id);
    if (!active) throw gone();
    active.subscribe(res);
  }

  async function owner(req, res, path, delegated) {
    if (delegated) throw new HttpError(403, '只有所有者可以领取和撤销参观邀请');
    const revoke = /^\/api\/visit-invitations\/([0-9a-f-]{36})$/.exec(path);
    if (req.method === 'DELETE' && revoke) {
      const found = (await visits.owner()).find((v) => v.id === revoke[1]);
      if (!found || !await visits.end(found.id)) throw new HttpError(404, '授权已结束');
      disconnect(found.id);
      await audit.record({ action: 'visit_revoked', summary: '撤销只读参观：' + found.name });
    } else if (req.method !== 'GET' || path !== '/api/visit-invitations') throw new HttpError(404, '操作不存在');
    return sendJson(res, 200, { invitations: await visits.owner() });
  }

  async function guest(req, res, path) {
    const { method } = req;
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (method !== 'GET' && !checkOrigin(req.headers)) throw new HttpError(403, '请求来源无效');
    if (method === 'POST' && (path === '/api/visit/preview' || path === '/api/visit/join')) {
      const { link } = await readBody(req, 4096);
      if (path.endsWith('/preview')) {
        if (await visits.canReopen(readCookie(req, COOKIE), link)) return sendJson(res, 200, { resume: true });
        const slot = await visits.match(link);
        if (!slot) throw new HttpError(410, '邀请码已使用或已失效');
        return sendJson(res, 200, profile(slot.entry));
      }
      const joined = await visits.redeem(link);
      if (!joined) throw new HttpError(410, '邀请码已使用或已失效');
      record(req, 'visit_joined', joined);
      return sendJson(res, 200, profile(joined), cookie(joined.cookie, Math.ceil((joined.expiresAt - Date.now()) / 1000)));
    }

    const credential = readCookie(req, COOKIE);
    const access = await visits.session(credential);
    if (!access) throw gone();
    const { entry } = access;
    if (method === 'POST' && path === '/api/visit/logout') {
      await visits.end(entry.id, true);
      disconnect(entry.id);
      return sendJson(res, 200, { ok: true }, cookie('', 0));
    }
    if (method !== 'GET') throw new HttpError(403, '参观仅可阅读');
    if (path === '/api/visit/status') return sendJson(res, 200, profile(entry));
    if (path === '/api/visit/events') return watch(res, entry);
    const m = /^\/api\/visit\/conversations\/(\d+)$/.exec(path);
    let result;
    if (path === '/api/visit/conversations') {
      result = { ...profile(entry), conversations: await visits.list(access, store) };
    } else if (m) {
      result = await visits.read(access, Number(m[1]), store);
      if (!result) throw new HttpError(404, '对话已不可用');
    } else throw new HttpError(404, '操作不存在');
    if (!(await visits.session(credential))) throw gone();
    return sendJson(res, 200, result);
  }

  return { owner, guest, close() { for (const id of channels.keys()) disconnect(id); } };
}
