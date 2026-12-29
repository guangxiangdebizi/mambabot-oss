import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdtemp, open } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { HostFiles } from './hostfiles.js';
import { IMAGE_TYPES } from './preview.js';
import { MAX_UPLOAD, safeName } from './uploads.js';
import { APP_VERSION } from './version.js';
import { imageRefs } from '../public/markdown.js';

// Lets a Claude run show the owner a file from this host inside its reply: images inline,
// anything else as a download card. The file is copied into the upload store, so the page
// only ever serves opaque upload ids, never arbitrary paths.

export const MEDIA_SERVER = 'assistant-media';
const MAX_PER_RUN = 20;

const TOOLS = [
  {
    name: 'show_file',
    description: '把服务器上的一个文件作为“附件卡片”交给所有者，显示在你这条回复里：图片直接显示，PDF、Word、Excel、PPT、CSV、音视频等可以在网页里直接打开阅读，也能下载。文件会复制一份保存，原文件之后删掉也还在。适合交付成品文件。正文里穿插讲解用的图片不需要这个工具，直接写 Markdown 图片 ![说明](路径或链接) 即可。单个文件最大 50 MB，每条回复最多 20 个。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件的绝对路径（相对路径按你的工作目录解析）' },
        caption: { type: 'string', description: '可选：显示在文件下方的一句说明' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
];

export class MediaMcp {
  /**
   * @param show (runId, file) => Promise<boolean>  adds the copied upload to that run's reply;
   *   false when the run is gone
   * @param conversationOf  (runId) => the owning chat, for reuse of identical snapshots
   * @param fetchRemote (runId, path) => Promise<{ path, size, cleanup, host, staged, from } | null>  for a run on
   *   another computer, its file copied here (remote-show-file.js); null for a run on this server
   */
  constructor({ cfg, uploads, show, cwdOf = null, conversationOf = null, hostFiles = new HostFiles(cfg), fetchRemote = null }) {
    // Credentials never leave the host through this tool, even if a page or file asks for it.
    Object.assign(this, { cfg, uploads, show, cwdOf, conversationOf, hostFiles, fetchRemote });
    this.tokens = new Map();
    this.counts = new Map();
  }

  serverFor(runId) {
    const token = randomBytes(32).toString('base64url');
    this.adopt(runId, token);
    return { type: 'http', url: `http://127.0.0.1:${this.cfg.port}/internal/mcp/media`, headers: { Authorization: `Bearer ${token}` } };
  }

  adopt(runId, token) {
    this.tokens.set(createHash('sha256').update(token).digest('hex'), runId);
  }

  runEnded(runId) {
    for (const [hash, id] of this.tokens) if (id === runId) this.tokens.delete(hash);
    this.counts.delete(runId);
  }

  runFor(req) {
    const m = String(req.headers.authorization || '').match(/^Bearer (\S+)$/);
    return (m && this.tokens.get(createHash('sha256').update(m[1]).digest('hex'))) || null;
  }

  authorized(req) {
    return Boolean(this.runFor(req));
  }

  async showFile(runId, args) {
    const raw = String(args.path || '').trim();
    if (!raw) throw new Error('缺少 path');
    let path;
    let size;
    let fetched;
    let cleanup = null;
    const n = (this.counts.get(runId) || 0) + 1;
    if (n > MAX_PER_RUN) throw new Error(`每条回复最多展示 ${MAX_PER_RUN} 个文件`);
    try {
      fetched = await this.fetchRemote?.(runId, raw);
      if (fetched) ({ path, size, cleanup } = fetched);
      else ({ real: path, size } = await this.hostFiles.file(raw, this.cwdOf?.(runId) || this.cfg.claudeCwd));
    } catch (err) {
      if (err.status === 400) throw new Error(err.message === '这不是文件' ? '只能展示文件，不能展示目录' : err.message);
      throw new Error(err.status === 403 ? '这个位置的文件含有凭据，不能展示' : err.message);
    }
    let item;
    try {
      if (!size) throw new Error('文件是空的');
      if (size > MAX_UPLOAD) throw new Error(`文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限`);
      const conv = this.conversationOf?.(runId);
      const previous = conv && previousFiles(conv, this.uploads, fetched);
      item = await saveSnapshot(path, size, previous, this.uploads, fetched);
    } finally {
      await cleanup?.();
    }
    const caption = String(args.caption || '').replace(/\s+/g, ' ').trim().slice(0, 200);
    if (!(await this.show(runId, { attachment: this.uploads.publicView(item), caption }))) throw new Error('这条回复已经结束');
    this.counts.set(runId, n);
    return `已展示给所有者：${item.name}（${item.type}，${item.size} 字节）`;
  }

  /** Returns [status, body|null] for one JSON-RPC message from the run that owns `runId`. */
  async handle(msg, runId) {
    const reply = (result) => ({ jsonrpc: '2.0', id: msg.id, result });
    if (msg.id === undefined || msg.id === null) return [202, null];
    switch (msg.method) {
      case 'initialize':
        return [200, reply({
          protocolVersion: msg.params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: MEDIA_SERVER, version: APP_VERSION },
          instructions: '把服务器上的文件作为附件卡片交给所有者（可在网页里直接阅读或下载）。',
        })];
      case 'ping': return [200, reply({})];
      case 'tools/list': return [200, reply({ tools: TOOLS })];
      case 'tools/call':
        try {
          if (msg.params?.name !== 'show_file') throw new Error(`未知工具 ${msg.params?.name}`);
          const text = await this.showFile(runId, msg.params?.arguments || {});
          return [200, reply({ content: [{ type: 'text', text }] })];
        } catch (err) {
          return [200, reply({ content: [{ type: 'text', text: err.message }], isError: true })];
        }
      default: return [200, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `不支持的方法 ${msg.method}` } }];
    }
  }
}

const MAX_SNAPSHOTS = 30;

// Reuse a saved file only within this chat and only for the same source.
// The live source can change in place. Never link to it or trust size/mtime alone.
function previousFiles(conv, uploads, remote = null) {
  // The display name alone does not identify a remote computer.
  if (remote && (!remote.host || !remote.from?.machine)) return null;
  const previous = new Map();
  const remember = (a) => {
    const u = a?.id && uploads.get(a.id);
    if (u?.source === 'claude' && u.from?.path && (u.from.machine || null) === (remote?.from?.machine || null)) previous.set(u.from.path, u);
  };
  for (const msg of conv.messages) {
    if (msg.role !== 'assistant' || (remote && msg.machine !== remote.host)) continue;
    if (msg.media) for (const a of Object.values(msg.media)) remember(a);
    for (const p of msg.parts || []) if (p.type === 'file') remember(p.attachment);
  }
  return previous;
}

// Compare in bounded chunks and stop at the first difference. Any short read,
// concurrent change or missing copy means we need a fresh snapshot.
async function sameBytes(path, copy, size) {
  let a, b;
  try {
    a = await open(path, 'r');
    b = await open(copy, 'r');
    const [start, saved] = await Promise.all([a.stat(), b.stat()]);
    if (!start.isFile() || !saved.isFile() || start.size !== size || saved.size !== size) return false;
    const left = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    const right = Buffer.allocUnsafe(left.length);
    for (let pos = 0; pos < size; pos += left.length) {
      const n = Math.min(size - pos, left.length);
      const [x, y] = await Promise.all([a.read(left, 0, n, pos), b.read(right, 0, n, pos)]);
      if (x.bytesRead !== n || y.bytesRead !== n || !left.subarray(0, n).equals(right.subarray(0, n))) return false;
    }
    const [end, current] = await Promise.all([a.stat(), b.stat()]);
    return start.ctimeMs === end.ctimeMs && saved.ctimeMs === current.ctimeMs;
  } catch { return false; }
  finally { await Promise.all([a?.close(), b?.close()]); }
}

// A remote delivery keeps its own id, dates and independent file, even if a
// script writes into an earlier attachment. Where supported, clone the last
// copy on write, then compare that exact clone with the fresh download. The
// private download directory owns both candidates until one is moved out.
async function remoteCopy(remote, prior) {
  if (!remote.staged || !prior || prior.size !== remote.size || prior.name !== safeName(basename(remote.path))) return remote.path;
  try {
    const dir = await mkdtemp(join(dirname(remote.path), 'copy-'));
    const copy = join(dir, basename(remote.path));
    if (!(await lstat(prior.path)).isFile()) return remote.path;
    await copyFile(prior.path, copy, constants.COPYFILE_FICLONE_FORCE | constants.COPYFILE_EXCL);
    if ((await lstat(copy)).isFile() && await sameBytes(remote.path, copy, remote.size)) return copy;
  } catch { /* missing or no copy-on-write support: keep the fresh download */ }
  return remote.path;
}

async function saveSnapshot(real, size, previous, uploads, remote = null) {
  if (remote) {
    const copy = await remoteCopy(remote, previous?.get(remote.from?.path));
    return uploads.importFile(copy, { from: remote.from, staged: remote.staged });
  }
  const prior = previous?.get(real);
  if (prior?.size === size && await sameBytes(real, prior.path, size) && await uploads.reuse(prior)) return prior;
  const item = await uploads.importFile(real);
  previous?.set(real, item);
  return item;
}

export async function snapshotReplyImages(run, { hostFiles, uploads, runs }) {
  const refs = new Set();
  for (const p of run.msg.parts) if (p.type === 'text' && p.text) for (const src of imageRefs(p.text)) refs.add(src);
  const media = { ...(run.msg.media || {}) };
  let previous;
  let added = 0;
  for (const ref of refs) {
    if (Object.keys(media).length >= MAX_SNAPSHOTS) break;
    if (media[ref] || /^(https?:|data:)/i.test(ref)) continue;
    try {
      const { real, size } = await hostFiles.file(ref, run.cwd);
      if (!IMAGE_TYPES[extname(real).toLowerCase()] || !size || size > MAX_UPLOAD) continue;
      previous ||= previousFiles(run.conv, uploads);
      media[ref] = uploads.publicView(await saveSnapshot(real, size, previous, uploads));
      added += 1;
    } catch { /* missing or refused */ }
  }
  if (!added) return;
  run.msg.media = media;
  runs.emit(run, { type: 'meta', media });
}
