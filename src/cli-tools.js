import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { access, chmod, copyFile, mkdir, readFile, readdir, readlink, realpath, rename, rm, stat, statfs } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, isAbsolute, join, relative, sep } from 'node:path';
import { sanitizeChildEnv } from './proc.js';

// The AI CLIs MambaBot drives (Claude Code, Codex, Antigravity, Gemini CLI) decide which models
// can be used: a model the provider ships today only shows up in an up-to-date CLI's model list.
// This registry knows, per CLI, where it can be found, which version is out, and how it updates.
// How a CLI updates follows how it was installed: its own updater when it has one, npm for npm
// installs, and for Codex a copy MambaBot keeps itself (one directory per version, so a reply
// that is running keeps its binary while new replies start on the new one).

// managed: MambaBot keeps its own copy per version (from the platform's npm package);
// selfUpdate: the CLI's own updater, used on the owner's other computers / for Antigravity;
// selfWhileRunning: that updater is made to run while the CLI is in use (else it waits).
// settings: where the CLI's settings are described (cli-settings.js): the JSON Schema its vendor
// publishes (`env`: its environment variables are settings too), or Codex's app-server;
// `check`: a command that parses `--settings` without doing anything.
// installer: the vendor's own install script (managed CLIs install like an update); login: what
// the owner runs once after installing (cli-install.js).
export const CLI_TOOLS = {
  claude: {
    name: 'Claude Code', npm: '@anthropic-ai/claude-code', bin: 'claude', managed: true, selfUpdate: ['update'], selfWhileRunning: true,
    settings: { schema: 'https://json.schemastore.org/claude-code-settings.json', env: true }, login: ['auth', 'login'],
  },
  codex: { name: 'Codex', npm: '@openai/codex', bin: 'codex', managed: true, settings: { appServer: true }, login: ['login', '--device-auth'] },
  agy: {
    name: 'Antigravity CLI', npm: null, bin: 'agy', selfUpdate: ['update'],
    settings: { schema: 'https://antigravity.google/schemas/v1/settings.json', check: ['help'] },
    installer: { posix: 'https://antigravity.google/cli/install.sh', win32: 'https://antigravity.google/cli/install.ps1' },
    login: ['acp', '--login'],
  },
  gemini: { name: 'Gemini CLI', npm: '@google/gemini-cli', bin: 'gemini' },
};

const VERSION_RE = /\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/;
const CMD_TIMEOUT_MS = 30 * 1000;
const UPDATE_TIMEOUT_MS = 10 * 60 * 1000;
const WIN = process.platform === 'win32';

/** `codex-cli 0.177.3` / `2.1.311 (Claude Code)` / `1.5.29` → the version, or null. */
export const parseVersion = (text) => (String(text || '').match(VERSION_RE) || [null])[0];

/** Compares dotted versions numerically; a pre-release sorts before its release. */
export function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return null;
  const [ma, ra = ''] = pa.split('-', 2);
  const [mb, rb = ''] = pb.split('-', 2);
  const xa = ma.split('.').map(Number);
  const xb = mb.split('.').map(Number);
  for (let i = 0; i < 3; i += 1) if (xa[i] !== xb[i]) return xa[i] > xb[i] ? 1 : -1;
  if (ra === rb) return 0;
  if (!ra) return 1;
  if (!rb) return -1;
  return ra > rb ? 1 : -1;
}

const exists = (p) => access(p).then(() => true, () => false);

/** The first `name` on PATH (with Windows' executable extensions), or null. */
export async function whichBin(name, env = process.env) {
  const exts = WIN ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  for (const dir of String(env.PATH || env.Path || '').split(delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const p = join(dir, `${name}${ext}`);
      if (await exists(p)) return p;
    }
  }
  return null;
}

/**
 * Where each CLI is when the owner did not say (AW_*_BIN): PATH first, then where its own
 * installer puts it. Only paths that exist are returned.
 */
export async function discoverBins({ env = process.env, home = homedir() } = {}) {
  const known = {
    claude: [join(home, '.local', 'bin', WIN ? 'claude.exe' : 'claude')],
    codex: [],
    agy: [join(home, '.local', 'opt', 'antigravity-cli', 'bin', WIN ? 'agy.exe' : 'agy'), join(home, '.local', 'bin', 'agy')],
    gemini: [],
  };
  const out = {};
  for (const key of Object.keys(CLI_TOOLS)) {
    let found = await whichBin(CLI_TOOLS[key].bin, env);
    for (const p of known[key]) if (!found && await exists(p)) found = p;
    if (found) out[key] = found;
  }
  return out;
}

/**
 * How the CLI at `bin` was installed, which decides how it updates:
 * `managed` (MambaBot's own copy under `root`), `self` (it has an updater), `npm` (with the
 * prefix to install into), or `manual` (a copy nobody updates: Codex moves to a managed one).
 */
export async function installMethod(tool, bin, root) {
  const real = await realpath(bin).catch(() => bin);
  const norm = real.split(sep).join('/');
  if (root && norm.startsWith(`${root.split(sep).join('/')}/`)) return { method: 'managed', real };
  const pkg = CLI_TOOLS[tool]?.npm;
  const at = pkg ? norm.indexOf(`/node_modules/${pkg}/`) : -1;
  if (at >= 0) {
    const nm = norm.slice(0, at);
    // `<prefix>/lib/node_modules` (POSIX global), `<prefix>/node_modules` (Windows global, local).
    const prefix = nm.endsWith('/lib') ? nm.slice(0, -4) : nm;
    return { method: 'npm', real, prefix: prefix.split('/').join(sep), global: nm.endsWith('/lib') || WIN };
  }
  if (CLI_TOOLS[tool]?.managed) return { method: 'manual', real };
  return { method: CLI_TOOLS[tool]?.selfUpdate ? 'self' : 'none', real };
}

/**
 * Antigravity's `update` rewrites the file it runs from, which may be serving replies. A copy
 * updates instead (`<root>/<tool>/.stage-…`); when that brought a new version it becomes
 * `<root>/<tool>/<version>/<file>`. Returns { version, bin } (bin null: nothing newer).
 */
export async function stagedSelfUpdate(tool, bin, root, { before = null, run = runCommand } = {}) {
  const base = join(root, tool);
  await mkdir(base, { recursive: true });
  const { size } = await stat(bin);
  const fs = await statfs(base).catch(() => null);
  if (fs && fs.bavail * fs.bsize < size * 3 + 200e6) throw new Error('磁盘空间不足，这次先不更新');
  const stage = join(base, `.stage-${randomUUID().slice(0, 8)}`);
  const name = basename(bin);
  await mkdir(stage, { recursive: true });
  try {
    const copy = join(stage, name);
    await copyFile(bin, copy);
    await chmod(copy, 0o755).catch(() => {});
    const r = await run(copy, CLI_TOOLS[tool].selfUpdate, { timeout: UPDATE_TIMEOUT_MS });
    const after = await binVersion(copy);
    if (r.code !== 0) throw new Error(`${CLI_TOOLS[tool].name} 自带的更新失败：${r.out.trim().split('\n').pop()?.slice(0, 160) || r.code}`);
    if (!after || after === before || compareVersions(after, before) <= 0) {
      await rm(stage, { recursive: true, force: true });
      return { version: before, bin: null };
    }
    const dest = join(base, after);
    await rm(dest, { recursive: true, force: true });
    await rename(stage, dest);
    return { version: after, bin: join(dest, name) };
  } catch (err) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

/** `<root>/<tool>/<version>` holding `bin`, or null when `bin` is not a managed copy. */
export function versionDir(root, tool, bin) {
  const base = join(root, tool);
  const rel = relative(base, String(bin || ''));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  return join(base, rel.split(sep)[0]);
}

/** Runs a command and collects its output (both streams, the last 8 KB). */
export function runCommand(cmd, args, { timeout = CMD_TIMEOUT_MS, env = sanitizeChildEnv(process.env, { NO_COLOR: '1' }), cwd, spawnImpl = spawn } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnImpl(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: WIN && /\.(cmd|bat)$/i.test(cmd) });
    } catch (err) {
      resolve({ code: -1, out: err.message });
      return;
    }
    let out = '';
    const add = (c) => { out = (out + c).slice(-8192); };
    const timer = setTimeout(() => { child.kill('SIGKILL'); add('\n[timeout]'); }, timeout);
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: -1, out: err.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? -1, out }); });
  });
}

/** `<bin> --version`, parsed; null when it does not run. */
export async function binVersion(bin, opts = {}) {
  if (!bin) return null;
  const r = await runCommand(bin, ['--version'], opts);
  return r.code === 0 ? parseVersion(r.out) : null;
}

export const npmRegistry = (env = process.env) => String(env.AW_NPM_REGISTRY || env.npm_config_registry || 'https://registry.npmjs.org').replace(/\/+$/, '');

/** The registries to try in turn: the configured one, then the mirrors. */
export const npmRegistries = (mirrors = [], env = process.env) => [...new Set([npmRegistry(env), ...mirrors.map((m) => m.replace(/\/+$/, ''))])];

/**
 * A version's manifest (`latest` or an exact version) from the first registry that answers;
 * `registry` may be one URL or a list.
 */
export async function npmManifest(pkg, version = 'latest', { registry = npmRegistry(), fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  let last = null;
  for (const reg of [].concat(registry)) {
    try {
      const res = await fetchImpl(`${reg}/${pkg.replace('/', '%2F')}/${encodeURIComponent(version)}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return await res.json();
      last = new Error(`npm 源返回 ${res.status}`);
    } catch (err) { last = err; }
  }
  throw last || new Error('没有可用的 npm 源');
}

/** `linux-x64` style platform tag, or null where neither CLI ships a build. */
export function platformTag(platform = process.platform, arch = process.arch) {
  const os = { linux: 'linux', darwin: 'darwin', win32: 'win32' }[platform];
  const cpu = { x64: 'x64', arm64: 'arm64' }[arch];
  return os && cpu ? `${os}-${cpu}` : null;
}

const isMusl = () => process.platform === 'linux' && !process.report?.getReport?.()?.header?.glibcVersionRuntime;

/**
 * The npm package holding one platform's native build: Codex publishes it as a version suffix
 * (`@openai/codex@0.177.3-linux-x64`), Claude Code as a package per platform.
 */
export function platformPackage(tool, version, tag = platformTag()) {
  if (!tag) return null;
  if (tool === 'codex') return { pkg: '@openai/codex', version: `${version}-${tag}` };
  if (tool === 'claude') return { pkg: `@anthropic-ai/claude-code-${tag}${isMusl() ? '-musl' : ''}`, version };
  return null;
}

/** Downloads `url` to `file`, checking npm's `sha512-…` integrity on the way. */
async function download(url, file, integrity, { fetchImpl = fetch, timeoutMs = 15 * 60 * 1000 } = {}) {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok || !res.body) throw new Error(`下载失败（${res.status}）`);
  const [algo, want] = String(integrity || '').split('-', 2);
  if (algo !== 'sha512' || !want) throw new Error('npm 源没有给出 sha512 校验值');
  const hash = createHash('sha512');
  const outStream = createWriteStream(file, { mode: 0o600 });
  await new Promise((resolve, reject) => {
    outStream.on('error', reject);
    outStream.on('finish', resolve);
    (async () => {
      for await (const chunk of res.body) {
        hash.update(chunk);
        if (!outStream.write(chunk)) await new Promise((r) => outStream.once('drain', r));
      }
      outStream.end();
    })().catch((err) => { outStream.destroy(); reject(err); });
  });
  if (hash.digest('base64') !== want) throw new Error('下载的文件校验不通过（sha512 不一致），已丢弃');
}

/** The executable inside an unpacked platform package (`vendor/<triple>/bin/codex`, `claude`), or null. */
export async function findManagedBin(tool, dir) {
  const name = WIN ? `${tool}.exe` : tool;
  const direct = [join(dir, name), join(dir, 'bin', name)];
  for (const p of direct) if (await exists(p)) return p;
  for (const triple of await readdir(join(dir, 'vendor')).catch(() => [])) {
    const p = join(dir, 'vendor', triple, 'bin', name);
    if (await exists(p)) return p;
  }
  return null;
}

/** Bytes of memory the kernel says are available (Linux), or Infinity where unknown. */
async function memAvailable(readText) {
  const text = await readText('/proc/meminfo').catch(() => '');
  const kb = Number((String(text).match(/^MemAvailable:\s+(\d+)/m) || [])[1]);
  return kb > 0 ? kb * 1024 : Infinity;
}

/**
 * Puts `tool` (claude, codex) `version` into `<root>/<tool>/<version>` (kept as is when already
 * there) and returns its executable. Nothing outside the new directory changes: the caller
 * decides when new replies use it. The download is checked against npm's sha512.
 */
export async function installManaged(tool, version, root, {
  registry = npmRegistry(), fetchImpl = fetch, tarBin = 'tar', readText = (p) => readFile(p, 'utf8'),
} = {}) {
  const spec = platformPackage(tool, version);
  if (!spec) throw new Error(`${CLI_TOOLS[tool].name} 没有 ${process.platform}-${process.arch} 的安装包`);
  const base = join(root, tool);
  const dest = join(base, version);
  const ready = await findManagedBin(tool, dest);
  if (ready) return ready;
  const m = await npmManifest(spec.pkg, spec.version, { registry, fetchImpl });
  if (!m.dist?.tarball) throw new Error('npm 源没有给出下载地址');
  await mkdir(base, { recursive: true });
  const need = (Number(m.dist.unpackedSize) || 500e6) * 1.5 + 200e6;
  const fs = await statfs(base).catch(() => null);
  if (fs && fs.bavail * fs.bsize < need) throw new Error(`磁盘空间不足（需要约 ${(need / 1e9).toFixed(1)} GB）`);
  if (await memAvailable(readText) < 500e6) throw new Error('服务器可用内存不足 500 MB，这次先不更新');
  const stage = join(base, `.stage-${version}-${randomUUID().slice(0, 8)}`);
  await mkdir(stage, { recursive: true });
  try {
    const tgz = join(stage, 'package.tgz');
    await download(m.dist.tarball, tgz, m.dist.integrity, { fetchImpl });
    const tarArgs = ['-xzf', tgz, '--strip-components=1', '-C', stage];
    const r = WIN ? await runCommand(tarBin, tarArgs, { timeout: UPDATE_TIMEOUT_MS })
      : await runCommand('nice', ['-n', '10', tarBin, ...tarArgs], { timeout: UPDATE_TIMEOUT_MS });
    if (r.code !== 0) throw new Error(`解压失败：${r.out.trim().slice(-200)}`);
    await rm(tgz, { force: true });
    const bin = await findManagedBin(tool, stage);
    if (!bin) throw new Error(`安装包里没有找到 ${tool} 可执行文件`);
    await chmod(bin, 0o755).catch(() => {});
    await rm(dest, { recursive: true, force: true });
    await rename(stage, dest);
  } catch (err) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return findManagedBin(tool, dest);
}

/** Executables of the processes running now (Linux /proc); empty where that is unknown. */
export async function runningExecutables(procDir = '/proc') {
  const out = new Set();
  for (const pid of await readdir(procDir).catch(() => [])) {
    if (!/^\d+$/.test(pid)) continue;
    const exe = await readlink(join(procDir, pid, 'exe')).catch(() => null);
    if (exe) out.add(exe.replace(/ \(deleted\)$/, ''));
  }
  return out;
}

/**
 * Removes managed versions of `tool` other than the directories in `keep`, skipping any that a
 * running process still uses (a long reply started before the update, or its helpers).
 */
export async function pruneManaged(tool, root, keep, { inUse = runningExecutables } = {}) {
  const base = join(root, tool);
  const busy = [...await inUse()];
  const removed = [];
  for (const name of await readdir(base).catch(() => [])) {
    const dir = join(base, name);
    if (keep.some((k) => k && (k === dir || k.startsWith(`${dir}${sep}`)))) continue;
    if (busy.some((exe) => exe.startsWith(`${dir}${sep}`))) continue;
    if (name.startsWith('.stage-') || VERSION_RE.test(name)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      removed.push(name);
    }
  }
  return removed;
}

/** `npm install [-g] <pkg>@<version>` into the prefix the CLI was installed into. */
export function npmInstallArgs(pkg, version, { prefix, global }) {
  return global ? ['install', '-g', '--prefix', prefix, `${pkg}@${version}`] : ['install', '--prefix', prefix, `${pkg}@${version}`];
}

export const UPDATE_TIMEOUT = UPDATE_TIMEOUT_MS;
