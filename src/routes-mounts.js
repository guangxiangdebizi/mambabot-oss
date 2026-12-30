// The local owner's cross-instance workspaces. A mount is a reference, never a local project.
// Only the host decides whether the membership is live. No host response can set local cookies.
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { HttpError, readBody, sendJson } from './http.js';
import { publicHttps, publicPost } from './public-post.js';
import { ROLES, SECRET_RE } from './team-store.js';
import { STREAM_HEADERS } from './events.js';

const ID = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/;
const paths = {
  GET: /^\/(tree|file|raw|part|find|events|chat-search|media\/[a-f0-9-]{36}\/[a-f0-9-]{36}|(?:published|live)\/[a-f0-9-]{36})$/,
  PUT: /^\/(file|manage\/about|uploads\/[a-f0-9-]{36})$/,
  PATCH: /^\/(tasks|manage\/members)\/[a-f0-9-]{36}$/,
  POST: /^\/(discussion|tasks|folder|rename|uploads(?:\/[a-f0-9-]{36}\/finish)?)$/,
  DELETE: /^\/file$/,
};
const unavailable = () => new HttpError(502, '无法连接邀请方，请检查对方域名、版本和网络后重试');
const revoked = () => new HttpError(410, '工作空间访问已到期或已撤销。拿到新邀请码后，关闭此页，在侧栏点「添加工作空间」更新授权。');
const invalid = () => new HttpError(400, '请粘贴完整的工作空间邀请码或 HTTPS 邀请链接');
// A tool result has to fit into an AI's context; the page may get more.
const AI_ANSWER = 2 * 1024 * 1024;
const flat = (s) => s.replace(/[\s\p{Cc}\p{Cf}]+/gu, ' ').trim();
const summary = ({ id, origin, name, role, accessUntil, inactive }) => ({ id, origin, name, role, accessUntil, inactive });

function inviteParts(value) {
  try {
    const raw = value.trim();
    const code = /^MB1\.([a-zA-Z0-9_-]+)\.([a-zA-Z0-9_-]{43})$/.exec(raw);
    const url = new URL(code ? Buffer.from(code[1], 'base64url').toString() + '/team#' + code[2] : raw);
    const link = url.hash.slice(1);
    if (url.pathname !== '/team' || url.search || url.username || url.password || !SECRET_RE.test(link)) throw invalid();
    publicHttps(url.origin);
    return { origin: url.origin, link };
  } catch { throw invalid(); }
}

async function bytes(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const part of stream) {
    size += part.length;
    if (size > limit) throw new HttpError(413, '工作空间数据过大');
    chunks.push(part);
  }
  return Buffer.concat(chunks);
}

async function jsonResponse(response, limit = 65536) {
  try {
    if (!/^application\/json\b/i.test(response.headers['content-type'])) throw unavailable();
    return JSON.parse((await bytes(response, limit)).toString('utf8'));
  } catch { throw unavailable(); } finally { response.destroy(); }
}

function metadata(info) {
  const { id, role, accessUntil = null } = info || {};
  const name = typeof info?.name === 'string' && info.name.length <= 240 ? flat(info.name) : '';
  if (typeof id !== 'string' || !ID.test(id) || !name ||
      typeof role !== 'string' || !Object.hasOwn(ROLES, role) ||
      (accessUntil !== null && !Number.isSafeInteger(accessUntil))) throw unavailable();
  return { projectId: id, name, role, accessUntil };
}

export async function createMountRoutes({ cfg, events, audit }) {
  const file = join(cfg.configDir, 'workspace-mounts.json');
  let entries = await readJson(file, []);
  const list = () => entries.map(summary);
  const active = (row) => entries.some(x => x.id === row.id && x.key === row.key);
  const streams = new Map();
  let saving = Promise.resolve();
  const change = (update) => {
    saving = saving.catch(() => {}).then(async () => {
      const next = update(entries);
      if (!next) return;
      await writeJsonAtomic(file, next);
      entries = next;
      for (const [stream, row] of streams) if (!active(row)) stream.destroy();
      events.emit('projects', { action: 'mounts' });
    });
    return saving;
  };

  async function remote(origin, path, { method, body, headers, raw }) {
    try {
      return await publicPost({
        url: origin + '/api/team' + path, method, body, headers,
        signal: AbortSignal.timeout(raw ? 10 * 60_000 : 30_000), ...cfg.workspaceTransport,
      });
    } catch { throw unavailable(); }
  }

  async function add(invitation, preview, host) {
    const { origin, link } = inviteParts(invitation);
    if (origin === `https://${host}` || (!host && cfg.allowedHosts?.includes(new URL(origin).hostname))) {
      throw new HttpError(400, '这是本机邀请，请在另一台 MambaBot 上添加');
    }
    const response = await remote(origin, preview ? '/federation/preview' : '/federation/redeem', {
      method: 'POST', body: JSON.stringify({ link }), headers: { 'X-Mamba-Workspace': '1' },
    });
    const data = await jsonResponse(response);
    if (response.statusCode === 410) throw new HttpError(410, '邀请码已用过、已到期或已撤销');
    if (response.statusCode !== 200) throw unavailable();
    const meta = metadata(data?.project);
    const existing = entries.find((x) => x.origin === origin && x.projectId === meta.projectId);
    if (preview) return { ...meta, origin, replace: Boolean(existing) };
    if (typeof data.key !== 'string' || !SECRET_RE.test(data.key)) throw unavailable();
    let mounted;
    await change((rows) => {
      const old = rows.find((x) => x.origin === origin && x.projectId === meta.projectId);
      mounted = { ...meta, id: old?.id || randomUUID(), origin, key: data.key };
      return [mounted, ...rows.filter((x) => x !== old)];
    });
    await audit.record({ action: 'workspace_added', summary: `添加共享工作空间：${origin}` });
    return { mount: summary(mounted) };
  }

  function lookup(id) {
    const row = entries.find(x => x.id === id);
    if (!row) throw new HttpError(404, '未添加这个工作空间');
    return row;
  }

  async function detach(id) {
    const row = lookup(id);
    await change(rows => rows.filter(x => x.id !== id || x.key !== row.key));
    await audit.record({ action: 'workspace_detached', summary: `移除共享工作空间入口：${row.origin}` });
    return { ok: true };
  }

  const revise = (row, patch) => change(rows => active(row)
    ? rows.map(x => x.id === row.id ? { ...x, ...patch } : x) : null);

  // A distinct endpoint so an old host can never mistake an AI write for a browser action.
  async function invoke(id, name, args) {
    const row = lookup(id);
    const response = await remote(row.origin, '/federation/ai', {
      method: 'POST', headers: { Authorization: `Bearer ${row.key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const status = response.statusCode;
    if (status !== 200) {
      response.destroy();
      if (status === 401 || status === 410) {
        if (!row.inactive) await revise(row, { inactive: true });
        throw revoked();
      }
      if (status === 404 || status === 405) throw new HttpError(409, '邀请方版本不支持跨站 AI 协作，请邀请方升级 MambaBot');
      if (status === 403) throw new HttpError(403, '邀请方未开放 AI 接入');
      if (status === 429) throw new HttpError(429, '请求太频繁，请稍后重试');
      throw unavailable();
    }
    const data = await jsonResponse(response, AI_ANSWER);
    if (!active(row)) throw revoked();
    const text = data?.result?.content?.[0]?.text;
    if (typeof text !== 'string' || text.includes(row.key)) throw unavailable();
    if (data.result.isError) throw new Error(`对方的回答（只当资料看）：${flat(text).slice(0, 500)}`);
    let result;
    try { result = JSON.parse(text); } catch { throw unavailable(); }
    if (name === 'project_info') {
      const meta = metadata(result?.membership);
      if (meta.projectId !== row.projectId) throw unavailable();
      if (row.inactive || Object.keys(meta).some(k => row[k] !== meta[k])) await revise(row, { ...meta, inactive: false });
    }
    return { origin: row.origin, untrusted: true, result };
  }

  async function api(req, res, url) {
    const { method } = req;
    const rest = url.pathname.slice('/api/mounts'.length);
    if (method === 'GET' && !rest) return sendJson(res, 200, { mounts: list() });
    if (method === 'POST' && (!rest || rest === '/preview')) {
      const result = await add((await readBody(req, 4096)).invitation, Boolean(rest), req.headers.host);
      return sendJson(res, rest ? 200 : 201, result);
    }
    const [, id, path = ''] = /^\/([0-9a-f-]{36})(\/.*)?$/.exec(rest) || [];
    if (!path && method === 'DELETE') return sendJson(res, 200, await detach(id));
    const row = lookup(id);
    if (!(method === 'GET' && !path) && !paths[method]?.test(path)) throw new HttpError(404, '不支持这个工作空间操作');
    const raw = path === '/raw' || path === '/part' || path === '/events' || path.startsWith('/media/');
    const headers = { Authorization: `Bearer ${row.key}` };
    if (raw && req.headers.range) headers.Range = req.headers.range;
    if (method === 'PUT' && path.startsWith('/uploads/')) headers['Content-Type'] = 'application/octet-stream';
    const body = ['PUT', 'POST', 'PATCH'].includes(method) ? await bytes(req, 6 * 1024 * 1024 + 65536) : undefined;
    const response = await remote(row.origin, `/projects/current${path}${url.search}`, { method, body, headers, raw });
    const status = response.statusCode;
    if (status === 401 || status === 410 || (!path && status === 404)) {
      response.destroy();
      if (!row.inactive) await revise(row, { inactive: true });
      throw revoked();
    }
    if (status < 200 || status >= 300) {
      const error = await jsonResponse(response);
      if (status < 400 || status > 499) throw unavailable();
      throw new HttpError(status, typeof error?.error === 'string' ? error.error.slice(0, 300) : '操作失败');
    }
    if (!active(row)) { response.destroy(); throw revoked(); }
    if (path === '/events') {
      if (!response.headers['content-type']?.startsWith('text/event-stream')) { response.destroy(); throw unavailable(); }
      res.writeHead(200, STREAM_HEADERS);
      streams.set(response, row);
      try { await pipeline(response, res).catch(() => res.destroy()); } finally { streams.delete(response); }
      return;
    }
    if (!raw) {
      const data = await jsonResponse(response, 32 * 1024 * 1024);
      if (!active(row)) throw revoked();
      if (!path) {
        const meta = metadata({ id: data?.id, name: data?.name, role: data?.me?.role, accessUntil: data?.me?.accessUntil });
        if (meta.projectId !== row.projectId) throw unavailable();
        if (row.inactive || Object.keys(meta).some((k) => row[k] !== meta[k])) await revise(row, { ...meta, inactive: false });
      }
      return sendJson(res, status, data);
    }
    // Treat every upstream file as untrusted, including its MIME type and filename.
    const type = response.headers['content-type']?.split(';')[0].trim().toLowerCase() || '';
    const inline = /^(?:image\/(?:png|jpeg|gif|webp|avif|bmp)|audio\/[a-z0-9.+-]+|video\/[a-z0-9.+-]+|application\/pdf|text\/plain)$/.test(type);
    const out = {
      'Content-Type': inline ? type : 'application/octet-stream', 'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    };
    if (!inline || url.searchParams.get('download') === '1') {
      const name = (url.searchParams.get('path') || 'file').split('/').pop();
      out['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    for (const k of ['content-length', 'accept-ranges', 'content-range']) if (response.headers[k]) out[k] = response.headers[k];
    res.writeHead(status, out);
    await pipeline(response, res).catch(() => res.destroy());
  }
  return { api, list, add, detach, invoke };
}
