import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { sshHosts } from './machines.js';
import { AccountService } from './account.js';
import { isClaudeAuthenticated } from './claude-accounts.js';
import { CodexService } from './codex.js';
import { normalizeModels } from './models.js';

// Remote runtimes (跨电脑运行): a reply can run on one of the owner's own computers instead of
// this server, so the Claude Code / Codex logged in THERE does the work (its plan limits, its
// files, its tools). The page still talks to this server; this server reaches the computer with
// an SSH alias that already exists in ~/.ssh/config and relays the CLI's JSON stream both ways.
//
// Nothing is installed on the computer. Every run starts `node` there with a small launcher
// (below) passed on the command line; the launcher reads one line from stdin (base64 JSON: which
// CLI, its arguments, working directory, extra environment), starts the CLI and then just pipes
// stdin to it, while the CLI writes straight to the SSH channel. Arguments never pass through the
// remote shell (Windows PowerShell 5.1 mangles quotes), so a long system prompt is safe.
//
// Which computers take part is the owner's choice (设备监控 → 接入 AI); which CLIs each offers is
// found out by a probe (launcher `probe` mode): the CLIs on PATH (or npm's shims) and versions.

export const REMOTE_TOOLS = ['claude', 'codex'];
export const TOOL_NAME = { claude: 'Claude', codex: 'Codex' };
// What the page offers for a service on another computer: no /btw (a second process there) and
// no live Claude context probe (it reads this server's session files).
export const REMOTE_FEATURES = {
  claude: { compact: true, btw: false, context: false, commands: true },
  codex: { compact: true, btw: false, context: true, commands: false },
};
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROBE_TIMEOUT_MS = 60 * 1000;
const STATUS_TTL_MS = 10 * 60 * 1000;
const OFFLINE_TTL_MS = 2 * 60 * 1000;
const MAX_HOSTS = 20;

/*
 * The launcher, run as `node -e <text>` on the remote computer. It must contain neither ' nor "
 * (it is passed inside a PowerShell or POSIX single-quoted string, and PowerShell 5.1 does not
 * escape double quotes in native arguments): strings use backticks, a double quote is \x22.
 *
 * Bin lookup: <name>.exe on PATH (plus ~/.local/bin and %APPDATA%\npm), or an npm .cmd shim whose
 * target (a .js run with this node, or an .exe) is read from the shim; on Linux/macOS the name on
 * PATH. When stdin ends (reply over, or the SSH connection dropped) the CLI gets EOF, and is
 * killed with its children if it has not exited 20 s later, so nothing is left running.
 */
export const LAUNCHER = String.raw`
const cp=require(${'`'}child_process${'`'}),fs=require(${'`'}fs${'`'}),path=require(${'`'}path${'`'}),os=require(${'`'}os${'`'});
const win=process.platform===${'`'}win32${'`'};
let buf=Buffer.alloc(0),child=null,started=false,ended=false;
function say(o){process.stdout.write(JSON.stringify(o)+String.fromCharCode(10));}
function resolveBin(name){
  const home=os.homedir();
  const extra=win?[path.join(home,${'`'}.local${'`'},${'`'}bin${'`'}),path.join(process.env.APPDATA||home,${'`'}npm${'`'})]:[path.join(home,${'`'}.local${'`'},${'`'}bin${'`'}),path.join(home,${'`'}.npm-global${'`'},${'`'}bin${'`'}),${'`'}/usr/local/bin${'`'},${'`'}/opt/homebrew/bin${'`'}];
  const dirs=(process.env.PATH||${'`'}${'`'}).split(path.delimiter).concat(extra).filter(Boolean);
  for(const d of dirs){
    for(const ext of (win?[${'`'}.exe${'`'},${'`'}.cmd${'`'}]:[${'`'}${'`'}])){
      const p=path.join(d,name+ext);
      let st;try{st=fs.statSync(p);}catch(e){continue;}
      if(!st.isFile())continue;
      if(ext===${'`'}.cmd${'`'}){
        let t=${'`'}${'`'};try{t=fs.readFileSync(p,${'`'}utf8${'`'});}catch(e){continue;}
        const m=/%~?dp0%?\\([^\x22%\r\n]+?\.(?:js|cjs|mjs|exe))\x22?\s+%\*/i.exec(t);
        if(!m)continue;
        const target=path.join(d,m[1]);
        if(!fs.existsSync(target))continue;
        return /\.exe$/i.test(target)?{cmd:target,pre:[]}:{cmd:process.execPath,pre:[target]};
      }
      return {cmd:p,pre:[]};
    }
  }
  return null;
}
function killTree(){
  if(!child||child.exitCode!==null||child.signalCode)return;
  try{if(win)cp.spawnSync(${'`'}taskkill${'`'},[${'`'}/PID${'`'},String(child.pid),${'`'}/T${'`'},${'`'}/F${'`'}],{stdio:${'`'}ignore${'`'},windowsHide:true});else process.kill(-child.pid,${'`'}SIGKILL${'`'});}catch(e){}
}
function probe(spec){
  const tools={};
  for(const name of spec.tools||[]){
    const r=resolveBin(name);
    if(!r){tools[name]=null;continue;}
    const v=cp.spawnSync(r.cmd,r.pre.concat([${'`'}--version${'`'}]),{encoding:${'`'}utf8${'`'},timeout:25000,windowsHide:true});
    tools[name]={path:r.pre[0]||r.cmd,version:String(v.stdout||${'`'}${'`'}).trim().split(/\r?\n/)[0].slice(0,120),ok:v.status===0};
  }
  say({mambabot:1,platform:process.platform,home:os.homedir(),host:os.hostname(),node:process.version,tools});
  process.exit(0);
}
function run(spec){
  const r=resolveBin(spec.bin);
  if(!r){process.stderr.write(${'`'}MAMBABOT_NO_BIN ${'`'}+spec.bin+String.fromCharCode(10));process.exit(127);}
  const env=Object.assign({},process.env,spec.env||{});
  for(const k of spec.unset||[])delete env[k];
  const cwd=spec.cwd||os.homedir();
  let ok=false;try{ok=fs.statSync(cwd).isDirectory();}catch(e){}
  if(!ok){process.stderr.write(${'`'}MAMBABOT_NO_CWD ${'`'}+cwd+String.fromCharCode(10));process.exit(126);}
  child=cp.spawn(r.cmd,r.pre.concat(spec.args||[]),{cwd,env,stdio:[${'`'}pipe${'`'},${'`'}inherit${'`'},${'`'}inherit${'`'}],windowsHide:true,detached:!win});
  child.stdin.on(${'`'}error${'`'},function(){});
  child.on(${'`'}error${'`'},function(e){process.stderr.write(${'`'}MAMBABOT_SPAWN ${'`'}+e.message+String.fromCharCode(10));process.exit(125);});
  child.on(${'`'}exit${'`'},function(code){process.exit(code===null?1:code);});
  if(buf.length)child.stdin.write(buf);
  buf=null;
  if(ended){child.stdin.end();setTimeout(killTree,20000);}
}
process.stdin.on(${'`'}data${'`'},function(c){
  if(child){child.stdin.write(c);return;}
  if(started)return;
  buf=Buffer.concat([buf,c]);
  const i=buf.indexOf(10);
  if(i<0)return;
  const line=buf.slice(0,i).toString(${'`'}latin1${'`'}).trim();
  buf=buf.slice(i+1);
  started=true;
  let spec;
  try{spec=JSON.parse(Buffer.from(line,${'`'}base64${'`'}).toString(${'`'}utf8${'`'}));}catch(e){process.stderr.write(${'`'}MAMBABOT_BAD_SPEC${'`'}+String.fromCharCode(10));process.exit(2);}
  if(spec.mode===${'`'}probe${'`'})probe(spec);else run(spec);
});
process.stdin.on(${'`'}end${'`'},function(){
  ended=true;
  if(child){child.stdin.end();setTimeout(killTree,20000);}
  else if(!started)process.exit(2);
});
`.trim();

if (/['"]/.test(LAUNCHER)) throw new Error('remote launcher must not contain quotes');

const encodePowerShell = (script) => Buffer.from(script, 'utf16le').toString('base64');

/** The command line for `ssh <host> <command>` that starts the launcher on that computer. */
export function launcherCommand(os) {
  if (os === 'windows') {
    // PowerShell is the usual OpenSSH default shell on Windows; -EncodedCommand keeps the text
    // away from its quoting rules. The launcher's only quotes are the PowerShell ones around it.
    const script = [
      "$ProgressPreference = 'SilentlyContinue'",
      `$js = '${LAUNCHER.replace(/'/g, "''")}'`,
      '& node -e $js',
      'exit $LASTEXITCODE',
    ].join('\n');
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`;
  }
  return `node -e '${LAUNCHER}'`;
}

/** The first stdin line the launcher reads. */
export const specLine = (spec) => `${Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')}\n`;

/**
 * A reply that failed for a reason of that computer's account (logged out, no balance, plan
 * limit reached): the service there cannot take replies for now, whatever its CLI says at start-up.
 */
export const ACCOUNT_FAILURE = /Failed to authenticate|Insufficient (account )?balance|credit balance|invalid api key|not logged in|unauthorized|usage limit|limit reached|out of credits|quota|API Error: 40[123]/i;
const FAILURE_HOLD_MS = 5 * 60 * 1000;

/** Tool versions as the CLIs print them: `2.1.337 (Claude Code)`, `codex-cli 0.169.0`. */
export const shortVersion = (v) => (String(v || '').match(/\d+\.\d+\.\d+[\w.-]*/) || [''])[0];

const PLATFORM_OS = { win32: 'windows', linux: 'linux', darwin: 'macos', freebsd: 'linux' };

export class RemoteHosts {
  constructor(cfg, log = console, { spawnImpl = spawn } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.spawnImpl = spawnImpl;
    this.file = join(cfg.dataDir, 'remote-runtimes.json');
    this.sshBin = cfg.remoteSshBin || cfg.monitorSshBin || 'ssh';
    this.sshPrefixArgs = cfg.remoteSshPrefixArgs || cfg.monitorSshPrefixArgs || [];
    this.sshConfigPath = cfg.sshConfigPath || join(homedir(), '.ssh', 'config');
    this.items = [];
    this.status = new Map(); // host → { at, online, error, os, home, hostname, tools, probing }
    this.onChange = null;
  }

  async load() {
    const data = await readJson(this.file, {});
    this.items = (Array.isArray(data.hosts) ? data.hosts : [])
      .filter((h) => h && ALIAS_RE.test(h.host))
      .map((h) => ({
        host: h.host, name: String(h.name || h.host).slice(0, 40), addedAt: h.addedAt || null,
        // The CLIs the last successful probe found, so the picker keeps them while it is offline.
        tools: (Array.isArray(h.tools) ? h.tools : []).filter((t) => REMOTE_TOOLS.includes(t)),
      }));
  }

  save() {
    return writeJsonAtomic(this.file, { hosts: this.items });
  }

  get(host) {
    return this.items.find((h) => h.host === host) || null;
  }

  list() {
    return this.items.map((h) => this.view(h));
  }

  view(h) {
    const s = this.status.get(h.host) || {};
    return {
      host: h.host, name: h.name, online: s.online ?? null, error: s.error || '', os: s.os || null,
      hostname: s.hostname || null, probing: Boolean(s.probing), checkedAt: s.at ? new Date(s.at).toISOString() : null,
      tools: Object.fromEntries(REMOTE_TOOLS.map((t) => [t, s.tools?.[t] ? { version: shortVersion(s.tools[t].version), ok: s.tools[t].ok } : null])),
    };
  }

  async sshAliases() {
    try { return sshHosts(await readFile(this.sshConfigPath, 'utf8')); } catch { return []; }
  }

  async add(host, name = '') {
    if (!ALIAS_RE.test(host)) throw Object.assign(new Error('请选择 ~/.ssh/config 里的 Host 别名'), { status: 400 });
    if (!(await this.sshAliases()).includes(host)) throw Object.assign(new Error(`~/.ssh/config 里没有 Host ${host}`), { status: 400 });
    if (this.get(host)) return this.get(host);
    if (this.items.length >= MAX_HOSTS) throw Object.assign(new Error(`最多接入 ${MAX_HOSTS} 台电脑`), { status: 400 });
    const h = { host, name: String(name || host).replace(/\s+/g, ' ').trim().slice(0, 40) || host, addedAt: new Date().toISOString(), tools: [] };
    this.items.push(h);
    await this.save();
    return h;
  }

  async rename(host, name) {
    const h = this.get(host);
    if (!h) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const n = String(name || '').replace(/\s+/g, ' ').trim();
    if (!n || n.length > 40) throw Object.assign(new Error('名称需要 1–40 个字'), { status: 400 });
    h.name = n;
    await this.save();
    this.onChange?.();
    return h;
  }

  async remove(host) {
    const before = this.items.length;
    this.items = this.items.filter((h) => h.host !== host);
    this.status.delete(host);
    if (this.items.length === before) return false;
    await this.save();
    this.onChange?.();
    return true;
  }

  sshArgs(host, command) {
    return [
      ...this.sshPrefixArgs, '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12',
      '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4', '--', host, command,
    ];
  }

  /**
   * Starts `tool` on `host` and returns the local `ssh` child, which carries the CLI's stdin and
   * stdout. `cwd` is a path on that computer (its home when empty); `env` is added to the remote
   * user's own environment (this server's is never sent), `unset` removed from it.
   */
  spawn(host, tool, args, { cwd = '', env = {}, unset = [], stdio = ['pipe', 'pipe', 'pipe'], os = null } = {}) {
    const st = this.status.get(host);
    const child = this.spawnImpl(this.sshBin, this.sshArgs(host, launcherCommand(os || st?.os || 'windows')), {
      stdio: ['pipe', stdio[1] ?? 'pipe', stdio[2] ?? 'pipe'],
      env: { ...process.env, LC_ALL: 'C.UTF-8' },
    });
    child.stdin.on('error', () => {});
    child.stdin.write(specLine({ mode: 'run', bin: tool, args, cwd: cwd || '', env, unset }));
    return child;
  }

  /**
   * A spawn function with the `(bin, args, opts)` shape the CLI wrappers use, bound to one tool.
   * `dropPrefix`: this server's own command prefix (claudePrefixArgs), removed when present.
   */
  spawner(host, tool, { dropPrefix = [], ...extra } = {}) {
    return (_bin, args, opts = {}) => {
      const own = dropPrefix.length && dropPrefix.every((x, i) => args[i] === x) ? args.slice(dropPrefix.length) : args;
      return this.spawn(host, tool, own, { ...extra, cwd: opts.remoteCwd ?? extra.cwd ?? '', stdio: opts.stdio });
    };
  }

  /**
   * Copies uploaded files to `~/.mambabot/uploads` on the computer (SFTP), so a remote reply can
   * read them. Returns Map(upload id → path on that computer).
   */
  async upload(host, files) {
    const home = this.homeOf(host);
    if (!home) throw new Error('还没有连上这台电脑，无法传送附件');
    const sep = this.osOf(host) === 'windows' ? '\\' : '/';
    const nameOf = (u) => `${String(u.id).slice(0, 8)}-${String(u.name).replace(/[\0-\x1f"\\/:*?<>|]/g, '_').slice(0, 120)}`;
    const bytes = files.reduce((n, u) => n + (u.size || 0), 0);
    const res = await this.sftp(host, [
      '-mkdir .mambabot', '-mkdir .mambabot/uploads',
      ...files.map((u) => `put "${String(u.path).replace(/"/g, '')}" ".mambabot/uploads/${nameOf(u)}"`),
    ], Math.max(60000, Math.ceil(bytes / (64 * 1024)) * 1000));
    if (res.code !== 0) {
      throw new Error(explainRemote(this.get(host)?.name || host, res.stderr, res.code) || `附件传到「${this.get(host)?.name || host}」失败`);
    }
    return new Map(files.map((u) => [u.id, [home, '.mambabot', 'uploads', nameOf(u)].join(sep)]));
  }

  sftp(host, commands, timeoutMs) {
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(this.cfg.sftpBin || 'sftp', [
          ...(this.cfg.sftpPrefixArgs || []), '-q', '-b', '-', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '--', host,
        ], { stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (err) {
        resolve({ code: -1, stderr: err.message });
        return;
      }
      let stderr = '';
      let done = false;
      const finish = (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, stderr }); } };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1); }, timeoutMs);
      child.stdout.resume();
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (c) => { if (stderr.length < 16384) stderr += c; });
      child.on('error', (e) => { stderr += e.message; finish(-1); });
      child.on('close', (code) => finish(code));
      child.stdin.on('error', () => {});
      child.stdin.end(`${commands.join('\n')}\n`);
    });
  }

  /** Which CLIs the computer offers (and whether it answers at all). Cached; `force` re-probes. */
  async probe(host, { force = false } = {}) {
    const h = this.get(host);
    if (!h) throw Object.assign(new Error('这台电脑没有接入'), { status: 404 });
    const st = this.status.get(host) || {};
    this.status.set(host, st);
    const fresh = st.at && Date.now() - st.at < (st.online ? STATUS_TTL_MS : OFFLINE_TTL_MS);
    if (!force && fresh) return this.view(h);
    if (st.probing) return st.probing.then(() => this.view(h));
    st.probing = (async () => {
      // The OS decides how the launcher is started; Windows (PowerShell) is tried first, as both
      // the owner's computers are Windows, then a POSIX shell.
      let res = null;
      for (const os of st.os ? [st.os] : ['windows', 'linux']) {
        res = await this.exec(host, os, { mode: 'probe', tools: REMOTE_TOOLS });
        if (res.info || res.offline) break;
      }
      st.at = Date.now();
      if (res.info) {
        st.online = true;
        st.error = '';
        st.os = PLATFORM_OS[res.info.platform] || 'linux';
        st.home = res.info.home;
        st.hostname = res.info.host;
        st.tools = res.info.tools || {};
        const tools = REMOTE_TOOLS.filter((t) => st.tools[t]);
        if (this.get(host) && tools.join() !== (this.get(host).tools || []).join()) {
          this.get(host).tools = tools;
          await this.save();
        }
      } else {
        st.online = false;
        st.error = res.error;
      }
    })().finally(() => { st.probing = null; this.onChange?.(); });
    await st.probing;
    return this.view(h);
  }

  /** One launcher call that prints a single JSON line (probe mode). */
  exec(host, os, spec) {
    return new Promise((resolve) => {
      let child;
      try {
        child = this.spawnImpl(this.sshBin, this.sshArgs(host, launcherCommand(os)), { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C.UTF-8' } });
      } catch (err) {
        resolve({ error: err.message, offline: true });
        return;
      }
      let out = '';
      let err = '';
      let done = false;
      const finish = (code, timedOut = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const line = out.split('\n').map((l) => l.trim()).find((l) => l.startsWith('{"mambabot"'));
        let info = null;
        try { info = line ? JSON.parse(line) : null; } catch { info = null; }
        const first = err.split('\n').map((s) => s.trim()).find((s) => s && !/post-quantum|store now|may need to be upgraded|openssh\.com\/pq|CLIXML|^<Objs/i.test(s)) || '';
        const offline = timedOut || code === 255 || code === -1;
        const noNode = !info && !offline && /node.*(not recognized|无法将|not found|找不到)/i.test(err);
        resolve({
          info, offline,
          error: info ? '' : timedOut ? '连接超时' : noNode ? '这台电脑上没有 node（需要 Node.js 才能远程启动 CLI）' : (first.slice(0, 200) || `连接失败（退出码 ${code}）`),
        });
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1, true); }, PROBE_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (out.length < 65536) out += c; });
      child.stderr.on('data', (c) => { if (err.length < 16384) err += c; });
      child.on('error', (e) => { err += e.message; finish(-1); });
      child.on('close', (code) => finish(code));
      child.stdin.on('error', () => {});
      child.stdin.end(specLine(spec));
    });
  }

  /** Online with this CLI installed (as of the last probe). */
  has(host, tool) {
    const st = this.status.get(host);
    return Boolean(this.get(host) && st?.online && st.tools?.[tool]);
  }

  osOf(host) {
    return this.status.get(host)?.os || null;
  }

  homeOf(host) {
    return this.status.get(host)?.home || null;
  }
}

/** A plain-language reason a remote run or check failed, from ssh's and the launcher's stderr. */
export function explainRemote(name, stderr = '', code = null) {
  const s = String(stderr || '');
  let m;
  if ((m = s.match(/MAMBABOT_NO_BIN (\S+)/))) return `「${name}」上没有找到 ${m[1]}（没有安装，或不在 PATH 里）。`;
  if ((m = s.match(/MAMBABOT_NO_CWD ([^\r\n]+)/))) return `「${name}」上没有这个目录：${m[1].trim()}。`;
  if ((m = s.match(/MAMBABOT_SPAWN ([^\r\n]+)/))) return `「${name}」上的 CLI 启动失败：${m[1].trim().slice(0, 160)}`;
  if (/node(\.exe)?['"]? *(is not recognized|: (command )?not found)|无法将[“"]?node/i.test(s)) return `「${name}」上没有 Node.js，无法远程启动 CLI。`;
  if (code === 255 || /^ssh: |connection (refused|closed|timed out|reset)|could not resolve|no route to host|network is unreachable|kex_exchange|banner exchange|permission denied \(/im.test(s)) {
    return `连不上「${name}」（离线、休眠或网络断开）。`;
  }
  return null;
}

class RemoteClaude {
  constructor(owner, host) {
    this.owner = owner;
    this.host = host;
    this.provider = 'claude';
    this.models = [];
    this.fetchedAt = null;
    this.defaultModel = 'default';
    this.availability = { state: 'unknown', message: '正在检查…', checkedAt: null };
    // Account, plan usage and the model list from that computer's own CLI (no model call).
    this.account = new AccountService({
      cfg: owner.cfg, log: owner.log, catalog: { update: (raw) => this.update(raw) },
      spawnImpl: owner.hosts.spawner(host, 'claude', { dropPrefix: owner.cfg.claudePrefixArgs || [], env: { NO_COLOR: '1' } }),
    });
  }

  update(raw) {
    const models = normalizeModels(raw);
    if (!models.length) return;
    this.models = models;
    this.fetchedAt = new Date().toISOString();
  }

  set(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    return this.availability;
  }

  async check() {
    const name = this.owner.nameOf(this.host);
    try {
      const d = await this.account.get({ force: true });
      if (!this.models.length) return this.set('error', `「${name}」上的 Claude Code 没有返回模型列表`);
      const a = d.account || {};
      if (!isClaudeAuthenticated(a)) return this.set('authentication_required', `「${name}」上的 Claude Code 还没有登录`);
      return this.set('ready', `「${name}」上的 Claude Code 可用`);
    } catch (err) {
      return this.set('error', explainRemote(name, err.message) || `「${name}」上的 Claude Code 检查失败：${err.message}`);
    }
  }

  get(opts) { return this.account.get(opts); }

  noteFailure() { return Promise.resolve(this.set('error', `「${this.owner.nameOf(this.host)}」上的 Claude Code 登录可能已失效`)); }
}

/**
 * The services on the owner's other computers: one per computer and CLI, keyed `claude@host` /
 * `codex@host` (the same text as the runtime id). Each knows its model list, account, plan usage
 * and whether it can take a reply now.
 */
export class RemoteServices {
  constructor({ cfg, log = console, hosts }) {
    this.cfg = cfg;
    this.log = log;
    this.hosts = hosts;
    this.services = new Map();
  }

  nameOf(host) { return this.hosts.get(host)?.name || host; }

  /** The runtimes on offer: every configured computer's CLIs as last seen. */
  entries() {
    return this.hosts.items.flatMap((h) => (h.tools || []).map((provider) => ({ key: `${provider}@${h.host}`, provider, host: h.host, name: h.name })));
  }

  service(key) {
    const at = String(key || '').indexOf('@');
    if (at < 0) return null;
    const provider = key.slice(0, at);
    const host = key.slice(at + 1);
    if (!REMOTE_TOOLS.includes(provider) || !this.hosts.get(host)) return null;
    let s = this.services.get(key);
    if (!s) {
      if (provider === 'claude') s = new RemoteClaude(this, host);
      else {
        s = new CodexService({
          ...this.cfg, codexEmail: '',
          codexSpawn: this.hosts.spawner(host, 'codex', { dropPrefix: this.cfg.codexPrefixArgs || [], env: { NO_COLOR: '1' } }),
          codexExplain: (stderr, code) => explainRemote(this.nameOf(host), stderr, code),
        });
        s.availability = { state: 'unknown', message: '正在检查…', checkedAt: null };
      }
      s.host = host;
      this.services.set(key, s);
    }
    return s;
  }

  forget(host) {
    for (const key of [...this.services.keys()]) if (key.endsWith(`@${host}`)) this.services.delete(key);
  }

  modelsFor(key) { return this.services.get(key)?.models || []; }

  fetchedAt(key) { return this.services.get(key)?.fetchedAt || null; }

  /**
   * Re-probes the computer (`force`) and checks the service: account, models, usage. A failure
   * noted from a reply holds for a few minutes unless the owner asks for the check (`manual`).
   */
  refresh(key, { force = false, manual = false } = {}) {
    const s = this.service(key);
    if (!s) return Promise.reject(new Error('这台电脑没有接入 MambaBot'));
    if (s.refreshing) return s.refreshing;
    if (manual) s.heldUntil = 0;
    const provider = key.slice(0, key.indexOf('@'));
    const name = this.nameOf(s.host);
    s.refreshing = (async () => {
      const st = await this.hosts.probe(s.host, { force });
      if (st.online === false) {
        s.availability = { state: 'offline', message: `「${name}」现在连不上${st.error ? `：${st.error}` : ''}`, checkedAt: new Date().toISOString() };
      } else if (!st.tools?.[provider]) {
        s.availability = { state: 'error', message: `「${name}」上没有安装 ${TOOL_NAME[provider]}`, checkedAt: new Date().toISOString() };
      } else if (!(s.heldUntil > Date.now())) {
        await s.check();
      }
      return s.availability;
    })().catch((err) => {
      s.availability = { state: 'error', message: err.message, checkedAt: new Date().toISOString() };
      return s.availability;
    }).finally(() => { s.refreshing = null; });
    return s.refreshing;
  }

  /** Before a reply: a service that is not ready and was last checked a while ago is checked again. */
  async ensure(key, maxAgeMs = 20 * 1000) {
    const s = this.service(key);
    if (!s) return null;
    const age = Date.now() - Date.parse(s.availability?.checkedAt || 0);
    if (s.refreshing) await s.refreshing;
    else if (s.availability?.state !== 'ready' && !(age < maxAgeMs)) await this.refresh(key, { force: true });
    return s.availability;
  }

  /**
   * Background re-checks of everything older than `maxAgeMs` (all of it at start-up); one that
   * could not take replies sooner, as a computer that was off may be back.
   */
  refreshStale(maxAgeMs = 10 * 60 * 1000, downAgeMs = 2 * 60 * 1000) {
    for (const e of this.entries()) {
      const s = this.service(e.key);
      if (!s || s.refreshing) continue;
      const age = Date.now() - Date.parse(s.availability?.checkedAt || 0);
      if (!(age < (s.availability?.state === 'ready' ? maxAgeMs : downAgeMs))) this.refresh(e.key).catch(() => {});
    }
  }

  /** A newly added (or re-probed) computer: its CLIs become runtimes, each checked once. */
  async refreshHost(host) {
    await this.hosts.probe(host, { force: true });
    await Promise.all(this.entries().filter((e) => e.host === host).map((e) => this.refresh(e.key, { manual: true })));
  }

  /** A reply on `key` failed: an account reason (see ACCOUNT_FAILURE) makes it unavailable for now. */
  noteFailure(key, reason) {
    const s = this.services.get(key);
    if (!s || !ACCOUNT_FAILURE.test(String(reason || ''))) return false;
    const provider = key.slice(0, key.indexOf('@'));
    const text = String(reason).replace(/\s+/g, ' ').trim().slice(0, 200);
    s.availability = { state: 'error', message: `「${this.nameOf(s.host)}」上的 ${TOOL_NAME[provider]} 暂不可用：${text}`, checkedAt: new Date().toISOString() };
    s.heldUntil = Date.now() + FAILURE_HOLD_MS;
    this.log.warn?.(`${key} 暂不可用：${text}`);
    return true;
  }
}
