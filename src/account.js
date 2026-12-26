import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { claudeEnv, isClaudeAuthenticated } from './claude-accounts.js';
import { readJson } from './fsutil.js';
import { normalizeVendorCommands, semverGte } from './vendor-caps.js';

// Who is signed in to a Claude CLI, its models and slash commands (`initialize` on its control
// channel, which asks nobody), and, as a call of its own, how much of the plan is used
// (`get_usage`, which asks Anthropic: plan-usage.js decides when). No model call is made.

const PROBE_TIMEOUT_MS = 25000;
const FRESH_MS = 10 * 60 * 1000;
const MIN_FORCE_GAP_MS = 10 * 1000;
const STATUS_EVERY_MS = 24 * 60 * 60 * 1000;
// An older CLI takes `auth` for a question and answers it. A pasted code is taken since the second.
const HAS_AUTH_STATUS = '2.1.41';
const HAS_AUTH_CODE = '2.1.126';

/** Epoch seconds as the services give them. */
export const isoOfSec = (sec) => { const d = new Date(Number.isFinite(sec) ? sec * 1000 : NaN); return Number.isNaN(d.getTime()) ? null : d.toISOString(); };
const isoOrNull = (v) => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null);
// `scope` used to be a plain string; newer CLIs send { model: { display_name }, surface: { display_name } }.
const scopeLabel = (s) => {
  if (!s) return null;
  if (typeof s !== 'object') return String(s);
  const parts = [s.model, s.surface].map((x) => (x && typeof x === 'object' ? x.display_name || x.id : x)).filter(Boolean);
  return parts.length ? parts.map(String).join(' · ') : null;
};
const pct = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.min(100, Math.round(Number(v)))) : null);
/** What limit-reset.js needs to know of a window: how long it is and which models it counts. */
const windowOf = (group, model = null) => ({
  ...({ session: { windowMins: 5 * 60 }, weekly: { windowMins: 7 * 24 * 60 } }[group]), ...(model ? { models: [String(model)] } : {}),
});

/** The windows a reply's `rate_limit_event` names: used 0 to 1, their reset in epoch seconds. */
export function usageOfEvent(info) {
  const { rateLimitType, unifiedWindows, ...own } = info || {};
  const windows = { ...(rateLimitType ? { [rateLimitType]: own } : {}), ...unifiedWindows };
  const limits = [['five_hour', 'session', 'session'], ['seven_day', 'weekly_all', 'weekly']].flatMap(([key, kind, group]) => {
    const w = windows[key];
    const out = w?.status === 'rejected';
    if (!out && !Number.isFinite(w?.utilization)) return [];
    return [{
      kind, group, scope: null, percent: out ? 100 : pct(w.utilization * 100), severity: w.status === 'allowed_warning' ? 'warning' : 'normal',
      resetsAt: isoOfSec(w.resetsAt), ...windowOf(group), ...(out ? { exhausted: true } : {}),
    }];
  });
  return { limits };
}

/** Reduces the CLI's `get_usage` payload to what the page shows. */
export function normalizeUsage(raw) {
  const rl = raw?.rate_limits || {};
  let limits = Array.isArray(rl.limits) ? rl.limits.map((l) => ({
    kind: String(l.kind || ''), group: String(l.group || ''), scope: scopeLabel(l.scope),
    percent: pct(l.percent), severity: String(l.severity || 'normal'), resetsAt: isoOrNull(l.resets_at),
    ...windowOf(l.group, l.scope?.model?.display_name || (typeof l.scope === 'string' && l.scope)),
  })) : [];
  if (!limits.length) {
    const legacy = [['five_hour', 'session', 'session'], ['seven_day', 'weekly_all', 'weekly'],
      ['seven_day_opus', 'weekly_opus', 'weekly', 'Opus'], ['seven_day_sonnet', 'weekly_sonnet', 'weekly', 'Sonnet']];
    limits = legacy.filter(([key]) => rl[key]).map(([key, kind, group, model]) => ({
      kind, group, scope: null, percent: pct(rl[key].utilization), severity: 'normal', resetsAt: isoOrNull(rl[key].resets_at),
      ...windowOf(group, model),
    }));
  }
  const xu = rl.extra_usage || {};
  return {
    resets: normalizeResets(rl),
    available: raw?.rate_limits_available !== false && limits.length > 0,
    plan: raw?.subscription_type ? String(raw.subscription_type) : null,
    limits,
    extraUsage: {
      enabled: Boolean(xu.is_enabled),
      utilization: pct(xu.utilization),
      spendLimitReached: Boolean(xu.spend_limit_reached),
    },
  };
}

/**
 * Limit resets the plan offers (Claude Code's `/limit-reset`): `cedar_ember` holds reset grants
 * ("cards", each with resets left and a use-by date), `juniper_tide` the older once-a-week
 * session reset. Both are null when the account has none, or when the server leaves them out of
 * this plain usage read; `null` here means "not reported", not "zero".
 */
export function normalizeResets(rl) {
  const ce = rl?.cedar_ember;
  const jt = rl?.juniper_tide;
  if ((!ce || typeof ce !== 'object') && (!jt || typeof jt !== 'object')) return null;
  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  const grants = Array.isArray(ce?.grants) ? ce.grants.filter((g) => g && typeof g === 'object').map((g) => ({
    label: g.label ? String(g.label) : null,
    type: g.type ? String(g.type) : null,
    left: count(g.resets_left),
    total: count(g.resets_total),
    endsAt: isoOrNull(g.ends_at),
    usableNow: Boolean(g.usable_now),
    paused: Boolean(g.paused),
  })) : [];
  return {
    eligible: Boolean(ce?.eligible || jt?.eligible),
    grants,
    left: grants.reduce((n, g) => n + (g.paused ? 0 : g.left || 0), 0),
    session: jt && typeof jt === 'object' ? {
      available: Boolean(jt.available), nextAvailableAt: isoOrNull(jt.next_available_at), perWeek: count(jt.resets_per_week),
    } : null,
  };
}

export function normalizeCommands(list) {
  return normalizeVendorCommands(list, { source: 'claude', defaultKind: 'command', defaultPrefix: '/' });
}

export class AccountService {
  /**
   * @param dir  the account's CLAUDE_CONFIG_DIR (claude-accounts.js); undefined = the server's own
   * @param remote  the CLI is on another computer (`spawnImpl` reaches it), its files are out of reach
   */
  constructor({ cfg, log = console, spawnImpl = spawn, catalog = null, dir = undefined, remote = false }) {
    Object.assign(this, { cfg, log, spawnImpl, catalog, dir, remote });
    this.data = null;
    this.authState = 'unknown';
    this.probing = null;
    this.status = null; // { at, stamp, ends }: what `claude auth status` said
  }

  /** Who is signed in, for plan-usage.js: the same person and plan elsewhere has the same limits. */
  get who() {
    const a = this.data?.account;
    return a?.email ? ['claude', a.email, a.organization, a.plan].join('|') : null;
  }

  info() { return this.data; }

  commands() {
    return this.data?.commands || [];
  }

  /** Cached for ten minutes; `force` asks the CLI again (at most every 10 s). */
  async get({ force = false } = {}) {
    const age = Date.now() - Date.parse(this.data?.fetchedAt || 0);
    return this.data && age < (force ? MIN_FORCE_GAP_MS : FRESH_MS) ? this.data : this.probe();
  }

  probe() {
    this.probing ||= this.#ask().then(() => this.data).finally(() => { this.probing = null; });
    return this.probing;
  }

  async readUsage() {
    const answer = await this.#ask({ usage: true });
    if (answer.subtype !== 'success') throw new Error(answer.error || 'get_usage 失败');
    const raw = answer.response;
    // A plan with windows and no numbers: the endpoint turned the CLI down (HTTP 429), and the CLI
    // does not ask again for up to an hour. It does not say until when.
    if (raw?.rate_limits_available === true && !raw.rate_limits) throw Object.assign(new Error('服务没有给出额度'), { refused: true });
    return normalizeUsage(raw);
  }

  /** The CLI's last own read, kept in its `.claude.json`: { at, usage }, null without one of this account. */
  async keptUsage() {
    const own = await this.#own();
    const kept = own?.cachedUsageUtilization;
    if (!Number.isFinite(kept?.fetchedAtMs) || kept.accountUuid !== own.oauthAccount.accountUuid) return null;
    const usage = normalizeUsage({ rate_limits: kept.utilization });
    return usage.available ? { at: kept.fetchedAtMs, usage: { ...usage, plan: this.data.account.plan } } : null;
  }

  /**
   * When this login ends (ms), however often it is used; null when the CLI does not say. `claude auth
   * status` knows it without asking Anthropic. Asked once a day, and when the login has been renewed
   * since: seen by the date of the credentials file, which is never opened.
   */
  async signInEnds({ again = false } = {}) {
    const stamp = this.remote ? 0 : await stat(join(this.#home(), '.credentials.json')).then((s) => s.mtimeMs, () => 0);
    const { at = 0, stamp: seen = 0 } = this.status || {};
    if (again || stamp !== seen || Date.now() - at >= STATUS_EVERY_MS) {
      const { version } = await this.get().catch(() => ({}));
      if (!semverGte(version, HAS_AUTH_STATUS)) return null;
      const said = await this.#statusOf().catch(() => null);
      if (!said) return this.status?.ends ?? null;
      this.status = { at: Date.now(), stamp, ends: Date.parse(said.loginExpiresAt || '') || null };
    }
    return this.status.ends;
  }

  /** Whether this CLI can be signed in to again from the page (claude-login.js). */
  get takesLogin() { return semverGte(this.data?.version, HAS_AUTH_CODE); }

  #home() { return this.dir || (this.dir === undefined && process.env.CLAUDE_CONFIG_DIR) || join(homedir(), '.claude'); }

  /** The CLI's state file here, when it belongs to the account the CLI says is signed in. */
  async #own() {
    if (this.remote || !this.data?.account?.email) return null;
    const home = this.#home();
    const file = home === join(homedir(), '.claude') ? `${home}.json` : join(home, '.claude.json');
    const state = await readJson(file, null).catch(() => null);
    return state?.oauthAccount?.emailAddress === this.data.account.email ? state : null;
  }

  #start(args, stdin) {
    return this.spawnImpl(this.cfg.claudeBin, [...this.cfg.claudePrefixArgs, ...args], { cwd: this.cfg.claudeCwd, env: claudeEnv(this.dir), stdio: [stdin, 'pipe', 'ignore'] });
  }

  #statusOf() {
    return new Promise((resolve, reject) => {
      const child = this.#start(['auth', 'status', '--json'], this.remote ? 'pipe' : 'ignore');
      let out = '';
      const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('读取登录信息超时')); }, PROBE_TIMEOUT_MS);
      child.stdin?.end();
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { if (out.length < 65536) out += chunk; });
      child.on('error', (err) => { clearTimeout(timer); reject(err); });
      child.on('close', () => {
        clearTimeout(timer);
        try { resolve(JSON.parse(out.slice(out.indexOf('{')))); } catch (err) { reject(err); }
      });
    });
  }

  /** One run of the CLI: `initialize`, and with `usage` the request whose answer it resolves to. */
  #ask({ usage = false } = {}) {
    return new Promise((resolve, reject) => {
      const child = this.#start([
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence', '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio',
      ], 'pipe');
      const send = (id, subtype, extra = {}) => child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...extra } })}\n`);
      let buf = '';
      let done = false;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin.end();
        child.kill('SIGTERM');
        if (err) reject(err); else resolve(value);
      };
      const timer = setTimeout(() => finish(new Error('读取账号信息超时')), PROBE_TIMEOUT_MS);
      child.on('error', (err) => finish(err));
      child.on('close', () => finish(new Error('CLI 提前退出')));
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let m;
          try { m = JSON.parse(line); } catch { continue; }
          if (m.type !== 'control_response') continue;
          const r = m.response || {};
          if (r.request_id === 'acct_init') {
            if (r.subtype !== 'success') return finish(new Error(r.error || 'initialize 失败'));
            this.#signedIn(r.response || {});
            if (!usage) return finish(null, r);
            // The page shows only plan limits: skip the scan of a week of local transcripts.
            send('acct_usage', 'get_usage', { skip_behaviors: true });
          } else if (r.request_id === 'acct_usage') finish(null, r);
        }
        return undefined;
      });
      send('acct_init', 'initialize');
    });
  }

  #signedIn(init) {
    const acct = init.account || {};
    this.catalog?.update(init.models);
    this.data = {
      account: {
        email: acct.email ? String(acct.email) : null,
        organization: acct.organization ? String(acct.organization) : null,
        plan: acct.subscriptionType ? String(acct.subscriptionType) : null,
        provider: acct.apiProvider ? String(acct.apiProvider) : null,
      },
      version: init.claude_code_version ? String(init.claude_code_version) : null,
      commands: normalizeCommands(init.commands),
      fetchedAt: new Date().toISOString(),
    };
    this.authState = isClaudeAuthenticated(this.data.account) ? 'ready' : 'logged_out';
  }
}
