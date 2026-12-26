import { spawn } from 'node:child_process';
import { claudeEnv, isClaudeAuthenticated } from './claude-accounts.js';
import { normalizeVendorCommands } from './vendor-caps.js';

// Account, plan usage and the slash-command list, all straight from the Claude CLI's own
// control channel (`initialize` + `get_usage`). No model call is made, so this costs nothing
// against the plan limits it reports.

const PROBE_TIMEOUT_MS = 25000;
const FRESH_MS = 60 * 1000;
const MIN_FORCE_GAP_MS = 10 * 1000;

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
  /** @param dir  the account's CLAUDE_CONFIG_DIR (claude-accounts.js); undefined = the server's own */
  constructor({ cfg, log = console, spawnImpl = spawn, catalog = null, dir = undefined }) {
    Object.assign(this, { cfg, log, spawnImpl, catalog, dir });
    this.data = null;
    this.authState = 'unknown';
    this.probing = null;
    this.lastForced = 0;
  }

  /** Cached for a minute; `force` refetches (at most every 10 s). */
  async get({ force = false } = {}) {
    const age = this.data ? Date.now() - Date.parse(this.data.fetchedAt) : Infinity;
    const canForce = Date.now() - this.lastForced > MIN_FORCE_GAP_MS;
    if (this.data && age < FRESH_MS && !(force && canForce)) return this.data;
    if (force) this.lastForced = Date.now();
    return this.probe();
  }

  commands() {
    return this.data?.commands || [];
  }

  probe() {
    if (this.probing) return this.probing;
    this.probing = new Promise((resolve, reject) => {
      const child = this.spawnImpl(this.cfg.claudeBin, [
        ...this.cfg.claudePrefixArgs,
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence', '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio',
      ], { cwd: this.cfg.claudeCwd, env: claudeEnv(this.dir), stdio: ['pipe', 'pipe', 'ignore'] });
      const send = (id, subtype, extra = {}) => child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: id, request: { subtype, ...extra } })}\n`);
      let init = null;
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
            init = r.response || {};
            this.catalog?.update(init.models);
            // The page shows only plan limits: skip the scan of a week of local transcripts.
            send('acct_usage', 'get_usage', { skip_behaviors: true });
          } else if (r.request_id === 'acct_usage') {
            const acct = init.account || {};
            this.data = {
              account: {
                email: acct.email ? String(acct.email) : null,
                organization: acct.organization ? String(acct.organization) : null,
                plan: acct.subscriptionType ? String(acct.subscriptionType) : null,
                provider: acct.apiProvider ? String(acct.apiProvider) : null,
              },
              version: init.claude_code_version ? String(init.claude_code_version) : null,
              usage: r.subtype === 'success' ? normalizeUsage(r.response) : { available: false, limits: [], extraUsage: { enabled: false }, resets: null },
              commands: normalizeCommands(init.commands),
              fetchedAt: new Date().toISOString(),
            };
            this.authState = isClaudeAuthenticated(this.data.account) ? 'ready' : 'logged_out';
            finish(null, this.data);
          }
        }
        return undefined;
      });
      send('acct_init', 'initialize');
    }).finally(() => { this.probing = null; });
    return this.probing;
  }
}
