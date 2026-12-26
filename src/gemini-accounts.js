// Antigravity accounts on this host are discovered, not configured. An account IS a profile
// directory holding the CLI's own sign-in (antigravity-cli/antigravity-oauth-token):
//   - the primary profile (AW_GEMINI_DIR): runtime `gemini`, account id null, so chats, tasks and
//     the saved check state from before multi-account keep working unchanged;
//   - any profile listed in AW_GEMINI_ACCOUNTS (kept for existing installs);
//   - every profile under the managed root (cfg.geminiProfilesDir, `<AW_GEMINI_DIR>-profiles/*`), which the in-app
//     sign-in below creates. Adding or switching an account needs no env edit and no restart.
// The sign-in runs `agy login --no-browser` in a fresh profile: the owner opens the printed Google
// URL, signs in, and pastes back the code (or the whole callback URL) shown by Google's page.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { buildGeminiEnv, detectGeminiFlavor, ensureShadowHome } from './gemini-protocol.js';
import { closeChildTree, managedSpawnOptions } from './proc.js';
import { readJson, writeJsonAtomic } from './fsutil.js';

export const TOKEN_REL = ['antigravity-cli', 'antigravity-oauth-token'];
const LOGIN_TTL_MS = 10 * 60 * 1000;
const OUTPUT_CAP = 16 * 1024;
// Only a complete URL counts: output can arrive in pieces, so the URL must be followed by whitespace.
const SIGNIN_URL = /https:\/\/accounts\.google\.com\/\S+(?=\s)/;
const ACTIVE = new Set(['starting', 'awaiting_code', 'verifying', 'committing']);

export const profilesRoot = (cfg) => resolve(cfg.geminiProfilesDir || `${resolve(cfg.geminiDir)}-profiles`);
const hasToken = (dir) => stat(join(dir, ...TOKEN_REL)).then((s) => s.isFile(), () => false);
const inside = (dir, root) => resolve(dir).startsWith(root + sep);

/** Profiles under the managed root that hold a sign-in, oldest name first. */
export async function scanProfiles(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const dirs = entries.filter((d) => d.isDirectory() && !d.name.startsWith('.')).map((d) => join(root, d.name));
  const signed = await Promise.all(dirs.map(async (d) => ((await hasToken(d)) ? d : null)));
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

/** A re-login never adopts a new profile. Recheck both identities at the commit boundary. */
async function renewProfile(dir, target) {
  const path = join(target.dir, ...TOKEN_REL);
  const svc = target.service;
  await Promise.allSettled([svc.checking, svc.probing, svc.usageProbing]);
  const [original, replacement] = await Promise.all([readJson(path), readJson(join(dir, ...TOKEN_REL))]);
  const matches = (record) => typeof record?.id_token_email === 'string'
    && record.id_token_email.toLowerCase() === target.email.toLowerCase();
  if (!matches(original) || !matches(replacement) || !(replacement.refresh_token || replacement.access_token)) {
    return { phase: 'failed', message: '登录身份不匹配或授权不完整，原账号未更改。请使用原邮箱重新登录。' };
  }
  await writeJsonAtomic(path, replacement);
  svc.signedInAt = Date.now();
  await Promise.allSettled([svc.refresh(), svc.check({ force: true })]);
  return { phase: 'done', email: target.email, message: '原账号已重新授权。' + svc.availability.message };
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
    if (code === 0 && dir && (await hasToken(dir))) {
      try {
        if (this.target) {
          const result = await renewProfile(dir, this.target);
          await this.removeDir(dir);
          this.state = result;
          return;
        }
        const res = await this.onSignedIn(dir);
        if (res?.duplicate) {
          await this.removeDir(dir);
          this.state = { phase: 'done', email: res.duplicate, message: '这个 Google 账号已经在列表里了，可以直接选它' };
        } else {
          this.state = { phase: 'done', email: res?.email || null, message: '' };
        }
        return;
      } catch {
        this.log.warn?.('Antigravity 账号载入失败');
      }
    }
    if (dir) await this.removeDir(dir);
    const reason = /invalid authorization code/i.test(out) ? 'invalid authorization code' : '';
    this.state = { phase: 'failed', message: reason ? `登录没有完成：${reason}` : '登录没有完成，请重新开始' };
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
