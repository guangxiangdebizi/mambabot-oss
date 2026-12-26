// Signing in again to a Claude account from the page. `claude auth login` prints an address and waits
// for the code that Claude's page shows once the owner has agreed. The CLI keeps the login itself,
// here or on another computer: MambaBot passes the code on and stores nothing.
import { closeChildTree } from './proc.js';

const LOGIN_TTL_MS = 10 * 60 * 1000;
const OUTPUT_CAP = 16 * 1024;
// Only a complete address counts: output can arrive in pieces.
const SIGNIN_URL = /https:\/\/[^\s\x00-\x1f]+\/oauth\/authorize\?[^\s\x00-\x1f]+(?=[\s\x00-\x1f])/;
const ACTIVE = new Set(['starting', 'awaiting_code', 'verifying', 'committing']);
const HALF_CODE = '这串授权码不完整：要整串复制，中间的 # 和后面的部分也要。';
// A code that is not taken, as 2.1.352 and 2.1.358 word it. Other reasons are shown in the CLI's words.
const REFUSED = /status code 4\d\d|code wasn.t accepted/i;
const lastLine = (text) => text.split('\n').map((l) => l.trim()).filter(Boolean).pop()?.slice(0, 200) || '';

export class ClaudeLogin {
  /**
   * @param spawn       (runtime id, args) => the CLI's process on the computer of that account
   * @param onSignedIn  async (runtime id) => { email } as the CLI says after signing in
   */
  constructor({ spawn, onSignedIn, log = console, ttlMs = LOGIN_TTL_MS }) {
    Object.assign(this, { spawn, onSignedIn, log, ttlMs });
    this.state = { phase: 'idle' };
    this.child = null;
    this.timer = null;
  }

  view() {
    const { phase, runtime = null, url = null, email = null, message = '' } = this.state;
    return { phase, runtime, url, email, message };
  }

  /** `email`: who is signed in there now, filled in on Claude's page. */
  start(runtime, email = null) {
    if (ACTIVE.has(this.state.phase)) {
      if (this.state.runtime !== runtime) throw new Error('另一个账号正在登录，请先完成或取消');
      return this.view();
    }
    this.state = { phase: 'starting', runtime, was: email };
    let child;
    try {
      child = this.spawn(runtime, ['auth', 'login', '--claudeai', ...(email ? ['--email', email] : [])]);
    } catch (err) {
      this.log.warn('Claude 登录没能启动', err.message);
      this.state = { phase: 'failed', runtime, message: '没能启动登录，请检查 CLI 是否可用' };
      return this.view();
    }
    this.child = child;
    let out = '';
    child.stdin.on('error', () => {}); // the CLI may exit before a pasted code reaches it
    const onData = (chunk) => {
      if (this.child !== child) return;
      out = (out + chunk).slice(-OUTPUT_CAP);
      const url = out.match(SIGNIN_URL)?.[0];
      if (url && this.state.phase === 'starting') this.state = { ...this.state, phase: 'awaiting_code', url };
      if (this.state.phase === 'verifying' && /look like the full code/i.test(out)) {
        out = '';
        this.state = { ...this.state, phase: 'awaiting_code', message: HALF_CODE };
      }
    };
    let errors = '';
    child.stderr?.on('data', (chunk) => { errors = (errors + chunk).slice(-OUTPUT_CAP); });
    for (const stream of [child.stdout, child.stderr]) { stream?.setEncoding('utf8'); stream?.on('data', onData); }
    child.on('error', () => { if (this.child === child) this.#fail('登录进程出错，请检查 CLI'); });
    child.on('close', (code) => { if (this.child === child) this.#finish(code, lastLine(errors)); });
    this.timer = setTimeout(() => { if (this.child === child) this.#fail('登录超时，请重新开始'); }, this.ttlMs);
    this.timer.unref?.();
    return this.view();
  }

  /** What Claude's page shows after agreeing: `<code>#<state>`. */
  submitCode(code) {
    const value = typeof code === 'string' ? code.trim() : '';
    if (this.state.phase !== 'awaiting_code' || !this.child?.stdin.writable) throw new Error('现在没有等待授权码的登录，请重新开始');
    if (!value || value.length > 4096 || /\s/.test(value)) throw new Error('授权码格式不对');
    if (!value.includes('#')) throw new Error(HALF_CODE);
    this.state = { ...this.state, phase: 'verifying', message: '' };
    this.child.stdin.write(`${value}\n`);
    return this.view();
  }

  async cancel() {
    if (this.state.phase === 'committing') return this.view();
    await this.stop();
    this.state = { phase: 'idle' };
    return this.view();
  }

  /** @param said  the CLI's last line of error */
  async #finish(code, said) {
    clearTimeout(this.timer);
    this.child = null;
    const { runtime, was } = this.state;
    if (code !== 0) {
      this.state = { phase: 'failed', runtime, message: REFUSED.test(said) ? 'Claude 没有接受这串授权码：可能过期了，或者已经用过。请重新开始，用新的授权码。'
        : `登录没有完成，请重新开始。${said && `Claude Code 说：${said}`}` };
      this.log.warn(`Claude 登录没有完成 ${runtime} code=${code} ${said}`);
      return;
    }
    this.state = { phase: 'committing', runtime };
    try {
      const { email } = await this.onSignedIn(runtime);
      this.state = { phase: 'done', runtime, email,
        message: was && email && was !== email ? `已登录 ${email}。注意：之前是 ${was}，现在换成了另一个账号。` : `已重新登录${email ? ` ${email}` : ''}。` };
      this.log.info(`Claude 已重新登录 ${runtime}`);
    } catch (err) {
      this.state = { phase: 'failed', runtime, message: `登录之后没能读到账号：${err.message}` };
    }
  }

  async #fail(message) {
    const { runtime } = this.state;
    await this.stop();
    this.state = { phase: 'failed', runtime, message };
  }

  async stop() {
    clearTimeout(this.timer);
    const child = this.child;
    this.child = null;
    if (child) await closeChildTree(child, { graceMs: 1000 });
  }
}
