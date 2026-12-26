// A Claude login ends on a date that is fixed when it is made, however much it is used. From then on
// every reply and task on that account fails until somebody signs in again, so the owner hears of it
// five days before and one day before. The computer itself knows the date (account.js `signInEnds`):
// nothing is asked of Anthropic. A renewed login takes the notices back.
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { usagePlace } from './notify.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
export const WARN_DAYS = [5, 1];
const EVERY_MS = HOUR; // each login's own CLI is asked about once a day (account.js)
const FIRST_MS = 60 * 1000;
/** The same login, told twice. */
const SAME_MS = HOUR;

const when = (ms) => new Date(ms).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
const left = (ms) => (ms >= DAY ? `${Math.floor(ms / DAY)} 天` : `${Math.max(1, Math.floor(ms / HOUR))} 小时`);

export class SignInWatch {
  /**
   * @param logins  () => [{ id, name, near, ends }]: `ends({ again })` resolves to the date (ms) or null
   *   when it cannot be told; `near`: on this computer
   * @param tasks   (id) => how many scheduled tasks run on that account
   * @param onPage  the page the notice opens can renew the login, not only say how
   */
  constructor({ dataDir, logins, tasks = () => 0, onPage = false, notifications, log = console, now = () => Date.now() }) {
    Object.assign(this, { logins, tasks, onPage, notifications, log, now });
    this.file = join(dataDir, 'sign-ins.json');
    this.known = {}; // runtime id -> { ends, told: the last of WARN_DAYS announced, notices: their ids }
    this.running = null;
    this.timers = [];
  }

  async load() {
    const data = await readJson(this.file, {});
    this.known = data?.known && typeof data.known === 'object' ? data.known : {};
    return this;
  }

  start() {
    const run = () => this.check().catch((err) => this.log.warn('登录到期检查失败', err.message));
    this.timers.push(setTimeout(run, FIRST_MS), setInterval(run, EVERY_MS));
    for (const t of this.timers) t.unref?.();
    return this;
  }

  stop() {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
  }

  /** One round over every login. */
  check() {
    this.running ||= (async () => {
      const before = JSON.stringify(this.known);
      for (const login of this.logins()) await this.#look(login);
      if (JSON.stringify(this.known) !== before) await writeJsonAtomic(this.file, { known: this.known });
    })().finally(() => { this.running = null; });
    return this.running;
  }

  /** What is due to be said of a login that ends then: the last of WARN_DAYS reached, or nothing. */
  #due(ends, told) {
    const rest = ends - this.now();
    const days = rest > 0 && WARN_DAYS.findLast((d) => rest <= d * DAY);
    return days && !(told && told <= days) ? days : null;
  }

  async #look({ id, name, ends: ask }) {
    let ends = await ask().catch(() => null);
    if (!ends) return; // a computer that is off, a CLI that does not say
    const same = () => Math.abs(ends - this.known[id]?.ends) <= SAME_MS;
    // Before saying so: it may have been renewed since the CLI was asked.
    if (this.#due(ends, same() && this.known[id].told)) ends = await ask({ again: true }).catch(() => null) || ends;
    if (this.known[id] && !same()) {
      await this.notifications.withdraw(this.known[id].notices);
      delete this.known[id];
    }
    const state = this.known[id] = { told: null, notices: [], ...this.known[id], ends };
    const days = this.#due(ends, state.told);
    if (!days) return;
    state.told = days;
    const rest = left(ends - this.now());
    const n = this.tasks(id);
    const item = await this.notifications.dispatch({
      kind: 'sign_in_ends', severity: days > 1 ? 'normal' : 'high', open: usagePlace(id),
      title: `${name} 的登录 ${when(ends)} 到期`,
      body: `还有 ${rest}，点开${this.onPage ? '就能' : '看怎么'}重新登录。到期后，用它的对话${n ? `和 ${n} 个定时任务` : ''}都会失败。`,
    });
    state.notices.push(item.id);
    this.log.info(`登录到期提醒 ${id} 还有 ${rest}`);
  }

  /** The date for the page (ms or null), without waiting for another computer. */
  async endsOf(id) {
    const login = this.logins().find((l) => l.id === id);
    return (login?.near && await login.ends().catch(() => null)) || this.known[id]?.ends || null;
  }
}
