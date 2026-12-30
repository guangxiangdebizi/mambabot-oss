// Antigravity accounts on this host are discovered, not configured. An account IS a profile
// directory holding the CLI's own sign-in (its files and forms: antigravity-credentials.js):
//   - the primary profile (AW_GEMINI_DIR): runtime `gemini`, account id null, so chats, tasks and
//     the saved check state from before multi-account keep working unchanged;
//   - any profile listed in AW_GEMINI_ACCOUNTS (kept for existing installs);
//   - every profile under the managed root (cfg.geminiProfilesDir, `<AW_GEMINI_DIR>-profiles/*`), which the in-app
//     sign-in below creates. Adding or switching an account needs no env edit and no restart.
// The sign-in runs `agy login --no-browser` in a fresh profile: the owner opens the printed Google
// URL, signs in, and pastes back the code (or the whole callback URL) shown by Google's page.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { CREDENTIAL_DIR, foreignCredentials, readCredentials, renewCredentials } from './antigravity-credentials.js';
import { buildGeminiEnv, detectGeminiFlavor, ensureShadowHome } from './gemini-protocol.js';
import { closeChildTree, managedSpawnOptions } from './proc.js';

const LOGIN_TTL_MS = 10 * 60 * 1000;
const OUTPUT_CAP = 16 * 1024;
// Only a complete URL counts: output can arrive in pieces, so the URL must be followed by whitespace.
const SIGNIN_URL = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
const ACTIVE = new Set(['starting', 'awaiting_code', 'verifying', 'committing']);

export const profilesRoot = (cfg) => resolve(cfg.geminiProfilesDir || `${resolve(cfg.geminiDir)}-profiles`);
const inside = (dir, root) => resolve(dir).startsWith(root + sep);

/** Profiles under the managed root that hold a sign-in, oldest name first. */
export async function scanProfiles(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => join(root, d.name));
  const signed = await Promise.all(dirs.map(async (d) => ((await readCredentials(d)).signedIn ? d : null)));
  return signed.filter(Boolean).sort();
}

/** The primary profile (id null) first, then AW_GEMINI_ACCOUNTS entries other than it. */
export function baseAccounts(cfg, envAccounts = []) {
  const primaryDir = resolve(cfg.geminiDir);
  const list = [{ id: null, name: 'Google AI', dir: primaryDir, primary: true }];
  for (const a of envAccounts) {
    const dir = resolve(a.dir);
    // A name given in AW_GEMINI_ACCOUNTS is kept, also for the primary profile.
    if (dir === primaryDir) Object.assign(list[0], { name: a.name, named: true });
    else if (!list.some((x) => x.dir === dir)) list.push({ id: a.id || dir, name: a.name, dir, named: true });
  }
  return list;
}

/** Short label for an account in the picker: its configured name, else the mailbox name. */
export const accountLabel = (account, email) => (account.named || !email ? account.name : email.split('@')[0]);

/* ---------- what the owner is told; never a code or a token ---------- */

const UNRECOGNISED = 'Google 登录已经通过，但 MambaBot 认不出 CLI 存下的凭据，可能是 CLI 换了新格式。重新获取授权码解决不了，请先更新 MambaBot。';
const NOT_SAVED = 'Google 登录已经通过，但账号没能保存到服务器，请检查磁盘空间和目录权限后重试。';
const cliFailure = (out) => (/invalid authorization code/i.test(out)
  ? '登录没有完成：授权码不对或已经过期（invalid authorization code），请重新开始'
  : '登录没有完成：Antigravity CLI 报告登录失败，请重新开始');
const named = (files) => files.map((f) => `${f.name}（${f.email || '认不出是哪个账号'}）`).join('、');

/** For a profile whose credential files name different accounts (`files` of readCredentials). */
export const conflictNotice = (dir, files) => `这里有两份登录凭据，写着不同的 Google 账号：${named(files)}。`
  + `无法确定 CLI 用的是哪一份，MambaBot 没有改动它们。请在 ${join(dir, CREDENTIAL_DIR)} 里移走不要的那份，再重新登录。`;

/** Why the account `email` in `dir` cannot be renewed: a credential file there is not clearly its own. '' when it can. */
export async function renewalObstacle(dir, email) {
  const foreign = await foreignCredentials(dir, email);
  return foreign.length ? `原账号没有更改：${join(dir, CREDENTIAL_DIR)} 里的 ${named(foreign)} 和 ${email} 对不上，`
    + '重新登录会覆盖它。请先移走它，再重新登录。' : '';
}

/** A re-login never adopts a new profile. Both identities are checked again at the commit boundary. */
async function renewProfile(dir, { dir: home, email, service: svc }) {
  await Promise.allSettled([svc.checking, svc.probing, svc.usageProbing]);
  const outcome = await renewCredentials(dir, home, email);
  if (outcome !== 'done') {
    return { phase: 'failed', outcome, message: outcome === 'unrecognised' ? `${UNRECOGNISED}原账号没有更改。`
      : outcome === 'other_account' ? `这次登录的不是 ${email}，原账号没有更改。请用原邮箱重新登录。`
        : await renewalObstacle(home, email) };
  }
  svc.signedInAt = Date.now();
  await svc.readAccount();
  await Promise.allSettled([svc.refresh(), svc.check({ force: true })]);
  return { phase: 'done', email, message: '原账号已重新授权。' + svc.availability.message };
}

/**
 * One in-app sign-in at a time. `onSignedIn(dir)` adopts the new profile and resolves to
 * `{ email }` or `{ duplicate: email }`; a duplicate's profile is removed again.
 */
export class GeminiLogin {
  constructor(cfg, { onSignedIn, log = console, ttlMs = LOGIN_TTL_MS } = {}) {
    this.cfg = cfg;
    this.onSignedIn = onSignedIn;
    this.log = log;
    this.ttlMs = ttlMs;
    this.state = { phase: 'idle' };
    this.child = null;
    this.dir = null;
    this.timer = null;
  }

  supported() { return Boolean(this.cfg.geminiBin) && detectGeminiFlavor(this.cfg) === 'agy'; }

  view() {
    const { phase, url = null, email = null, message = '' } = this.state;
    return { supported: this.supported(), phase, url, email, message };
  }

  async start(target = null) {
    if (!this.supported()) throw new Error('这台服务器上的 Google AI 不是 Antigravity CLI，不能在网页里登录');
    if (ACTIVE.has(this.state.phase)) {
      if (this.target?.service !== target?.service) throw new Error('另一个账号正在登录，请先完成或取消');
      return this.view();
    }
    this.target = target;
    this.state = { phase: 'starting' }; // claimed before any await: a second start reuses this one
    const root = profilesRoot(this.cfg);
    // Hidden directories cannot be discovered by the background profile scanner.
    const dir = join(root, `${target ? '.renew' : 'p'}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`);
    const start = this.state;
    let out = '';
    let child;
    try {
      await mkdir(root, { recursive: true, mode: 0o700 });
      await mkdir(dir, { mode: 0o700 });
      const shadow = await ensureShadowHome(dir);
      if (this.state !== start) { await this.removeDir(dir); return this.view(); }
      this.dir = dir;
      const env = buildGeminiEnv(this.cfg, { HOME: shadow.home, USERPROFILE: shadow.home, XDG_CONFIG_HOME: shadow.xdgConfig, XDG_CACHE_HOME: shadow.xdgCache });
      const args = [...(this.cfg.geminiPrefixArgs || []), 'login', '--no-browser'];
      child = spawn(this.cfg.geminiBin, args, managedSpawnOptions({ cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }));
    } catch {
      if (this.state === start) await this.fail('没能启动登录，请检查 CLI 是否可用');
      if (this.dir !== dir) await this.removeDir(dir);
      return this.view();
    }
    this.child = child;
    child.stdin.on('error', () => {}); // the CLI may exit before a pasted code reaches it
    const onData = (buf) => {
      out = (out + buf.toString()).slice(-OUTPUT_CAP);
      const url = out.match(SIGNIN_URL)?.[0];
      if (url && this.state.phase === 'starting') this.state = { phase: 'awaiting_code', url };
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', () => { if (this.child === child) this.fail('登录进程出错，请检查 CLI'); });
    child.on('close', (code) => { if (this.child === child) this.finish(code, out); });
    this.timer = setTimeout(() => { if (this.child === child) this.fail('登录超时，请重新开始'); }, this.ttlMs);
    this.timer.unref?.();
    return this.view();
  }

  /** The code from Google's page, or the whole callback URL. */
  submitCode(code) {
    const value = typeof code === 'string' ? code.trim() : '';
    if (this.state.phase !== 'awaiting_code' || !this.child) throw new Error('现在没有等待授权码的登录');
    if (!value || value.length > 4096 || /[\r\n]/.test(value)) throw new Error('授权码格式不对');
    if (!this.child.stdin.writable) throw new Error('登录进程已经结束，请重新开始');
    this.state = { ...this.state, phase: 'verifying' };
    this.child.stdin.write(`${value}\n`);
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
    // The profile is handed over here: a cancel from now on must not remove a signed-in account.
    const dir = this.dir;
    this.dir = null;
    this.child = null;
    clearTimeout(this.timer);
    this.state = { phase: 'committing' };
    let result = { phase: 'failed', message: cliFailure(out) };
    if (code === 0 && dir) {
      try {
        result = this.target ? await renewProfile(dir, this.target) : await this.addProfile(dir);
        if (result.outcome === 'unrecognised') await this.reportUnrecognised(dir);
      } catch (err) {
        this.log.warn?.('Antigravity 登录已通过，但账号没能保存', err.code || err.name); // never the message: it may quote a file
        result = { phase: 'failed', message: NOT_SAVED };
      }
    }
    if (dir && !result.keep) await this.removeDir(dir);
    this.state = result;
  }

  /** `keep`: the profile stays, it is the new account's. */
  async addProfile(dir) {
    const { signedIn, conflict } = await readCredentials(dir);
    if (!signedIn || conflict) return { phase: 'failed', outcome: 'unrecognised', message: UNRECOGNISED };
    const res = await this.onSignedIn(dir);
    if (res?.duplicate) return { phase: 'done', email: res.duplicate, message: '这个 Google 账号已经在列表里了，可以直接选它' };
    return { phase: 'done', email: res?.email || null, message: '', keep: true };
  }

  /** The names (never the contents) of what the CLI left behind, for whoever adds the next form. */
  async reportUnrecognised(dir) {
    const names = await readdir(join(dir, CREDENTIAL_DIR)).catch(() => []);
    this.log.warn?.('Antigravity CLI 登录成功，但凭据格式无法识别，目录里有', names.join(', ') || '（没有文件）');
  }

  async fail(message) {
    await this.stop();
    this.state = { phase: 'failed', message };
  }

  async stop() {
    clearTimeout(this.timer);
    const child = this.child;
    this.child = null;
    if (child) await closeChildTree(child, { graceMs: 1000 });
    if (this.dir) await this.removeDir(this.dir);
    this.dir = null;
  }

  /** Only ever removes a profile this flow created under the managed root. */
  async removeDir(dir) {
    if (inside(dir, profilesRoot(this.cfg))) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
