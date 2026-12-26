import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CLI_TOOLS, UPDATE_TIMEOUT, binVersion, discoverBins, installManaged, npmManifest, npmRegistries, runCommand,
} from './cli-tools.js';
import { loginStep } from './login-step.js';
import { REMOTE_TOOLS, TOOL_NAME } from './remote-runtimes.js';

const REMOTE_CLI = { gemini: 'agy' };
const installKey = (tool, host) => host ? REMOTE_CLI[tool] || tool : tool;

// One-tap install of a supported AI CLI that is not there yet, here and on the owner's other
// computers. Claude Code and Codex here install like an update (MambaBot's own copy from the
// platform's npm package, sha512-checked), Antigravity with its vendor's install script, and on
// another computer npm installs the CLI (its Node runs MambaBot's run host anyway). The service
// is offered as soon as the CLI is there; signing in stays with the owner, so each item says
// exactly what to run once.

const BIN_FIELD = { claude: 'claudeBin', codex: 'codexBin', agy: 'geminiBin' };
const PROVIDER = { claude: 'claude', codex: 'codex', agy: 'gemini' };
const WIN = process.platform === 'win32';

const exists = (p) => access(p).then(() => true, () => false);
const lastLine = (s) => String(s || '').trim().split('\n').map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) || '';

export class CliInstaller {
  /** `impl(tool, { host })` → { bin, prefixArgs? } replaces downloading (tests). */
  constructor({ cfg, log = console, clis = null, rt, fetchImpl = fetch, run = runCommand, install = installManaged, impl = cfg.cliInstallImpl || null }) {
    Object.assign(this, { cfg, log, clis, rt, fetchImpl, run, install, impl });
    this.jobs = new Map(); // id → { state, message, login, at }
  }

  /** The supported CLIs missing here and on connected computers, and the installs under way or just done. */
  async list() {
    const items = [];
    const { cfg } = this;
    const local = {
      claude: !(cfg.claudePrefixArgs || []).length && !(cfg.claudeBin && await exists(cfg.claudeBin)),
      codex: !cfg.codexBin,
      agy: !cfg.geminiBin,
    };
    for (const tool of Object.keys(local)) {
      if (local[tool] || this.jobs.has(tool)) items.push(this.item(tool, null));
    }
    for (const h of this.rt.remoteHosts?.items || []) {
      const st = this.rt.remoteHosts.status.get(h.host);
      if (!st?.online) continue;
      for (const tool of REMOTE_TOOLS) {
        const spec = CLI_TOOLS[installKey(tool, h.host)];
        if (!spec?.login || !(spec.npm || spec.installer)) continue;
        const id = `${tool}@${h.host}`;
        if (!st.tools?.[tool] || this.jobs.has(id)) items.push(this.item(tool, h.host, h.name));
      }
    }
    return items;
  }

  item(tool, host = null, hostName = null) {
    const id = host ? `${tool}@${host}` : tool;
    const job = this.jobs.get(id) || {};
    const spec = CLI_TOOLS[installKey(tool, host)];
    return {
      id, tool, host, hostName: hostName || (host ? this.rt.remoteSvcs?.nameOf?.(host) || host : null),
      name: host ? `${TOOL_NAME[tool] || CLI_TOOLS[tool].name}` : CLI_TOOLS[tool].name,
      how: spec.installer ? '官方安装脚本' : host ? 'npm' : '官方安装包',
      version: job.version || null,
      state: job.state || 'missing', message: job.message || '', login: job.state === 'installed' ? job.login : null,
    };
  }

  /** Starts installing (in the background); resolves to the item as it is now. */
  start(id) {
    const s = String(id || '');
    const at = s.indexOf('@');
    const tool = at < 0 ? s : s.slice(0, at);
    const host = at < 0 ? null : s.slice(at + 1);
    const key = installKey(tool, host);
    if (!Object.hasOwn(BIN_FIELD, key) || (at >= 0 && (!host || !REMOTE_TOOLS.includes(tool)))) throw Object.assign(new Error('不支持安装这个 CLI'), { status: 400 });
    if (host && !this.rt.remoteHosts?.get(host)) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    if (this.jobs.get(s)?.state === 'installing') return this.item(tool, host);
    this.jobs.set(s, { state: 'installing', message: host && CLI_TOOLS[key].npm ? '正在用 npm 安装…' : '正在下载…' });
    (host ? this.installRemote(tool, host) : this.installLocal(tool)).then((login) => {
      this.jobs.set(s, { state: 'installed', message: '已安装', login, version: this.jobs.get(s)?.version });
      this.log.info?.(`${CLI_TOOLS[key].name} 已安装${host ? `（${host}）` : ''}`);
    }, (err) => {
      this.jobs.set(s, { state: 'error', message: err.message });
      this.log.warn?.(`${CLI_TOOLS[key].name} 安装失败${host ? `（${host}）` : ''}：${err.message}`);
    });
    return this.item(tool, host);
  }

  setMessage(id, message) { const j = this.jobs.get(id); if (j) j.message = message; }

  async installLocal(tool) {
    const { cfg } = this;
    let bin;
    let prefixArgs = null;
    if (this.impl) ({ bin, prefixArgs = null } = await this.impl(tool, { host: null }));
    else if (CLI_TOOLS[tool].managed) {
      const registry = npmRegistries(cfg.npmMirrors || []);
      const { version } = await npmManifest(CLI_TOOLS[tool].npm, 'latest', { registry, fetchImpl: this.fetchImpl });
      this.setMessage(tool, `正在下载 ${CLI_TOOLS[tool].name} ${version}…`);
      bin = await this.install(tool, version, cfg.cliRoot, { registry, fetchImpl: this.fetchImpl });
      if (!bin || !await binVersion(bin)) throw new Error(`装好的 ${CLI_TOOLS[tool].name} 启动不了`);
      this.clis?.record(tool, { bin, seedBin: cfg.cliSeeds?.[BIN_FIELD[tool]] ?? '', version, updatedAt: new Date().toISOString() });
      await this.clis?.save();
    } else bin = await this.runInstaller(tool);
    cfg[BIN_FIELD[tool]] = bin;
    if (prefixArgs) cfg[`${PROVIDER[tool]}PrefixArgs`] = prefixArgs;
    this.setMessage(tool, '正在接入…');
    if (tool !== 'claude') await this.rt.adopt?.(PROVIDER[tool]);
    return this.loginStep(tool, null);
  }

  /** The vendor's script, as its docs say to run it; the CLI lands where it puts it (found as usual later). */
  async runInstaller(tool) {
    const url = CLI_TOOLS[tool].installer[WIN ? 'win32' : 'posix'];
    const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`下载安装脚本失败（${res.status}）`);
    const dir = join(this.cfg.cliRoot, '.install');
    await mkdir(dir, { recursive: true });
    const file = join(dir, WIN ? 'install.ps1' : 'install.sh');
    await writeFile(file, await res.text(), { mode: 0o700 });
    this.setMessage(tool, '正在运行官方安装脚本…');
    const r = WIN ? await this.run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { timeout: UPDATE_TIMEOUT })
      : await this.run('bash', [file], { timeout: UPDATE_TIMEOUT });
    if (r.code !== 0) throw new Error(`安装脚本失败：${lastLine(r.out)}`);
    const found = (await discoverBins({ home: homedir() }))[tool];
    const fallback = WIN ? join(process.env.LOCALAPPDATA || homedir(), 'agy', 'bin', 'agy.exe') : join(homedir(), '.local', 'bin', 'agy');
    const bin = found || (await exists(fallback) ? fallback : null);
    if (!bin || !await binVersion(bin)) throw new Error(`安装脚本跑完了，但没找到能启动的 ${CLI_TOOLS[tool].bin}`);
    return bin;
  }

  async installRemote(tool, host) {
    const hosts = this.rt.remoteHosts;
    const spec = CLI_TOOLS[installKey(tool, host)];
    if (this.impl) await this.impl(tool, { host });
    else {
      const res = await hosts.installTool(host, spec.bin, { pkg: spec.npm, installer: spec.installer, registries: npmRegistries(this.cfg.npmMirrors || []) });
      if (!res.ok) throw new Error(res.error === 'no_npm' ? '那台电脑上找不到 npm' : `安装失败：${lastLine(res.error || res.out)}`);
      if (spec.installer && !res.after) throw new Error('官方安装脚本结束，但版本检查失败');
      this.jobs.get(`${tool}@${host}`).version = res.after;
    }
    this.setMessage(`${tool}@${host}`, '正在接入…');
    await hosts.probe(host, { force: true });
    if (!hosts.get(host)?.tools?.includes(tool) || !hosts.status.get(host)?.online) throw new Error(`装完后在那台电脑上没找到 ${spec.bin}`);
    await this.rt.remoteSvcs?.refresh(`${tool}@${host}`, { force: true, manual: true }).catch(() => {});
    return this.loginStep(installKey(tool, host), host);
  }

  /** What the owner runs once to sign in, and where. */
  loginStep(tool, host) {
    const { cfg } = this;
    if (host) return loginStep(tool, { machine: this.rt.remoteSvcs?.nameOf?.(host) || host });
    return loginStep(tool, { bin: cfg[BIN_FIELD[tool]], dir: { codex: cfg.codexHome, agy: cfg.geminiDir }[tool] });
  }
}
