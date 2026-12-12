import { access, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  CLI_TOOLS, UPDATE_TIMEOUT, binVersion, discoverBins, installManaged, npmManifest, npmRegistries, runCommand,
} from './cli-tools.js';
import { REMOTE_TOOLS, TOOL_NAME } from './remote-runtimes.js';

const REMOTE_CLI = { gemini: 'agy' };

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
const quote = (s) => (/^[\w./:@=-]+$/.test(String(s)) ? String(s) : WIN ? `"${String(s).replace(/"/g, '\\"')}"` : `'${String(s).replace(/'/g, "'\\''")}'`);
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
        // Over there npm installs the CLI; Antigravity (remote runtime `gemini` runs `agy`) has no
        // npm package, its vendor's script installs it on that computer, so it is not offered here.
        if (!CLI_TOOLS[REMOTE_CLI[tool] || tool]?.npm) continue;
        const id = `${tool}@${h.host}`;
        if (!st.tools?.[tool] || this.jobs.has(id)) items.push(this.item(tool, h.host, h.name));
      }
    }
    return items;
  }

  item(tool, host = null, hostName = null) {
    const id = host ? `${tool}@${host}` : tool;
    const job = this.jobs.get(id) || {};
    return {
      id, tool, host, hostName: hostName || (host ? this.rt.remoteSvcs?.nameOf?.(host) || host : null),
      name: host ? `${TOOL_NAME[tool] || CLI_TOOLS[tool].name}` : CLI_TOOLS[tool].name,
      how: host ? 'npm' : CLI_TOOLS[tool].installer ? '官方安装脚本' : '官方安装包',
      state: job.state || 'missing', message: job.message || '', login: job.state === 'installed' ? job.login : null,
    };
  }

  /** Starts installing (in the background); resolves to the item as it is now. */
  start(id) {
    const s = String(id || '');
    const at = s.indexOf('@');
    const tool = at < 0 ? s : s.slice(0, at);
    const host = at < 0 ? null : s.slice(at + 1);
    if (!CLI_TOOLS[tool] || !BIN_FIELD[tool] || (host && !REMOTE_TOOLS.includes(tool))) throw Object.assign(new Error('不支持安装这个 CLI'), { status: 400 });
    if (host && !this.rt.remoteHosts?.get(host)) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    if (this.jobs.get(s)?.state === 'installing') return this.item(tool, host);
    this.jobs.set(s, { state: 'installing', message: host ? '正在用 npm 安装…' : '正在下载…' });
    (host ? this.installRemote(tool, host) : this.installLocal(tool)).then((login) => {
      this.jobs.set(s, { state: 'installed', message: '已安装', login });
      this.log.info?.(`${CLI_TOOLS[tool].name} 已安装${host ? `（${host}）` : ''}`);
    }, (err) => {
      this.jobs.set(s, { state: 'error', message: err.message });
      this.log.warn?.(`${CLI_TOOLS[tool].name} 安装失败${host ? `（${host}）` : ''}：${err.message}`);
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
    if (this.impl) await this.impl(tool, { host });
    else {
      const res = await hosts.installTool(host, tool, { pkg: CLI_TOOLS[tool].npm, registries: npmRegistries(this.cfg.npmMirrors || []) });
      if (!res.ok) throw new Error(res.error === 'no_npm' ? '那台电脑上找不到 npm' : `npm 安装失败：${lastLine(res.error || res.out)}`);
    }
    this.setMessage(`${tool}@${host}`, '正在接入…');
    await hosts.probe(host, { force: true });
    if (!hosts.get(host)?.tools?.includes(tool)) throw new Error(`装完后在那台电脑上没找到 ${CLI_TOOLS[tool].bin}`);
    await this.rt.remoteSvcs?.refresh(`${tool}@${host}`, { force: true, manual: true }).catch(() => {});
    return this.loginStep(tool, host);
  }

  /** What the owner runs once to sign in, and where. */
  loginStep(tool, host) {
    const { cfg } = this;
    const args = CLI_TOOLS[tool].login.join(' ');
    if (host) {
      return {
        where: `在「${this.rt.remoteSvcs?.nameOf?.(host) || host}」上打开终端运行`,
        command: `${CLI_TOOLS[tool].bin} ${args}`,
        hint: tool === 'codex' ? '会显示一个网址和验证码，在手机或电脑上打开网址、输入验证码即可。' : '按提示在浏览器里登录，再把授权码粘回终端。',
      };
    }
    const bin = quote(cfg[BIN_FIELD[tool]]);
    if (tool === 'codex') {
      return {
        where: '在服务器终端（工具栏 › 终端）里运行', command: `CODEX_HOME=${quote(cfg.codexHome)} ${bin} ${args}`,
        hint: '会显示一个网址和验证码，在手机或电脑上打开网址、输入验证码即可。',
      };
    }
    if (tool === 'agy') {
      return {
        where: '在服务器终端（工具栏 › 终端）里运行', command: `${bin} ${args} --gemini-dir ${quote(cfg.geminiDir)}`,
        hint: '按提示打开 Google 登录链接，授权后回到这里。',
      };
    }
    return { where: '在服务器终端（工具栏 › 终端）里运行', command: `${bin} ${args}`, hint: '按提示在浏览器里登录，再把授权码粘回终端。' };
  }
}
