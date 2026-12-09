import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { gzipSync } from 'node:zlib';
import { FileError } from './projects.js';
import { FileAccessError } from './hostfiles.js';
import { PreviewError } from './preview.js';
import { RemoteError } from './remote.js';
import { MachineError } from './machines.js';

export const COOKIE = 'aw_session';
export const MAX_BODY = 64 * 1024;
export const NOVNC_DIR = '/usr/share/novnc/';

export const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  // pdf.js data files (public/vendor/pdfjs)
  '.bcmap': 'application/octet-stream',
  '.pfb': 'application/octet-stream',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.icc': 'application/vnd.iccprofile',
};

export const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.webmanifest', '.pfb', '.ttf']);

export const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

export class HttpError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

/** Errors from the file, preview and remote modules carry their own HTTP status. */
export const statusOf = (err) => (err instanceof HttpError || err instanceof FileError || err instanceof FileAccessError
  || err instanceof PreviewError || err instanceof RemoteError || err instanceof MachineError ? err.status : 500);

export function sendJson(res, status, body, headers = {}) {
  let data = JSON.stringify(body);
  // Full conversations run to ~1 MB; gzip cuts that to about a third over slow links.
  if (data.length > 8192 && /\bgzip\b/.test(res.req?.headers['accept-encoding'] || '')) {
    data = gzipSync(data, { level: 6 });
    headers = { ...headers, 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' };
  }
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}

export function sendPart(res, { data, type }) {
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': data.length, 'Cache-Control': 'private, max-age=3600' });
  return res.end(data);
}

export function readCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

export async function readBody(req) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, '请求格式必须是 JSON');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw new HttpError(413, '请求内容过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'JSON 格式错误');
  }
}

/** Host memory from /proc/meminfo (MemAvailable counts reclaimable cache). */
export async function hostMemory() {
  try {
    const text = await readFile('/proc/meminfo', 'utf8');
    const kb = (k) => Number((text.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0);
    return { memTotalMb: Math.round(kb('MemTotal') / 1024), memAvailableMb: Math.round(kb('MemAvailable') / 1024) };
  } catch {
    return { memTotalMb: null, memAvailableMb: null };
  }
}

/** Cron runs in this process's local time; report it as an IANA name the browser can use. */
export function serverTimeZone() {
  for (const tz of [Intl.DateTimeFormat().resolvedOptions().timeZone, process.env.TZ]) {
    try { if (tz) { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } } catch { /* not IANA */ }
  }
  return null;
}

export function clientKey(req, trustProxy = false) {
  const remote = req.socket.remoteAddress || '';
  if (trustProxy && /^(127\.|::1$|::ffff:127\.)/.test(remote)) {
    const fwd = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop();
    if (fwd && fwd.trim()) return fwd.trim();
  }
  return remote;
}

/** The app's own MCP servers for runs (tasks, media): loopback only, per-run bearer token. */
export async function internalRpc(req, res, mcp) {
  const remote = req.socket.remoteAddress || '';
  if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote) || req.headers['x-real-ip'] || req.headers['x-forwarded-for']) {
    throw new HttpError(404, '未找到');
  }
  if (!mcp.authorized(req)) throw new HttpError(401, 'unauthorized');
  if (req.method === 'GET') {
    res.writeHead(405, { Allow: 'POST' });
    return res.end();
  }
  if (req.method === 'DELETE') {
    res.writeHead(200);
    return res.end();
  }
  if (req.method !== 'POST') throw new HttpError(405, 'method not allowed');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new HttpError(413, 'too large');
    chunks.push(chunk);
  }
  let parsed;
  try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'invalid json'); }
  const runId = mcp.runFor?.(req) ?? null;
  const out = [];
  for (const msg of Array.isArray(parsed) ? parsed : [parsed]) {
    const [, body] = await mcp.handle(msg || {}, runId);
    if (body) out.push(body);
  }
  if (!out.length) {
    res.writeHead(202);
    return res.end();
  }
  return sendJson(res, 200, Array.isArray(parsed) ? out : out[0]);
}

/** Runs reach BrowserOS through here; only from this host, never through nginx. */
export async function internalMcp(req, res, browser, log) {
  const remote = req.socket.remoteAddress || '';
  if (!browser || !/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remote) || req.headers['x-real-ip'] || req.headers['x-forwarded-for']) {
    throw new HttpError(404, '未找到');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2 * 1024 * 1024) throw new HttpError(413, 'too large');
    chunks.push(chunk);
  }
  try {
    return await browser.handleMcp(req, res, Buffer.concat(chunks));
  } catch (err) {
    log.warn('浏览器 MCP 请求失败', err.message);
    if (res.headersSent) return res.end();
    return sendJson(res, 502, { error: err.message });
  }
}

/**
 * Versioned static asset handlers (ETag + gzip cache + inline importmap with CSP hash).
 */
export function createStaticHandlers(publicDir) {
  const gzipCache = new Map();
  const versionOf = (st) => `${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}`;

  async function serveIndex(req, res) {
    const names = (await readdir(publicDir)).filter((n) => /^[\w.-]+\.(js|css)$/.test(n));
    const versions = new Map(await Promise.all(names.map(async (n) => [n, versionOf(await stat(join(publicDir, n)))])));
    const url = (n) => `/${n}?v=${versions.get(n)}`;
    const map = JSON.stringify({ imports: Object.fromEntries(names.filter((n) => n.endsWith('.js')).map((n) => [`/${n}`, url(n)])) });
    let html = await readFile(join(publicDir, 'index.html'), 'utf8');
    html = html.replace(/(href|src)="\/([\w.-]+\.(?:js|css))"/g, (m, attr, n) => (versions.has(n) ? `${attr}="${url(n)}"` : m));
    html = html.replace(/(\s*)(<link rel="modulepreload"|<script type="module")/, `$1<script type="importmap">${map}</script>$1$2`);
    const hash = createHash('sha256').update(map).digest('base64');
    const csp = String(res.getHeader('Content-Security-Policy') || SECURITY_HEADERS['Content-Security-Policy']);
    const etag = `"${createHash('sha1').update(html).digest('base64url').slice(0, 20)}"`;
    const headers = {
      'Content-Type': MIME['.html'], ETag: etag, Vary: 'Accept-Encoding', 'Cache-Control': 'no-cache',
      'Content-Security-Policy': csp.replace("script-src 'self'", `script-src 'self' 'sha256-${hash}'`),
    };
    const tags = String(req.headers['if-none-match'] || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (tags.includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    let data = Buffer.from(html);
    if (/\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      data = gzipSync(data, { level: 6 });
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function serveStatic(req, res, path) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: '不支持的请求方法' });
    let rel;
    try {
      rel = path === '/' ? 'index.html' : normalize(decodeURIComponent(path)).replace(/^[/\\]+/, '');
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
    const file = join(publicDir, rel);
    const ext = extname(file);
    const type = MIME[ext];
    if (!file.startsWith(publicDir) || !type || rel.includes('..')) return sendJson(res, 404, { error: '未找到' });
    let st;
    try {
      st = await stat(file);
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
    if (rel === 'index.html') return serveIndex(req, res);
    const etag = `"${versionOf(st)}"`;
    const versioned = new URL(req.url, 'http://local').searchParams.get('v') === versionOf(st);
    const headers = {
      'Content-Type': type, ETag: etag, Vary: 'Accept-Encoding',
      'Cache-Control': rel.startsWith('vendor/') || versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
    };
    if (rel.startsWith('vendor/pdfjs/') && (ext === '.mjs' || ext === '.js')) {
      headers['Content-Security-Policy'] = SECURITY_HEADERS['Content-Security-Policy'].replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'");
    }
    const tags = String(req.headers['if-none-match'] || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (tags.includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    let data;
    try { data = await readFile(file); } catch { return sendJson(res, 404, { error: '未找到' }); }
    if (COMPRESSIBLE.has(ext) && data.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
      const key = `${file}|${etag}`;
      let gz = gzipCache.get(key);
      if (!gz) {
        gz = gzipSync(data, { level: 6 });
        gzipCache.set(key, gz);
        if (gzipCache.size > 200) gzipCache.delete(gzipCache.keys().next().value);
      }
      data = gz;
      headers['Content-Encoding'] = 'gzip';
    }
    headers['Content-Length'] = data.length;
    res.writeHead(200, headers);
    return res.end(req.method === 'HEAD' ? undefined : data);
  }

  async function serveNovnc(req, res, path) {
    const rel = normalize(decodeURIComponent(path.slice('/vendor/novnc/'.length))).replace(/^[/\\]+/, '');
    if (rel.includes('..') || !/^(core|vendor)\/[\w/.-]+\.js$/.test(rel)) return sendJson(res, 404, { error: '未找到' });
    try {
      const data = await readFile(join(NOVNC_DIR, rel));
      res.writeHead(200, { 'Content-Type': MIME['.js'], 'Cache-Control': 'public, max-age=86400', 'Content-Length': data.length });
      return res.end(data);
    } catch {
      return sendJson(res, 404, { error: '未找到' });
    }
  }

  return { serveIndex, serveStatic, serveNovnc };
}
