import { sshFailure, connectionMessage, operationError } from './ssh-diagnostics.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { open, readFile, readdir, rename, rm, stat, utimes } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { copyTimeout, lanes } from './lanes.js';
import { managedSpawnOptions, reapTree } from './proc.js';
import { browseDir, resolveProjectDir } from './machine-browse.js';
import { buildPreview, kindOf, previewPart, typeOf } from './preview.js';
import { RemoteFiles } from './remote-files.js';
import { parseSshHostsText, readSshHosts } from './ssh-config.js';
import {
  LIST_TTL_MS, MAX_ENTRIES, MachineError, displayPath, hasHiddenSegment, hiddenName, isDiskRoot, isHiddenDir,
  fold, joinRemote, parseLsLine, quote, relParts, remotePath, remoteWithin, unescapeSftp,
} from './remote-paths.js';

export { MachineError, displayPath, parseLsLine, remotePath, remoteWithin, unescapeSftp };

// The owner's own computers (远程机器), reached with an SSH alias that already exists in this
// server's ~/.ssh/config, e.g. a home PC over Tailscale or a reverse tunnel. Browsing is
// read-only and goes through the system `sftp` in batch mode: SFTP works the same against
// Windows OpenSSH and Linux, whatever the remote shell is (cmd, PowerShell, bash). MambaBot
// keeps no passwords and makes no keys; it only uses the server's existing SSH setup.
//
// Every request first canonicalises the allowed root and the target directory on the remote
// side (`cd` + `pwd`, which resolves `..` and symlinks), and refuses anything outside the root.
// Symbolic links are not listed, secret files and folders are hidden as on this host (plus the
// usual Windows credential locations). Files themselves go through remote-files.js: small documents
// are cached for the reader, uncached media and downloads stream, and a machine
// the owner marked 「允许写入」 can be edited.

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const STATUS_TTL_MS = 30 * 1000;
const LIST_TIMEOUT_MS = 25 * 1000;
// A shared SSH connection outlives the last request by this long (ControlPersist), so folders
// opened one after another skip the handshake; we treat it as alive a little less long.
const PERSIST_S = 120;
const MASTER_FRESH_MS = 100 * 1000;
// Real paths of the allowed roots, so a listing resolves only its target (each `cd` is two
// round trips, about 0.7 s through a reverse tunnel to a PC far away).
const REAL_ROOT_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_BYTES = 300 * 1024 * 1024;
const MAX_MACHINES = 20;
const MAX_ROOTS = 10;

/** Host aliases (no wildcards) from an ssh_config buffer. */
export const sshHosts = parseSshHostsText;

/** The connection itself failed (machine off, tunnel down, key refused), not a file operation. */
const offline = (res) => Boolean(sshFailure(res));

/**
 * Runs a program; resolves { code, stdout, stderr, timedOut }. With `stderrFile` the program
 * gets no pipes at all (stderr goes to that file) and the answer comes when it exits: `ssh -f`
 * leaves a background child that would otherwise hold the pipes open for minutes.
 */
async function run(bin, args, { input = '', timeoutMs, stderrFile = null, onChild = () => {} }) {
  const errFd = stderrFile ? await open(stderrFile, 'w', 0o600) : null;
  const res = await new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, args, managedSpawnOptions({
        env: { ...process.env, LC_ALL: 'C.UTF-8' }, stdio: errFd ? ['ignore', 'ignore', errFd.fd] : ['pipe', 'pipe', 'pipe'],
      }));
    } catch (err) {
      resolve({ code: -1, stdout: '', stderr: err.message });
      return;
    }
    onChild(child);
    let stdout = '';
    let stderr = '';
    let done = false;
    let expired = false;
    const finish = (code) => {
      if (done || (expired && code !== 'timeout')) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut: code === 'timeout' });
    };
    const timer = setTimeout(() => { expired = true; reapTree(child).then(() => finish('timeout')); }, timeoutMs);
    child.on('error', (err) => { stderr += err.message; finish(-1); });
    if (errFd) {
      child.on('exit', (code) => finish(code));
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c) => { if (stdout.length < 4 * 1024 * 1024) stdout += c; });
    child.stderr.on('data', (c) => { if (stderr.length < 64 * 1024) stderr += c; });
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
  if (errFd) {
    await errFd.close();
    res.stderr += (await readFile(stderrFile, 'utf8').catch(() => '')).slice(0, 64 * 1024);
  }
  return res;
}

export class MachineStore {
  constructor(cfg, log = console) {
    this.cfg = cfg;
    this.log = log;
    this.file = join(cfg.dataDir, 'machines.json');
    this.cacheDir = join(cfg.dataDir, 'machine-cache');
    this.ctlDir = join(cfg.dataDir, 'ssh-ctl');
    this.sshConfigPath = cfg.sshConfigPath || join(homedir(), '.ssh', 'config');
    this.sftpBin = cfg.sftpBin || 'sftp';
    this.sftpPrefixArgs = cfg.sftpPrefixArgs || [];
    // null: never start a shared connection (sftp then connects on its own every time).
    this.sshBin = cfg.sshBin === undefined ? 'ssh' : cfg.sshBin;
    this.sshPrefixArgs = cfg.sshPrefixArgs || [];
    this.masters = new WeakMap();
    this.masterAt = new Map();
    this.realRoots = new Map();
    this.maxFile = cfg.remoteMaxBytes || 20 * 1024 * 1024;
    this.items = [];
    this.lists = new Map();
    this.browses = new Map();
    this.status = new Map();
    this.probes = new WeakMap();
    this.sequence = 0;
    this.copies = new Map();
    this.extraRootsOf = null;
    this.files = new RemoteFiles(this, offline);
    this.writes = new Map();
  }

  async load() {
    const data = await readJson(this.file, {});
    this.items = Array.isArray(data.machines) ? data.machines.filter((m) => m && m.id && m.host && Array.isArray(m.roots)) : [];
    await ensurePrivateDir(this.cacheDir);
    await ensurePrivateDir(this.ctlDir);
  }

  save() {
    return writeJsonAtomic(this.file, { machines: this.items });
  }

  list() {
    return this.items.map((m) => this.view(m));
  }

  get(id) {
    return this.items.find((m) => m.id === id) || null;
  }

  view(m) {
    const s = this.status.get(m.id);
    return {
      id: m.id, name: m.name, host: m.host, writable: Boolean(m.writable),
      roots: m.roots.map((p) => ({ path: p, display: displayPath(p) })),
      stage: s?.stage || null, online: s ? s.online : null, error: s?.error || null, checkedAt: s ? new Date(s.at).toISOString() : null,
    };
  }

  async hosts() {
    return readSshHosts(this.sshConfigPath);
  }

  async validate(body, current = null) {
    const name = String(body.name ?? current?.name ?? '').replace(/\s+/g, ' ').trim();
    if (!name || name.length > 40) throw new MachineError(400, '名称需要 1–40 个字');
    const host = String(body.host ?? current?.host ?? '').trim();
    if (!ALIAS_RE.test(host)) throw new MachineError(400, '请填写 ~/.ssh/config 里的 Host 别名');
    if (!(await this.hosts()).includes(host)) throw new MachineError(400, `~/.ssh/config 里没有 Host ${host}，请先在服务器上配置好 SSH`);
    const rawRoots = body.roots === undefined ? current?.roots : body.roots;
    const roots = [...new Set((Array.isArray(rawRoots) ? rawRoots : String(rawRoots || '').split('\n')).map((r) => String(r).trim()).filter(Boolean).map(remotePath))];
    if (!roots.length) throw new MachineError(400, '至少填写一个允许浏览的目录');
    if (roots.length > MAX_ROOTS) throw new MachineError(400, `最多 ${MAX_ROOTS} 个目录`);
    for (const r of roots) {
      if (isDiskRoot(r)) throw new MachineError(400, '不能把整个磁盘设为允许浏览的目录，请选一个具体的文件夹');
      if (hasHiddenSegment(r)) throw new MachineError(400, `${displayPath(r)} 位于含有凭据的位置，不能浏览`);
    }
    const writable = Boolean(body.writable ?? current?.writable);
    return { name, host, roots, writable };
  }

  async create(body) {
    if (this.items.length >= MAX_MACHINES) throw new MachineError(400, `最多 ${MAX_MACHINES} 台远程机器`);
    const v = await this.validate(body);
    const m = { id: randomUUID(), ...v, createdAt: new Date().toISOString() };
    this.items.push(m);
    await this.save();
    return m;
  }

  async update(id, body) {
    const m = this.get(id);
    if (!m) throw new MachineError(404, '远程机器不存在');
    // Object identity is the configuration generation for in-flight requests.
    const next = { ...m, ...await this.validate(body, m) };
    const index = this.items.indexOf(m);
    if (index < 0) throw new MachineError(409, '机器设置已更改，请重新加载');
    this.items[index] = next;
    this.masterAt.delete(m.id);
    this.lists.clear();
    this.browses.clear();
    this.realRoots.clear();
    this.status.delete(id);
    await this.save();
    return next;
  }

  async remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((m) => m.id !== id);
    if (this.items.length === before) return false;
    this.status.delete(id);
    this.masterAt.delete(id);
    await this.save();
    return true;
  }

  /**
   * Runs one sftp batch; resolves with its output split per command. sftp always passes
   * `-oControlMaster no` to ssh: it can use a shared connection but never opens one, so
   * `master()` opens it first. Through a reverse tunnel that saves about 2 s per folder.
   */
  async sftp(m, commands, timeoutMs = LIST_TIMEOUT_MS, copyBytes = 0, { fresh = false } = {}) {
    const master = !fresh && await this.master(m);
    if (master && master.code !== 0 && offline(master)) return master;
    return run(this.sftpBin, [
      ...this.sftpPrefixArgs, ...(copyBytes ? lanes.options(m.host, 'get') : []), '-b', '-', ...this.sshOptions(fresh), '--', m.host,
    ], { input: `${commands.join('\n')}\n`, timeoutMs, onChild: (child) => { if (copyBytes) lanes.copy(m.host, child, copyBytes, 'get'); } });
  }

  // Publish only observations of transport, in request order. A file error,
  // a local deadline or a cached directory is not a new connection failure.
  observe(m) {
    const seq = ++this.sequence;
    return (res, { probe = false, fresh = false } = {}) => {
      if (this.get(m.id) !== m || this.status.get(m.id)?.seq > seq) return;
      const failure = sshFailure(res);
      const ok = res.code === 0 || (!failure && /^sftp> /m.test(res.stdout || ''));
      if (!failure && !ok && !probe) return;
      const online = failure ? false : ok ? true : null;
      const error = ok ? null : failure?.detail || operationError(res) || '远程检查未通过';
      const at = Math.max(Date.now(), (this.status.get(m.id)?.at || 0) + 1);
      this.status.set(m.id, { seq, online, error, stage: failure?.stage, at });
      if (!ok) this.masterAt.delete(m.id);
      else if (!fresh && this.sshBin) this.masterAt.set(m.id, Date.now());
    };
  }

  async batch(m, ...args) {
    const publish = this.observe(m);
    const res = await this.sftp(m, ...args);
    publish(res);
    return res;
  }

  sshOptions(fresh = false) {
    return [
      '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      '-o', fresh ? 'ControlPath=none' : `ControlPath=${join(this.ctlDir, '%C')}`,
    ];
  }

  /**
   * Makes sure a shared SSH connection to the machine is up (`ssh -O check`, else a background
   * `ssh -MNf`), at most one attempt per machine at a time. Resolves null when nothing had to be
   * started, else the start's result; a failed start leaves sftp to connect on its own.
   */
  master(m) {
    if (!this.sshBin || Date.now() - (this.masterAt.get(m.id) || 0) < MASTER_FRESH_MS) return Promise.resolve(null);
    if (this.masters.has(m)) return this.masters.get(m);
    const ssh = (args, timeoutMs) => run(this.sshBin, [...this.sshPrefixArgs, ...this.sshOptions(), ...args, '--', m.host], {
      timeoutMs, stderrFile: join(this.ctlDir, `${m.id}.log`),
    });
    const p = (async () => {
      if ((await ssh(['-O', 'check'], 5000)).code === 0) return null;
      const res = await ssh(['-o', 'ControlMaster=yes', '-o', `ControlPersist=${PERSIST_S}`, '-N', '-f'], 20000);
      if (res.code !== 0) this.log.warn?.(`远程机器 ${m.name} 共享连接未建立：${sshFailure(res)?.detail || res.code}`);
      return res;
    })().finally(() => this.masters.delete(m));
    this.masters.set(m, p);
    return p;
  }

  /** Output lines of each command of a batch (sftp echoes every command as `sftp> …`). */
  static sections(stdout) {
    const out = [];
    for (const line of stdout.split('\n')) {
      if (line.startsWith('sftp> ')) out.push({ cmd: line.slice(6), lines: [] });
      else if (out.length && line) out[out.length - 1].lines.push(line.replace(/\r$/, ''));
    }
    return out;
  }

  fail(m, res) {
    const msg = (res.stderr || '').split('\n').map((s) => s.trim()).filter(Boolean);
    const first = msg[0] || '';
    const failure = sshFailure(res);
    if (failure) {
      return new MachineError(503, connectionMessage(m.name, failure), { offline: true, stage: failure.stage });
    }
    if (operationError(res)) return new MachineError(res.timedOut ? 504 : 502, operationError(res));
    if (/not found|no such file|couldn't canonicali[sz]e|can't change directory/i.test(res.stderr)) return new MachineError(404, '文件或目录不存在');
    if (/permission denied/i.test(res.stderr)) return new MachineError(403, '远程机器上没有权限读取这个位置');
    return new MachineError(502, `读取远程机器失败${first ? `：${first.slice(0, 160)}` : ''}`);
  }

  /**
   * Where a request browses: `rootPath` is an allowed root, or a folder inside one (a remote
   * project's directory). Returns the allowed root it falls under and the folder itself.
   */
  scope(m, rootPath) {
    const base = remotePath(rootPath);
    const allRoots = [...m.roots, ...(this.extraRootsOf?.(m.id) || [])];
    const allowed = allRoots.find((r) => remoteWithin(base, r));
    if (!allowed) throw new MachineError(403, '这个目录不在允许浏览的范围内');
    if (hasHiddenSegment(base.slice(allowed.length))) throw new MachineError(403, '这个位置可能含有凭据，不能在网页上查看');
    return { allowed, base };
  }

  /**
   * Canonical allowed root, browse root and directory (`cd` + `pwd` on the remote side resolve
   * `..` and symlinks), then the directory's entries. `dirParts` is relative to the browse root.
   * The two roots are resolved once per REAL_ROOT_TTL_MS; the directory every time.
   */
  async listCanonical(m, { allowed, base }, dirParts) {
    const target = joinRemote(base, dirParts.join('/'));
    const rootKey = `${m.id}|${allowed}|${base}`;
    const known = this.realRoots.get(rootKey);
    const roots = known && Date.now() - known.at < REAL_ROOT_TTL_MS ? known : null;
    const head = roots ? [] : [`cd ${quote(allowed)}`, 'pwd', `cd ${quote(base)}`, 'pwd'];
    const res = await this.batch(m, [...head, `cd ${quote(target)}`, 'pwd', 'ls -lna']);
    const secs = MachineStore.sections(res.stdout);
    if (res.code !== 0) throw this.fail(m, res);
    const pwd = (s) => unescapeSftp((s?.lines.find((l) => l.startsWith('Remote working directory: ')) || '').slice('Remote working directory: '.length));
    const allowedReal = roots ? roots.allowedReal : pwd(secs[1]);
    const rootReal = roots ? roots.rootReal : pwd(secs[3]);
    const dirReal = pwd(secs[head.length + 1]);
    if (!allowedReal || !rootReal || !dirReal) throw new MachineError(502, '远程机器的回应无法识别');
    if (!remoteWithin(rootReal, allowedReal) || !remoteWithin(dirReal, rootReal)) throw new MachineError(403, '只能查看允许的目录里的文件');
    if (!roots) {
      this.realRoots.set(rootKey, { allowedReal, rootReal, at: Date.now() });
      if (this.realRoots.size > 200) this.realRoots.delete(this.realRoots.keys().next().value);
    }
    const entries = [];
    for (const line of secs[head.length + 2]?.lines || []) {
      const e = parseLsLine(line);
      if (!e || e.name === '.' || e.name === '..' || e.name.includes('/')) continue;
      entries.push(e);
    }
    return { rootReal, dirReal, entries };
  }

  async listDir(id, rootPath, raw = '', { force = false } = {}) {
    const m = this.get(id);
    if (!m) throw new MachineError(404, '远程机器不存在');
    const scope = this.scope(m, rootPath);
    const parts = relParts(raw);
    if (parts.some((p) => isHiddenDir(p))) throw new MachineError(403, '这个位置可能含有凭据，不能在网页上查看');
    const key = `${id}|${scope.base}|${parts.join('/')}`;
    const hit = this.lists.get(key);
    if (!force && hit && Date.now() - hit.at < LIST_TTL_MS) return hit.value;
    const { dirReal, entries } = await this.listCanonical(m, scope, parts);
    const shown = entries
      .filter((e) => (e.type === 'dir' || e.type === 'file') && !hiddenName(e.name, e.type))
      .map((e) => ({ name: e.name, type: e.type, size: e.type === 'file' ? e.size : null, mtime: e.mtime }));
    shown.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : (a.type === 'dir' ? -1 : 1)));
    const value = {
      machine: { id: m.id, name: m.name, host: m.host }, root: scope.base, rootDisplay: displayPath(scope.base), dir: dirReal, dirDisplay: displayPath(dirReal),
      path: parts.join('/'), entries: shown.slice(0, MAX_ENTRIES), truncated: shown.length > MAX_ENTRIES,
    };
    this.lists.set(key, { at: Date.now(), value });
    if (this.lists.size > 200) this.lists.delete(this.lists.keys().next().value);
    return value;
  }

  browseDir(id, rawPath = '') { return browseDir(this, id, rawPath); }

  resolveProjectDir(id, rawPath) { return resolveProjectDir(this, id, rawPath); }

  /** A read-only SFTP round trip. Manual checks bypass the multiplexed socket. */
  async check(id, { force = false } = {}) {
    const m = this.get(id);
    if (!m) throw new MachineError(404, '远程机器不存在');
    const active = this.probes.get(m);
    if (active && (!force || active.force)) return active.promise;
    const s = this.status.get(id);
    if (!force && s && Date.now() - s.at < STATUS_TTL_MS) return this.view(m);
    const publish = this.observe(m);
    const probe = { force };
    probe.promise = this.sftp(m, ['pwd'], 15000, 0, { fresh: force }).then((res) => {
      if (this.get(id) !== m) throw new MachineError(409, '机器设置已更改，请重新检查');
      publish(res, { probe: true, fresh: force });
      const current = this.probes.get(m);
      return current && current !== probe ? current.promise : this.view(m);
    }).finally(() => {
      if (this.probes.get(m) === probe) this.probes.delete(m);
    });
    this.probes.set(m, probe);
    return probe.promise;
  }

  /**
   * A regular file inside a root, copied into the local cache (keyed by path, size and date, so
   * an unchanged file is fetched once). Returns { path (local), name, size, display, mtime(Ms) }.
   * For previews (`big`), large files and streamable media can return metadata without a copy.
   */
  async fetch(id, rootPath, raw, { big = false } = {}) {
    const m = this.get(id);
    if (!m) throw new MachineError(404, '远程机器不存在');
    const scope = this.scope(m, rootPath);
    const parts = relParts(raw);
    if (!parts.length) throw new MachineError(400, '缺少文件路径');
    const name = parts[parts.length - 1];
    if (parts.slice(0, -1).some((p) => isHiddenDir(p)) || hiddenName(name, 'file')) {
      throw new MachineError(403, '这个文件可能含有凭据，不能在网页上查看');
    }
    if (this.sshBin) return this.files.fetch(m, scope, parts, { big });
    // Without ssh (tests, sftp-only setups): list the folder and `get` the file with sftp.
    const { dirReal, entries } = await this.listCanonical(m, scope, parts.slice(0, -1));
    const entry = entries.find((e) => e.name === name);
    if (!entry) throw new MachineError(404, '文件不存在');
    if (entry.type === 'dir') return { dir: true, display: displayPath(joinRemote(dirReal, name)), path: parts.join('/') };
    if (entry.type !== 'file') throw new MachineError(403, '只能查看普通文件（不跟随符号链接）');
    const remote = joinRemote(dirReal, name);
    if (entry.size > this.maxFile) {
      if (big) return { big: true, name, size: entry.size, display: displayPath(remote), mtime: entry.mtime };
      throw new MachineError(413, `文件有 ${(entry.size / 1048576).toFixed(1)} MB，超过远程预览上限 ${Math.round(this.maxFile / 1048576)} MB。可以让 Claude 转换或压缩后再看。`);
    }
    const key = createHash('sha256').update(`${m.host}\0${fold(remote)}\0${entry.size}\0${entry.date}`).digest('hex').slice(0, 40);
    const local = join(this.cacheDir, `${key}${extname(name).toLowerCase().replace(/[^.\w]/g, '')}`);
    const have = await stat(local).catch(() => null);
    if (!have || have.size !== entry.size) {
      // Asking again for a file that is still on its way waits for it instead of starting over.
      if (!this.copies.has(local)) this.copies.set(local, this.copyIn(m, remote, local, entry.size).finally(() => this.copies.delete(local)));
      await this.copies.get(local);
    } else {
      const now = new Date();
      await utimes(local, now, now).catch(() => {});
    }
    return { path: local, name, size: entry.size, display: displayPath(remote), mtime: entry.mtime };
  }

  async copyIn(m, remote, local, size) {
    const tmp = `${local}.part`;
    const res = await this.batch(m, [`get ${quote(remote)} ${quote(tmp)}`], copyTimeout(size), size);
    if (res.code !== 0) {
      await rm(tmp, { force: true });
      throw this.fail(m, res);
    }
    await rename(tmp, local);
    this.prune().catch(() => {});
  }

  async preview(id, rootPath, raw, { sheet = 0, tail = false, editBytes, editing } = {}) {
    const f = await this.fetch(id, rootPath, raw, { big: true });
    if (f.dir) return { path: f.path, kind: 'dir', display: f.display };
    const display = relParts(raw).join('/');
    if (f.big || f.stream) {
      // Video and sound can play by range. Other files over the cache limit download.
      const kind = ['video', 'audio'].includes(kindOf(f.name)) && this.sshBin ? kindOf(f.name) : 'binary';
      return {
        path: display, name: f.name, size: f.size, mtime: f.mtime, mtimeMs: f.mtimeMs, type: typeOf(f.name), kind, remote: f.display,
        ...(kind === 'binary' ? { note: `文件有 ${(f.size / 1048576).toFixed(1)} MB，不在网页里预览，可以直接下载。` } : {}),
      };
    }
    const file = await buildPreview(f.path, { display, name: f.name, sheet, tail, editBytes, editing });
    // The editor checks the remote file's own date and size before it saves (see file-ops.js).
    const revision = file.text !== undefined && !file.truncated ? createHash('sha256').update(await readFile(f.path)).digest('hex') : null;
    return { ...file, mtime: f.mtime || file.mtime, mtimeMs: f.mtimeMs ?? null, remote: f.display, ...(revision ? { revision } : {}) };
  }

  /**
   * File bytes come from the local cache when available. Uncached media and downloads stream
   * from the machine (see RemoteFiles.raw). Without ssh, only cached copies.
   */
  async raw(id, rootPath, raw, { download = false } = {}) {
    const m = this.get(id);
    if (m && this.sshBin) {
      const parts = relParts(raw);
      if (!parts.length) throw new MachineError(400, '缺少文件路径');
      return this.files.raw(m, this.scope(m, rootPath), parts, { download });
    }
    const f = await this.fetch(id, rootPath, raw);
    if (f.dir) throw new MachineError(400, '这不是文件');
    return { path: f.path, name: f.name, size: f.size, type: typeOf(f.name), etag: `"${basename(f.path)}"` };
  }

  // Owner and member writes must not both pass a revision check against the same version.
  async withWrite(m, fn) {
    const prev = this.writes.get(m.host) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => {
      if (this.get(m.id) !== m) throw new MachineError(409, '远程电脑设置已更改，请重新打开文件');
      if (!m.writable) throw new MachineError(403, '远程电脑只读，请先在「设置 › 远程机器」中允许写入');
      return fn();
    });
    this.writes.set(m.host, next);
    try { return await next; } finally { if (this.writes.get(m.host) === next) this.writes.delete(m.host); }
  }

  /** Runs a file operation (file-ops.js) on a folder of a machine the owner made writable. */
  write(id, rootPath, fn) {
    const m = this.get(id);
    if (!m) throw new MachineError(404, '远程机器不存在');
    if (!this.sshBin) throw new MachineError(501, '没有 ssh，不能写入远程机器');
    return this.withWrite(m, () => this.files.write(m, this.scope(m, rootPath), fn));
  }

  async part(id, rootPath, raw, entry) {
    const f = await this.fetch(id, rootPath, raw);
    if (f.dir) throw new MachineError(400, '这不是文件');
    return previewPart(f.path, entry);
  }

  /** Keeps the local copies under a size budget, least recently used first. */
  async prune() {
    const names = await readdir(this.cacheDir).catch(() => []);
    const files = [];
    for (const n of names) {
      const st = await stat(join(this.cacheDir, n)).catch(() => null);
      if (st?.isFile()) files.push({ n, size: st.size, t: st.mtimeMs });
    }
    let total = files.reduce((a, f) => a + f.size, 0);
    files.sort((a, b) => a.t - b.t);
    for (const f of files) {
      if (total <= CACHE_MAX_BYTES) break;
      await rm(join(this.cacheDir, f.n), { force: true });
      total -= f.size;
    }
  }
}
