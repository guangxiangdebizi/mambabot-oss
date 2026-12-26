// Codex accounts & ChatGPT Team workspaces on this host are discovered, not hard-coded.
// Each account/workspace IS a CODEX_HOME directory holding Codex's own sign-in (`auth.json`):
//   - the primary profile (AW_CODEX_HOME): runtime `codex`, account id null, so chats, tasks and
//     the saved check state from before multi-account keep working unchanged;
//   - any profile listed in AW_CODEX_ACCOUNTS (`Name|/path,Other|/path2`);
//   - every profile under the managed root (cfg.codexProfilesDir, `<AW_CODEX_HOME>-profiles/*`),
//     which the in-app sign-in below creates. Adding, switching or removing a workspace needs no
//     env edit and no restart.
//
// Why standard browser OAuth (`codex login`, NOT `--device-auth`): ChatGPT Team workspaces
// may restrict device-code auth. `codex login` listens on loopback (127.0.0.1:1455) and
// prints an OpenAI OAuth URL; the owner picks a Team workspace in any browser, copies the
// resulting `http://127.0.0.1:1455/auth/callback?code=...&state=...` URL back into MambaBot,
// and MambaBot replays the query strictly to the child process's loopback callback port.
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { closeChildTree, managedSpawnOptions, sanitizeChildEnv } from './proc.js';
import { readJson, writeJsonAtomic } from './fsutil.js';

export const AUTH_FILE = 'auth.json';
const LOGIN_TTL_MS = 10 * 60 * 1000;
const CALLBACK_TIMEOUT_MS = 20 * 1000;
const OUTPUT_CAP = 16 * 1024;
// Only a complete URL counts: output can arrive in pieces, so the URL must be followed by whitespace.
const SIGNIN_URL = /https:\/\/auth\.openai\.com\/oauth\/authorize\S+(?=\s)/;
const ACTIVE = new Set(['starting', 'awaiting_code', 'verifying', 'committing']);
const DROP_ENV = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL'];

export const codexProfilesRoot = (cfg) => resolve(cfg.codexProfilesDir || `${resolve(cfg.codexHome)}-profiles`);
const hasAuthFile = (dir) => stat(join(dir, AUTH_FILE)).then((s) => s.isFile(), () => false);
export const insideCodexProfiles = (dir, root) => resolve(dir).startsWith(root + sep);

function decodeJwtPayload(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(pad, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/** Reads non-secret identity metadata from `<dir>/auth.json` without spawning the CLI. */
export async function readCodexAuthMeta(dir) {
  if (!dir) return { hasAuth: false, accountId: '', email: '', plan: '', workspaceName: '' };
  const raw = await readJson(join(dir, AUTH_FILE), null).catch(() => null);
  if (!raw || typeof raw !== 'object') return { hasAuth: false, accountId: '', email: '', plan: '', workspaceName: '' };
  const toks = raw.tokens && typeof raw.tokens === 'object' ? raw.tokens : {};
  const idClaims = decodeJwtPayload(toks.id_token);
  const accClaims = decodeJwtPayload(toks.access_token);
  const authClaim = idClaims?.['https://api.openai.com/auth'] || accClaims?.['https://api.openai.com/auth'] || {};
  const profileClaim = accClaims?.['https://api.openai.com/profile'] || {};
  const accountId = String(toks.account_id || authClaim.chatgpt_account_id || raw.account_id || '').trim();
  const email = String(idClaims?.email || profileClaim.email || raw.email || '').trim();
  const plan = String(authClaim.chatgpt_plan_type || raw.plan || '').trim();
  const workspaceName = String(raw.workspace_name || raw.workspaceName || '').trim();
  const hasAuth = Boolean(toks.access_token || toks.refresh_token || raw.OPENAI_API_KEY || raw.access_token || raw.refresh_token || accountId || email);
  return { hasAuth, accountId, email, plan, workspaceName };
}

/** Unique identity of a Codex profile: workspace `accountId` first so one email can hold N Team spaces. */
export function codexIdentity(meta) {
  if (!meta) return '';
  if (meta.accountId) return `acct:${meta.accountId}`;
  if (meta.workspaceName && meta.email) return `ws:${meta.email.toLowerCase()}:${meta.workspaceName}`;
  if (meta.email) return `email:${meta.email.toLowerCase()}`;
  return '';
}

/** Managed profiles holding an `auth.json`, oldest name first. Hidden directories are ignored. */
export async function scanCodexProfiles(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => join(root, d.name));
  const signed = await Promise.all(dirs.map(async (d) => ((await hasAuthFile(d)) ? d : null)));
  return signed.filter(Boolean).sort();
}

/** The primary profile (id null) first, then AW_CODEX_ACCOUNTS entries other than it. */
export function baseCodexAccounts(cfg, envAccounts = []) {
  const primaryDir = resolve(cfg.codexHome);
  const list = [{ id: null, name: cfg.codexProvider || 'ChatGPT', dir: primaryDir, primary: true }];
  for (const a of envAccounts) {
    const dir = resolve(a.dir);
    if (dir === primaryDir) Object.assign(list[0], { name: a.name, named: true });
    else if (!list.some((x) => x.dir === dir)) list.push({ id: a.id || dir, name: a.name, dir, named: true });
  }
  return list;
}

/** Short label in the picker: explicit configured name, else Team workspaceName, else mailbox name. */
export function codexAccountLabel(account, meta = null) {
  if (account.named) return account.name;
  if (meta?.workspaceName) return meta.workspaceName;
  if (meta?.email) return meta.email.split('@')[0];
  return account.name;
}

/** Extracts the loopback callback port and expected OAuth state from the URL printed by `codex login`. */
export function parseCodexLoginUrl(urlStr) {
  let u;
  try { u = new URL(urlStr); } catch { return null; }
  if (u.origin !== 'https://auth.openai.com' || u.pathname !== '/oauth/authorize' || !u.searchParams.get('state')) return null;
  const redirectRaw = u.searchParams.get('redirect_uri') || '';
  let ru;
  try { ru = new URL(redirectRaw); } catch { return null; }
  if (ru.protocol !== 'http:' || (ru.hostname !== '127.0.0.1' && ru.hostname !== 'localhost') || ru.pathname !== '/auth/callback') return null;
  const port = Number(ru.port || 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { url: urlStr, port, state: u.searchParams.get('state') || '' };
}

// Only forward the parameters of this CLI's callback, never a pasted destination.
export function buildCodexCallbackQuery(rawInput, expectedState, port = 1455) {
  const value = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!value || value.length > 4096 || /[\r\n]/.test(value)) throw new Error('回调网址格式不对');
  let parsed;
  try { parsed = new URL(value); } catch { throw new Error('请复制地址栏完整回调网址'); }
  if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(parsed.hostname)
      || Number(parsed.port || 80) !== port || parsed.pathname !== '/auth/callback'
      || parsed.username || parsed.password || parsed.hash) throw new Error('回调网址与本次登录地址不匹配');
  const params = parsed.searchParams;
  if (!expectedState || params.getAll('state').length !== 1 || params.get('state') !== expectedState) {
    throw new Error('回调网址与本次登录会话不匹配，请使用刚刚打开的登录链接');
  }
  if (params.has('error')) throw new Error('OpenAI 授权未通过，请重新开始');
  const code = params.get('code')?.trim();
  if (!code || params.getAll('code').length !== 1) throw new Error('回调网址缺少唯一的 code 参数，请复制跳转后的完整网址');
  const out = new URLSearchParams();
  out.set('code', code);
  out.set('state', expectedState);
  for (const k of ['scope', 'iss']) {
    const v = params.get(k);
    if (v) out.set(k, v);
  }
  return out.toString();
}

function requestLoopback(port, path) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.get({
      host: '127.0.0.1', agent: false,
      port,
      path,
      timeout: CALLBACK_TIMEOUT_MS,
    }, (res) => {
      res.resume();
      res.on('error', rejectReq);
      res.on('end', () => resolveReq({ status: res.statusCode || 0, location: res.headers.location }));
    });
    req.on('timeout', () => { req.destroy(new Error('回调超时，请重新开始')); });
    req.on('error', rejectReq);
  });
}

async function replayLoopbackCallback(port, query) {
  const { status, location } = await requestLoopback(port, `/auth/callback?${query}`);
  // Codex can redirect to a hosted page and exit, or wait for a local /success
  // request before exiting. Never forward the Location URL or its query.
  if (status !== 302 || !location) return status;
  const origin = `http://127.0.0.1:${port}`;
  const target = URL.parse(location, origin);
  if (target?.origin !== origin || target.pathname !== '/success' || target.username || target.password) return status;
  return (await requestLoopback(port, '/success')).status;
}

/** A re-login never adopts a new profile; rechecks workspace identity at commit boundary. */
async function renewCodexProfile(dir, target) {
  const path = join(target.dir, AUTH_FILE);
  const svc = target.service;
  await Promise.allSettled([svc.checking, svc.probing]);
  const [original, replacement, rawReplacement] = await Promise.all([
    readCodexAuthMeta(target.dir),
    readCodexAuthMeta(dir),
    readJson(join(dir, AUTH_FILE), null),
  ]);
  if (!replacement.hasAuth || !rawReplacement?.tokens?.access_token) {
    return { phase: 'failed', message: '登录凭据不完整，原账号未更改。请重新登录。' };
  }
  const wantId = target.accountId || original.accountId;
  const wantEmail = (target.email || original.email || '').toLowerCase();
  const idMismatch = Boolean(wantId && (replacement.accountId !== wantId || (original.accountId && original.accountId !== wantId)));
  const emailMismatch = Boolean(wantEmail && (replacement.email.toLowerCase() !== wantEmail
    || (original.email && original.email.toLowerCase() !== wantEmail)));
  if (!wantId || idMismatch || emailMismatch) {
    return { phase: 'failed', message: '选中的空间或邮箱与原账号不一致，原账号未更改。请选中原空间重新登录。' };
  }
  await writeJsonAtomic(path, rawReplacement);
  svc.signedInAt = Date.now();
  await svc.readAccount();
  await svc.check({ force: true }).catch(() => {});
  const label = svc.workspaceName || svc.email || target.email || '原空间';
  return { phase: 'done', email: svc.email || target.email || null, workspaceName: svc.workspaceName || null, message: `已重新授权 ${label}。${svc.availability.message}` };
}

/**
 * One in-app Codex OAuth sign-in at a time. `onSignedIn(dir)` adopts the new profile and resolves
 * to `{ email, workspaceName, label }` or `{ duplicate, label }` when that workspace is already listed.
 */
export class CodexLogin {
  constructor(cfg, { onSignedIn, log = console, ttlMs = LOGIN_TTL_MS } = {}) {
    this.cfg = cfg;
    this.onSignedIn = onSignedIn;
    this.log = log;
    this.ttlMs = ttlMs;
    this.state = { phase: 'idle' };
    this.child = null;
    this.dir = null;
    this.timer = null;
    this.target = null;
    this.callbackPort = null;
    this.expectedState = '';
  }

  supported() { return Boolean(this.cfg.codexBin) && !this.cfg.codexProvider; }

  view() {
    const { phase, url = null, email = null, workspaceName = null, label = null, message = '' } = this.state;
    return { supported: this.supported(), phase, url, email, workspaceName, label, message };
  }

  async start(target = null) {
    if (!this.supported()) throw new Error('当前 Codex 配置不支持网页添加 ChatGPT 空间');
    if (ACTIVE.has(this.state.phase)) {
      if (this.target?.service !== target?.service) throw new Error('另一个 Codex 空间正在登录，请先完成或取消');
      return this.view();
    }
    this.target = target;
    this.callbackPort = null;
    this.expectedState = '';
    this.state = { phase: 'starting' };
    const root = codexProfilesRoot(this.cfg);
    const dir = join(root, `${target ? '.renew' : 'p'}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
    const start = this.state;
    let out = '';
    let child;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      if (this.state !== start) { await this.removeDir(dir); return this.view(); }
      this.dir = dir;
      const env = sanitizeChildEnv(process.env, { CODEX_HOME: dir, NO_COLOR: '1', BROWSER: '/bin/true' });
      for (const k of DROP_ENV) delete env[k];
      const args = [...(this.cfg.codexPrefixArgs || []), '-c', 'cli_auth_credentials_store="file"', 'login'];
      child = spawn(this.cfg.codexBin, args, managedSpawnOptions({ cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }));
    } catch {
      if (this.state === start) await this.fail('没能启动 Codex 登录，请检查 CLI 是否可用');
      return this.view();
    }
    this.child = child;
    const onData = (buf) => {
      out = (out + buf.toString()).slice(-OUTPUT_CAP);
      if (this.child !== child || this.state.phase !== 'starting') return;
      const rawUrl = out.match(SIGNIN_URL)?.[0];
      if (!rawUrl) return;
      const parsed = parseCodexLoginUrl(rawUrl);
      if (!parsed) return;
      this.callbackPort = parsed.port;
      this.expectedState = parsed.state;
      this.state = { phase: 'awaiting_code', url: parsed.url };
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', () => { if (this.child === child) this.fail('Codex 登录进程出错，请检查 CLI'); });
    child.on('close', (code) => {
      if (this.child !== child) return;
      this.finish(code, out).finally(() => {
        if (this.target === target) this.target = null;
      });
    });
    this.timer = setTimeout(() => { if (this.child === child) this.fail('登录超时，请重新开始'); }, this.ttlMs);
    this.timer.unref?.();
    return this.view();
  }

  /** Accepts the pasted `http://127.0.0.1:1455/auth/callback?...` URL and replays it to loopback. */
  async submitCallback(rawUrl) {
    if (this.state.phase !== 'awaiting_code' || !this.child || !this.callbackPort) {
      throw new Error('现在没有等待回调的 Codex 登录');
    }
    const query = buildCodexCallbackQuery(rawUrl, this.expectedState, this.callbackPort);
    const port = this.callbackPort;
    const child = this.child;
    this.state = { ...this.state, phase: 'verifying' };
    try {
      const status = await replayLoopbackCallback(port, query);
      if (status >= 400 && this.child === child) {
        await this.fail('回调未通过验证（可能已过期或授权码无效），请重新开始');
      }
    } catch (err) {
      if (this.child === child && this.state.phase === 'verifying') {
        await this.fail(`无法送达本地登录回调：${err.message}`);
      }
    }
    return this.view();
  }

  async cancel() {
    if (this.state.phase === 'committing') return this.view();
    if (!ACTIVE.has(this.state.phase)) { this.state = { phase: 'idle' }; return this.view(); }
    await this.stop();
    this.state = { phase: 'idle' };
    return this.view();
  }

  async finish(code, out) {
    const dir = this.dir;
    const target = this.target;
    this.callbackPort = null;
    this.expectedState = '';
    this.dir = null;
    this.child = null;
    clearTimeout(this.timer);
    this.state = { phase: 'committing' };
    if (code === 0 && dir && (await hasAuthFile(dir))) {
      try {
        if (target) {
          const result = await renewCodexProfile(dir, target);
          await this.removeDir(dir);
          this.state = result;
          return;
        }
        const res = await this.onSignedIn(dir);
        if (res?.duplicate) {
          await this.removeDir(dir);
          this.state = {
            phase: 'done', email: res.email || null, workspaceName: res.workspaceName || null, label: res.label || null,
            message: `空间「${res.label || res.duplicate}」已经在列表里了，可以直接选它`,
          };
        } else {
          this.state = {
            phase: 'done', email: res?.email || null, workspaceName: res?.workspaceName || null, label: res?.label || null,
            message: '',
          };
        }
        return;
      } catch (err) {
        this.log.warn?.('Codex 空间载入失败', err?.message || '');
      }
    }
    if (dir) await this.removeDir(dir);
    const portBusy = /address already in use|EADDRINUSE/i.test(out);
    const msg = portBusy ? '本地 1455 登录回调端口已被占用，请先关闭其他正在登录的 Codex 进程后重试' : '登录没有完成，请重新开始';
    this.state = { phase: 'failed', message: msg };
  }

  async fail(message) {
    await this.stop();
    this.state = { phase: 'failed', message };
  }

  async stop() {
    clearTimeout(this.timer);
    this.target = null;
    this.callbackPort = null;
    this.expectedState = '';
    const child = this.child;
    const dir = this.dir;
    this.child = null;
    this.dir = null;
    if (child) await closeChildTree(child, { graceMs: 1000 });
    if (dir) await this.removeDir(dir);
  }

  /** Only ever removes a profile this flow created under the managed root. */
  async removeDir(dir) {
    if (insideCodexProfiles(dir, codexProfilesRoot(this.cfg))) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
