// The files of a shared project that lies on one of the owner's computers, for its members: the
// same surface as team-files.js, which hands over to this. A small program on that computer
// (team-remote-worker.js, kept running by team-remote-link.js) does the work over the owner's own
// SSH connection; the paths are judged there, where the files are, and the member's rights are
// asked for again here right before a change is let through. Members learn neither the computer's
// name nor where the project lies on it.
import { randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { Readable } from 'node:stream';
import { MAX_EDIT_BYTES } from './file-ops.js';
import { SKIP_DIRS } from './file-search.js';
import { FileError } from './projects.js';
import { buildPreview, kindOf, previewPart, typeOf } from './preview.js';
import { displayPath, isDiskRoot, joinRemote, remoteNameRules } from './remote-paths.js';
import { Lanes, LinkError, RemotePrograms } from './team-remote-link.js';
import { TextFormatError, applyEdit, encodeText } from './text-format.js';

const AT_ONCE = 3; // programs members may have running on one computer
const STREAMS = 3; // and files on their way from it
const KNOWN_MS = 60 * 1000;
const PASSED_MS = 30 * 1000;

// 424, not 5xx: a member's own MambaBot passes on what a 4xx says (routes-mounts.js) and takes
// anything above for this server being out of reach.
const OFFLINE = 424;
const offline = () => Object.assign(new FileError(OFFLINE, '项目所在的电脑现在连不上（可能关机、休眠或断网），稍后再试'), { offline: true });
const unreachable = ({ committed, missing }) => (committed ? new FileError(OFFLINE, '和项目所在的电脑断开了，不确定有没有写进去。请重新打开核对')
  : missing ? new FileError(OFFLINE, '项目所在的电脑上没有找到 Node.js 22 或更新版本，请项目主人安装') : offline());
const SAID = {
  400: '这个路径用不了，换个名字或位置', 403: '这里不能打开或修改', 404: '文件不存在', 413: '文件太大，不能在这里打开或修改',
  423: '文件正被那台电脑上的其他程序占用，或者没有权限', 507: '项目所在的电脑磁盘满了',
};
const REASONS = {
  readonly: '项目所在的电脑没有开放写入，只能查看。请项目主人在「设置 › 远程机器」里打开「允许写入」',
  root: '这个项目的文件夹不能共享：它不在了、是一个链接，或者是整个磁盘或用户目录',
  git: '这里是 Git 仓库的内部文件，只有主人能改', huge: '这个项目的文件夹太多，暂时只有主人能改文件',
  steering: '这个文件会指挥项目主人的 AI，只有主人能改', trash: '项目回收站满了，请项目主人清理后再替换或删除文件',
  exists: '同名文件已存在，先打开它再改', folder: '已有同名文件夹', gone: '文件已经不在原来的位置（被移动、改名或删除），没有保存',
  changed: '文件刚被 AI 或其他人修改，没有保存。请复制你的改动，重新打开文件后再改', full: '文件夹里还有内容，先处理里面的文件',
};
const refusal = ({ status, reason }) => (REASONS[reason] ? new FileError(status, REASONS[reason])
  : SAID[status] ? new FileError(status, SAID[status]) : new FileError(OFFLINE, '项目所在的电脑没能完成这个操作，稍后再试'));

export class RemoteTeamFiles {
  constructor({ projects, machines, hosts, pinnedOf, dir, now = Date.now }) {
    Object.assign(this, { projects, machines, hosts, pinnedOf, dir, now });
    this.lanes = new Lanes();
    this.programs = new RemotePrograms(hosts);
    this.known = new Map(); // project -> what steers the owner's AI there, as last seen
    this.passed = new Map(); // project and path -> a file that was checked just now
  }

  /** Where the project lies and how to get there; an error with words for the owner when it cannot be shared. */
  binding(key) {
    const project = this.projects.get(key);
    const remote = project?.remote;
    const m = remote && this.machines.get(remote.machineId);
    if (!m) throw new FileError(409, '项目所在的电脑已经从「远程机器」里移除');
    if (isDiskRoot(remote.path)) throw new FileError(403, '不能共享整个磁盘');
    this.machines.scope(m, remote.path); // the same limits as in the owner's own file panel
    if (!this.hosts?.get(m.host)) throw new FileError(409, '项目所在的电脑还没有接入「设备中心」。接入后（需要 Node.js 22 或更新）才能共享它上面的项目');
    return { project, remote, m };
  }

  /** Whether the owner lets this computer be written to at all. */
  writable(key) { return Boolean(this.machines.get(this.projects.get(key)?.remote?.machineId)?.writable); }

  close() { this.programs.close(); }

  async place(name, most) {
    return this.lanes.place(name, most).catch(() => { throw new FileError(429, '同时打开的文件太多，请稍后再试'); });
  }

  /**
   * One action on that computer. For a change, `commit(facts)` gives the bytes to write; it is
   * asked when everything is ready there, and `authorize` right after it.
   */
  async run(key, action, path, options = {}, { authorize = null, commit = null } = {}) {
    const bound = this.binding(key);
    const { remote, m } = bound;
    const changing = Boolean(authorize || commit);
    const check = () => {
      const now = this.binding(key);
      if (now.project !== bound.project || now.m !== m) throw new FileError(409, '项目或电脑的设置刚刚变了，请重新打开');
      if (changing && !m.writable) throw refusal({ status: 403, reason: 'readonly' });
      authorize?.();
    };
    const known = this.known.get(key);
    const host = (p) => this.machines.get(p.remote.machineId)?.host;
    const input = {
      action, path: String(path || ''), max: this.machines.maxFile, ...options,
      root: displayPath(remote.path), writable: Boolean(m.writable), pinned: await this.pinnedOf(key),
      rules: { ...remoteNameRules(), skip: [...SKIP_DIRS].map((s) => s.toLowerCase()) },
      others: this.projects.list().filter((p) => p.id !== key && p.remote && host(p) === m.host).map((p) => displayPath(p.remote.path)),
      known: known && this.now() - known.at < KNOWN_MS ? known.policy : null,
    };
    const free = await this.place(m.host, AT_ONCE);
    try {
      check();
      const { result, ...refused } = await this.programs.ask(m.host, input, async (facts) => {
        const data = await commit?.(facts);
        check();
        return data;
      }).catch((err) => { throw err instanceof LinkError ? unreachable(err) : err; });
      if (!result) throw refusal(refused);
      if (!changing) check(); // the settings may have changed while the file was on its way
      if (result.policy) this.known.set(key, { at: this.now(), policy: result.policy });
      delete result.policy;
      return result;
    } finally {
      free();
    }
  }

  /** A change, one at a time per computer, the owner's own saves from the page included. */
  change(key, action, path, options, hooks) {
    const { m, remote } = this.binding(key);
    if (!m.writable) throw refusal({ status: 403, reason: 'readonly' });
    return this.machines.withWrite(m, async () => {
      const result = await this.run(key, action, path, options, hooks);
      for (const p of [result.path, result.from, result.to]) if (p) this.machines.files.invalidate(m, joinRemote(remote.path, p));
      return result;
    });
  }

  /* ---------- the surface of team-files.js ---------- */

  list(key, path) { return this.run(key, 'list', path); }

  async find(key, query) { return (await this.run(key, 'find', '', { query: String(query || '').slice(0, 200) })).files; }

  /** The path of a file that is there and may be seen, as members write it. */
  async exists(key, path) {
    const { type, path: rel } = await this.run(key, 'stat', path);
    if (type !== 'file') throw refusal({ status: 404 });
    return rel;
  }

  async read(key, path) {
    const { data, ...info } = await this.run(key, 'read', path);
    return { info, bytes: data === undefined ? null : Buffer.from(data, 'base64') };
  }

  /**
   * The bytes for the reader and for downloads. Small files come with the check itself; a large one,
   * or something to play, is streamed by range over SFTP (remote-files.js, which checks the path in
   * its own way) once the program there has let it through.
   */
  async raw(key, path, { download = false } = {}) {
    const playable = ['video', 'audio'].includes(kindOf(String(path)));
    if (!playable) {
      const { bytes, info } = await this.read(key, path);
      if (bytes) return { name: info.name, size: bytes.length, type: typeOf(info.name), etag: `"${info.revision}"`, open: (s, e) => Readable.from([bytes.subarray(s, e + 1)]) };
    }
    const info = await this.passedNow(key, path);
    const { m, remote } = this.binding(key);
    const free = await this.place(`${m.host} files`, STREAMS);
    try {
      const file = await this.machines.raw(m.id, remote.path, info.path, { download });
      if (!file.open) { free(); return { ...file, name: info.name }; }
      let stream = null;
      return {
        ...file, name: info.name,
        open: (s, e) => { stream = file.open(s, e); stream.once('close', free); return stream; },
        release: () => { file.release?.(); if (!stream) free(); },
      };
    } catch (err) {
      free();
      throw err.extra?.offline ? offline() : refusal({ status: SAID[err.status] ? err.status : 500 });
    }
  }

  /** A file the check there has let through, in the last moments: a player asks for many pieces of one. */
  async passedNow(key, path) {
    const seen = `${key}\0${path}`;
    const known = this.passed.get(seen);
    if (known && this.now() - known.at < PASSED_MS) return known;
    const info = { ...await this.run(key, 'stat', path), at: this.now() };
    if (info.type !== 'file') throw refusal({ status: 404 });
    this.passed.delete(seen);
    this.passed.set(seen, info);
    if (this.passed.size > 200) this.passed.delete(this.passed.keys().next().value);
    return info;
  }

  /** Works on a private copy that is gone again when `fn` is done. */
  async withCopy({ info, bytes }, fn) {
    const copy = join(this.dir, randomUUID() + extname(info.name).toLowerCase().replace(/[^.\w]/g, ''));
    await writeFile(copy, bytes, { flag: 'wx', mode: 0o600 });
    try { return await fn(copy); } finally { await unlink(copy).catch(() => {}); }
  }

  async preview(key, path, options) {
    const { info, bytes } = await this.read(key, path);
    delete info.big;
    if (!bytes) {
      const kind = ['video', 'audio'].includes(kindOf(info.name)) ? kindOf(info.name) : 'binary';
      return { ...info, type: typeOf(info.name), kind, ...(kind === 'binary' ? { note: `文件有 ${(info.size / 1048576).toFixed(1)} MB，不在网页里预览，可以直接下载。` } : {}) };
    }
    return this.withCopy({ info, bytes }, async (copy) => ({ ...await buildPreview(copy, { name: info.name, display: info.path, ...options }), ...info }));
  }

  async part(key, path, entry) {
    const { info, bytes } = await this.read(key, path);
    if (!bytes) throw refusal({ status: 413 });
    return this.withCopy({ info, bytes }, (copy) => previewPart(copy, entry));
  }

  /** `revision` (or `expectedMtimeMs`) names the version the text was made from; without one the file must be new. */
  write(key, path, content, { revision = null, expectedMtimeMs = null, authorize = () => {} } = {}) {
    if (typeof content !== 'string') throw new FileError(400, '文件内容必须是文本');
    if (content.includes('\0')) throw new FileError(400, '不支持编辑二进制内容');
    return this.change(key, 'save', path, { revision, mtimeMs: Number.isFinite(expectedMtimeMs) ? expectedMtimeMs : null, max: MAX_EDIT_BYTES }, {
      authorize,
      commit: ({ data }) => {
        let next;
        try {
          next = data === undefined ? encodeText(content) : applyEdit(Buffer.from(data, 'base64'), content);
        } catch (err) {
          if (err instanceof TextFormatError) throw new FileError(422, err.message);
          throw err;
        }
        if (next.length > MAX_EDIT_BYTES) throw new FileError(413, `在线编辑限制 ${MAX_EDIT_BYTES / 1048576} MB 以内`);
        return next;
      },
    });
  }

  /** Before a file is sent here in pieces: whether it could go there at all. */
  async mayPut(key, path, { size, replace }) {
    const { m } = this.binding(key);
    if (!m.writable) throw refusal({ status: 403, reason: 'readonly' });
    if (size > this.machines.maxFile) throw new FileError(413, `项目在远程电脑上，单个文件最多 ${Math.round(this.machines.maxFile / 1048576)} MB`);
    const there = await this.run(key, 'stat', path).catch((err) => { if (err.status === 404) return null; throw err; });
    if (there?.type === 'dir') throw new FileError(409, '已有同名文件夹');
    if (there && !replace) throw new FileError(409, '已有同名文件');
  }

  put(key, path, bytes, { replace, authorize }) {
    return this.change(key, 'save', path, { replace: Boolean(replace) }, { authorize, commit: () => bytes });
  }

  mkdir(key, path, authorize) { return this.change(key, 'mkdir', path, {}, { authorize }); }

  rename(key, from, to, authorize) { return this.change(key, 'rename', from, { to: String(to || '') }, { authorize }); }

  remove(key, path, authorize) { return this.change(key, 'remove', path, {}, { authorize }); }
}
