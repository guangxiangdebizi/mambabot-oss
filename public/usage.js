// Plan usage (额度与用量): the first category of Settings: who is signed in, the CLI's version, what
// is left of each limit, reset cards. Every other place (model picker, sidebar footer, /usage, ⌘K,
// /status) shows one number or links here.
//
// The server holds one reading per account (src/plan-usage.js) and tells every page when it changes
// (`usage` events), so nothing here asks on a timer. Opening this page or the list of services asks
// the server to look; it reads the service only when its numbers are too old.
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { whenInZone as when } from './tasks.js';
import { uploadsEntry } from './storage.js';
import { analyticsBlock, setPendingAnalyticsTab } from './usage-analytics-ui.js';
import { openClaudeLogin } from './claude-login.js';
import { loginBox } from './cli-settings.js';

const $ = (id) => document.getElementById(id);

const LIMIT_LABEL = {
  session: '5 小时额度',
  weekly_all: '每周额度（所有模型）',
  weekly_opus: '每周额度（Opus）',
  weekly_sonnet: '每周额度（Sonnet）',
};
const RESET_KIND = { five_hour: '5 小时', '5-hour': '5 小时', weekly: '每周', full: '全部', fable: 'Fable' };
const limitLabel = (l) => l.name || LIMIT_LABEL[l.kind] || (l.group === 'weekly' ? `每周额度（${l.scope || l.kind}）` : l.kind || '套餐额度');

function until(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return '即将';
  const m = Math.round(ms / 60000);
  const d = Math.floor(m / 1440);
  const hr = Math.floor((m % 1440) / 60);
  const mi = m % 60;
  if (d) return `${d} 天${hr ? ` ${hr} 小时` : ''}后`;
  if (hr) return `${hr} 小时${mi ? ` ${mi} 分` : ''}后`;
  return `${mi} 分钟后`;
}

let h = null;
let quotaZone = null;
let analyticsEl = null;
let mounted = null; // the settings pane currently showing usage
const state = {
  runtime: null,
  data: null,
  loading: false, // nothing to show yet, or the owner pressed 刷新
  reading: false, // shown, and the server is reading newer numbers
  howOpen: false, // how to sign in again is shown (a redraw keeps it)
  error: '',
  seq: 0,
  ctrl: null,
  cache: new Map(), // runtime id -> what the page last showed of it
};
let glances = {}; // runtime id -> { at, failed, windows: [{ percent, resetsAt }] }, as the server last said
const listeners = new Set();

function notify() {
  for (const fn of listeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

export function onUsageCacheChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** The account behind a runtime changed: what was shown of it is not its own any more. */
export function invalidateUsage(runtime) {
  state.cache.delete(runtime);
  if (state.data?.runtime === runtime) state.data = null;
}

/** The server has other numbers than it said last (they came with a reply, or somebody looked). */
export function onUsageEvent(next) {
  glances = next || {};
  notify();
  const at = Date.parse(glances[state.runtime]?.at || '');
  if (mounted?.isConnected && !state.loading && !state.reading && at > Date.parse(state.data?.fetchedAt || 0)) loadUsage(false);
}

/** The list of services is being opened: numbers that are too old are read, and arrive as events. */
export function lookAtUsage() {
  h?.api('/api/account/look', { method: 'POST', body: {} }).then((r) => onUsageEvent(r.glances)).catch(() => {});
}

/** The fullest window by this page's own clock: one that has reset since is empty. */
function usedOf(id) {
  const used = (glances[id]?.windows || []).map((w) => (Date.parse(w.resetsAt || '') <= Date.now() ? 0 : w.percent));
  return used.length ? Math.max(0, Math.min(100, Math.round(Math.max(...used)))) : null;
}

/** 「（3 小时前）」 for numbers that are not from the last hour. */
function ageOf(iso) {
  const hours = Math.floor((Date.now() - Date.parse(iso)) / 3600_000);
  if (!(hours >= 1)) return '';
  return hours < 24 ? `（${hours} 小时前）` : `（${Math.floor(hours / 24)} 天前）`;
}

/** One short number of a runtime's plan (sidebar footer, model picker). */
export function getCachedUsageGlance(rtId) {
  const pct = usedOf(rtId);
  if (pct === null) return null;
  const rem = 100 - pct;
  const level = pct >= 90 ? 'out' : pct >= 75 ? 'warn' : 'ok';
  return { usedPercent: pct, remainingPercent: rem, level, label: `${pct >= 75 ? `已用 ${pct}%` : `剩 ${rem}%`}${ageOf(glances[rtId].at)}` };
}

const runtimeOf = (id) => h?.runtimes().find((r) => r.id === id) || null;

function pillShortName(r) {
  if (r.short) return r.short;
  if (r.provider === 'claude' && !r.machine) {
    const claudeCount = h.runtimes().filter((x) => x.provider === 'claude' && !x.machine).length;
    return claudeCount > 1 ? r.name.replace(/^Claude\s*·\s*/, 'Claude ') : 'Claude';
  }
  return r.name.split('·')[0].trim();
}

function pillDotLevel(r) {
  if (!r.available) return 'out';
  const pct = usedOf(r.id);
  return pct === null ? 'unknown' : pct >= 95 ? 'out' : pct >= 75 ? 'warn' : 'ok';
}

const resetOutcomes = {
  reset: '已使用 1 次重置卡，正在刷新额度',
  nothingToReset: '当前没有可重置的额度窗口，未消耗重置卡',
  noCredit: '当前没有可用重置卡',
  alreadyRedeemed: '这次重置已处理，请核对最新额度',
  accountChanged: '登录账号已变化，未提交重置',
  changed: '重置卡或余额已变化，未提交重置',
  busy: '该账号正在核对重置结果，请勿重复提交',
  uncertain: '尚未确认重置结果，请先核对额度与剩余次数',
};
const pendingCredits = new Set();

async function redeem(data, card, button) {
  const { runtime, account, machineName } = data;
  if (pendingCredits.has(card.ref) || state.runtime !== runtime || state.data !== data) return;
  pendingCredits.add(card.ref);
  button.disabled = true;
  try {
    const target = [machineName || '服务器', account.email, account.organization, account.plan].filter(Boolean).join(' · ');
    const prompt = `${target}。使用「${card.label}」。范围：${card.scope}。成功将消耗 1 次，无法撤销。`;
    if (!await h.confirm('确认使用额度重置卡？', prompt, '消耗 1 次并重置', true)) return;
    if (state.runtime !== runtime || state.data !== data || !button.isConnected) return;
    try {
      const { outcome } = await h.api('/api/account/reset-credit', { method: 'POST', body: {
        runtime, confirm: true, email: account.email, accountId: account.accountId, ref: card.ref, left: data.usage.resets.left,
      } });
      h.toast(resetOutcomes[outcome] || resetOutcomes.uncertain);
    } catch { h.toast(resetOutcomes.uncertain); }
    state.cache.delete(runtime);
    if (state.runtime === runtime && mounted?.isConnected) await loadUsage(true, runtime);
  } finally {
    pendingCredits.delete(card.ref);
    if (button.isConnected) button.disabled = false;
    else if (state.runtime === runtime) renderUsage();
  }
}

/** Why there are no reset cards to show: not read yet, not read this time, or none given. */
const noCards = (usage, failed, none) => (usage?.reading ? '正在读取重置卡信息…' : usage?.failed || failed ? '重置卡信息这次没有读到。'
  : usage && !usage.wholeAt ? '重置卡信息还没有读到。' : none);

function codexCards(data) {
  const r = data.usage?.resets;
  const box = el('div', 'us-extra-box');
  if (r?.state !== 'reported') {
    box.append(el('p', 'sheet-muted', noCards(data.usage, r?.state === 'failed', '当前 Codex 未提供重置卡信息。')));
    return box;
  }
  const head = el('div', 'us-extra-head');
  head.append(el('strong', '', '额度重置卡'), el('span', 'us-extra-count', `剩 ${r.left} 次`));
  box.append(head);
  const statusText = { expired: '已过期', paused: '已暂停', redeemed: '已使用', redeeming: '正在使用', unsupported: '此类型暂不支持', unknown: '状态未知' };
  for (const card of r.cards) {
    const expired = card.endsAt && Date.parse(card.endsAt) <= Date.now();
    const status = expired ? 'expired' : card.status;
    const statusLabel = statusText[status] || '持有可用卡，实际可重置窗口以 Codex 确认为准';
    const expiry = card.endsAt ? new Date(card.endsAt).toLocaleString('zh-CN', { timeZoneName: 'short' }) + ' 前有效' : '';
    box.append(el('p', 'us-reset-line', [card.label, card.scope, statusLabel, expiry].filter(Boolean).join(' · ')));
    if (!card.ref || status !== 'available' || !data.account?.email || !runtimeOf(data.runtime)) continue;
    const btn = el('button', 'btn btn-ghost btn-sm', '使用重置卡');
    btn.type = 'button';
    btn.disabled = state.loading || pendingCredits.has(card.ref);
    btn.addEventListener('click', () => redeem(data, card, btn));
    box.append(btn);
  }
  if (r.left > r.cards.length) box.append(el('p', 'sheet-muted', '部分重置卡未提供明细，无法在此选择使用。'));
  return box;
}

function resetCardsBlock(usage) {
  const box = el('div', 'us-extra-box');
  const r = usage?.resets;
  if (!r) {
    box.append(el('p', 'sheet-muted', noCards(usage, false, '当前 Claude Code 未提供重置卡信息。')));
    return box;
  }
  const lines = [];
  for (const g of r.grants || []) {
    const name = g.label || `${RESET_KIND[g.type] || g.type || ''}重置卡`;
    const left = g.left === null ? '' : `剩 ${g.left}${g.total !== null ? `/${g.total}` : ''} 次`;
    const st = Date.parse(g.endsAt) <= Date.now() ? '已过期' : g.paused ? '暂停中' : g.left === 0 ? '已用完' : g.usableNow ? '现在可用' : '到达限额后可用';
    lines.push([name, [left, st, g.endsAt && `${when(g.endsAt)} 前有效`].filter(Boolean).join(' · ')]);
  }
  if (r.session) {
    lines.push(['每周会话重置', r.session.available ? '现在可用'
      : `已用${r.session.nextAvailableAt ? `，${when(r.session.nextAvailableAt)} 后可再用` : ''}`]);
  }
  const head = el('div', 'us-extra-head');
  head.append(el('strong', '', '额度重置卡'), el('span', 'us-extra-count', r.grants?.length ? `共剩 ${r.left} 次` : (lines.length ? '' : '暂无')));
  box.append(head);
  for (const [name, text] of lines) box.append(el('p', 'us-reset-line', `${name}：${text}`));
  if (r.grants?.some((g) => g.left > 0 && !g.paused && !(Date.parse(g.endsAt) <= Date.now())) || r.session?.available) {
    const cmdRow = el('div', 'us-cmd-row');
    cmdRow.append(el('span', 'sheet-muted', '在目标账号的 Claude Code 终端输入 '), el('code', '', '/limit-reset'), el('span', 'sheet-muted', ' 查看使用条件'));
    const cp = el('button', 'link-btn', '复制命令');
    cp.type = 'button';
    cp.addEventListener('click', () => {
      navigator.clipboard?.writeText('/limit-reset').then(() => h.toast?.('已复制 /limit-reset')).catch(() => {});
    });
    cmdRow.append(cp);
    box.append(cmdRow);
  }
  return box;
}

async function loadUsage(force, targetRuntime = state.runtime) {
  const rt = targetRuntime || h.defaultRuntime() || h.runtimes()[0]?.id || 'claude';
  state.runtime = rt;
  const my = ++state.seq;
  if (runtimeOf(rt)?.features?.quota === false) { // nothing to read: see unknownQuota
    state.ctrl?.abort();
    Object.assign(state, { data: null, loading: false, reading: false, error: '' });
    renderUsage();
    return;
  }
  state.ctrl?.abort();
  const ctrl = new AbortController();
  state.ctrl = ctrl;
  if (state.data?.runtime !== rt) state.data = state.cache.get(rt) || null;
  Object.assign(state, { loading: force || !state.data, reading: false, error: '' });
  renderUsage();
  const show = async (how) => {
    const data = await h.api(`/api/account?runtime=${encodeURIComponent(rt)}${how}`, { signal: ctrl.signal });
    if (my !== state.seq) return false;
    state.cache.set(rt, data);
    Object.assign(state, { data, loading: false, reading: Boolean(data.usage?.reading) });
    renderUsage();
    return state.reading;
  };
  try {
    // What the server has is shown at once; when it is reading newer numbers, those follow.
    if (await show(force ? '&refresh=1' : '')) await show('&wait=1');
  } catch (err) {
    if (err.name === 'AbortError' || my !== state.seq || err.status === 401) return;
    state.error = err.message;
  } finally {
    if (my === state.seq && (state.loading || state.reading || state.error)) {
      Object.assign(state, { loading: false, reading: false });
      renderUsage();
    }
  }
}

/** When the Claude login ends, and how to sign in again; the last days before stand out. */
function signInLine(data, rt) {
  if (!data?.signIn) return null;
  const { endsAt, onPage, step } = data.signIn;
  const ends = Date.parse(endsAt || '');
  const days = (ends - Date.now()) / 86400_000;
  const line = el('div', `us-signin${days <= 5 ? ' is-soon' : ''}`);
  line.append(el('span', '', Number.isFinite(ends) ? (days > 0 ? `登录 ${when(endsAt)} 到期（${until(endsAt)}）` : `登录已在 ${when(endsAt)} 到期`) : '登录到期时间：未知'));
  const again = el('button', 'link-btn', onPage ? '重新登录' : '怎么重新登录');
  again.type = 'button';
  line.append(again);
  if (onPage) {
    again.addEventListener('click', () => openClaudeLogin({
      api: h.api, runtime: data.runtime, email: data.account?.email, where: data.machineName || '',
      reloadModels: async () => { invalidateUsage(data.runtime); await h.reloadModels?.(); if (mounted?.isConnected) await loadUsage(false, rt); },
    }));
    return line;
  }
  const how = loginBox({ ...step, hint: `${step.hint}登录完成之前，现在的登录照常可用。` });
  how.id = 'us-signin-how';
  again.setAttribute('aria-controls', how.id);
  const show = (on) => { state.howOpen = on; how.hidden = !on; again.setAttribute('aria-expanded', String(on)); };
  show(state.howOpen);
  again.addEventListener('click', () => show(how.hidden));
  line.append(how);
  return line;
}

/** What to say above the numbers when the last read got none. */
function failedNote(data) {
  const u = data.usage;
  const later = u.refused && Date.parse(u.retryAt) > Date.now() ? `服务暂时不给查，${when(u.retryAt)} 后才会再读。` : '可以点「刷新」再试。';
  return u.stale ? `额度这次没有读到，下面是 ${when(data.fetchedAt)} 的数。${later}` : `额度没有读到，也没有以前的数可以显示。${later}`;
}

/** An agent on another platform: what it costs is settled there, and nothing here can read it. */
function unknownQuota(rt) {
  const box = el('div', 'us-identity');
  const main = el('div', 'us-id-main');
  main.append(el('strong', 'us-id-title', rt.name), el('span', 'us-id-sub', '额度：未知'),
    el('p', 'sheet-muted', '用量在对方那边结算，也没有可以查询的接口。用了多少、还剩多少，到对方的后台看。'));
  box.append(main);
  return box;
}

function renderUsage() {
  const body = quotaZone;
  if (!body?.isConnected) return;
  const { data, error, loading, reading, runtime } = state;
  const runtimes = h.runtimes();
  const defRt = h.defaultRuntime();
  const selectedRt = runtimeOf(runtime) || runtimeOf(defRt) || runtimes[0] || null;
  body.replaceChildren();

  // 1. Multi-service switcher pills
  if (runtimes.length > 1) {
    const bar = el('div', 'usage-switch us-switch');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '选择要查看额度的 AI 服务');
    for (const r of runtimes) {
      const active = r.id === (selectedRt?.id || runtime);
      const pill = el('button', 'usage-pill');
      pill.type = 'button';
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', String(active));
      pill.tabIndex = active ? 0 : -1;
      const dot = el('span', 'pill-dot');
      dot.dataset.level = pillDotLevel(r);
      dot.setAttribute('aria-hidden', 'true');
      pill.append(dot, el('span', 'pill-label', pillShortName(r)));
      if (r.id === defRt) pill.append(el('span', 'pill-tag', '默认'));
      pill.addEventListener('click', () => { if (state.runtime !== r.id) loadUsage(false, r.id); });
      bar.append(pill);
    }
    bar.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const tabs = [...bar.querySelectorAll('[role="tab"]')];
      const i = tabs.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
      tabs[next].focus();
      tabs[next].click();
    });
    body.append(bar);
    const current = bar.querySelector('[aria-selected="true"]');
    if (current) bar.scrollLeft = current.offsetLeft - bar.offsetLeft - (bar.clientWidth - current.offsetWidth) / 2;
  }

  if (selectedRt?.features?.quota === false) { body.append(unknownQuota(selectedRt)); return; }

  // 2. Identity + CLI + Refresh strip (fixes 2200px Gestalt proximity break!)
  const idCard = el('div', 'us-identity');
  const idLeft = el('div', 'us-id-main');
  const primary = data?.account?.email || selectedRt?.name || 'AI 服务';
  const cliName = data?.provider === 'codex' ? 'Codex CLI' : data?.provider === 'gemini' ? 'Antigravity CLI' : 'Claude Code';
  const formatCliVer = (v) => {
    if (!v) return null;
    const s = String(v).trim();
    return /(?:cli|claude|codex|antigravity|gemini)/i.test(s) ? s : `${cliName} ${s}`;
  };
  const metaBits = [
    data?.account?.plan,
    data?.account?.organization,
    data?.machineName ? `运行于 ${data.machineName}` : null,
    formatCliVer(data?.version),
  ].filter(Boolean);
  idLeft.append(
    el('strong', 'us-id-title', primary),
    el('span', 'us-id-sub', metaBits.join(' · ') || (loading ? '正在读取账号与额度…' : '当前服务未公开账号详情')),
  );
  const idRight = el('div', 'us-id-right');
  if (data?.fetchedAt) idRight.append(el('span', 'sheet-meta', `更新于 ${when(data.fetchedAt)}`));
  const refBtn = el('button', 'btn btn-ghost btn-sm');
  refBtn.type = 'button';
  refBtn.disabled = loading || reading;
  refBtn.append(icon('refresh', 14), el('span', '', loading || reading ? '读取中…' : '刷新'));
  refBtn.addEventListener('click', () => loadUsage(true, state.runtime));
  idRight.append(refBtn);
  idCard.append(idLeft, idRight);
  const signIn = signInLine(data, runtime);
  if (signIn) idCard.append(signIn);
  body.append(idCard);

  // 3. Quota cards grid
  const panel = el('div', 'us-panel');
  panel.setAttribute('aria-busy', String(loading));
  if (data?.usage?.failed) panel.append(el('p', 'sheet-error', failedNote(data)));
  if (error) panel.append(el('p', 'sheet-error', `读取失败：${error}`));
  else if (!data) panel.append(el('p', 'sheet-muted us-loading', '正在读取实时配额…'));
  else if (!data.usage?.available) {
    if (!data.usage?.failed) panel.append(el('p', 'sheet-muted', '这个账号没有可以显示的套餐额度（比如按用量付费的）。'));
  }
  else {
    const limits = data.usage.limits || [];
    const grid = el('div', 'us-grid');
    for (const l of limits) {
      const card = el('div', 'us-card');
      const pct = l.percent === null || l.percent === undefined ? null : Math.max(0, Math.min(100, Math.round(l.percent)));
      const rem = pct === null ? null : Math.max(0, 100 - pct);
      const tone = (pct ?? 0) >= 90 || l.severity === 'critical' || l.exhausted ? 'crit'
        : (pct ?? 0) >= 75 || l.severity === 'warning' ? 'warn' : 'ok';

      const top = el('div', 'us-card-top');
      top.append(el('span', 'us-card-name', limitLabel(l)));
      const nums = el('div', 'us-card-nums');
      nums.append(
        el('strong', `us-big ${tone}`, rem === null ? '—' : `剩 ${rem}%`),
        el('span', 'us-used', pct === null ? '' : `已用 ${pct}%`),
      );
      const bar = el('div', 'usage-bar us-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-label', limitLabel(l));
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(pct ?? 0));
      const fill = el('span', `usage-fill${tone === 'crit' ? ' crit' : tone === 'warn' ? ' warn' : ''}`);
      fill.style.width = `${pct ?? 0}%`;
      bar.append(fill);

      const foot = el('p', 'us-card-reset', l.wasReset ? `已在 ${when(l.resetsAt)} 重置，用过之后才有新的数`
        : l.resetsAt ? `${until(l.resetsAt)}重置 · ${when(l.resetsAt)}`
          : (l.idle ? '尚未开始计时（首次调用后开启窗口）' : '按订阅套餐窗口自动重置'));
      // Replies name the main windows only: the others may be some hours older.
      if (Date.parse(data.fetchedAt) - Date.parse(l.at || '') > 3600_000) foot.append(` · ${when(l.at)} 的数`);
      card.append(top, nums, bar, foot);
      grid.append(card);
    }
    panel.append(grid);

    // Provider-specific extra notes & reset cards
    const extra = el('div', 'us-footnote');
    const xu = data.usage.extraUsage;
    if (data.provider === 'gemini') {
      extra.append(el('p', 'sheet-muted', '额度来自当前 Google AI（Antigravity）套餐，查询配额不调用模型、不消耗额度。'));
    } else if (data.provider === 'codex') {
      extra.append(el('p', 'sheet-muted', '查询 ChatGPT 额度不消耗重置卡。使用前需确认账号和重置范围。'));
    } else if (data.provider === 'claude' && xu) {
      extra.append(el('p', 'sheet-muted', xu.enabled
        ? `额外用量：已开启${xu.utilization !== null ? `，已用 ${xu.utilization}%` : ''}`
        : '额外用量：未开启（达到限额后会暂停等待重置，不会额外扣费）'));
    }
    panel.append(extra);
  }
  if (data && !error) {
    if (data.provider === 'codex') panel.append(codexCards(data));
    else if (data.provider === 'claude') panel.append(resetCardsBlock(data.usage));
    else panel.append(el('p', 'sheet-muted', '当前 CLI 不支持查询重置卡，自动恢复时间不代表重置卡。'));
  }
  body.append(panel);
}

let wantRuntime = null;

/** Opens Settings › 额度与用量, optionally on one service and/or analytics sub-tab. */
export function openUsage(targetRuntime = null, { tab = null } = {}) {
  wantRuntime = targetRuntime;
  if (tab) setPendingAnalyticsTab(tab);
  h?.openSettings?.('usage');
}

/** The usage pane Settings mounts as its first category. */
export function usagePane(nav = null) {
  const body = el('div', 'us-body us-pane');
  mounted = body;
  quotaZone = el('div', 'us-quota-zone');
  analyticsEl?._cleanup?.();
  analyticsEl = analyticsBlock(h, nav);
  const footBar = el('div', 'us-links');
  const statusBtn = el('button', 'link-btn', '当前对话的上下文与花费 (/status) →');
  statusBtn.type = 'button';
  statusBtn.addEventListener('click', () => {
    closeDialogStack($('settings-dialog'));
    h.openStatus?.();
  });
  footBar.append(statusBtn);
  body.append(quotaZone, analyticsEl, ...(nav ? [uploadsEntry(h, nav)] : []), footBar);
  const rt = wantRuntime || state.runtime || h.defaultRuntime() || h.runtimes()[0]?.id || 'claude';
  wantRuntime = null;
  queueMicrotask(() => loadUsage(false, rt));
  body._cleanup = () => {
    if (mounted !== body) return;
    state.ctrl?.abort();
    state.seq += 1;
    state.loading = state.reading = false;
    analyticsEl?._cleanup?.();
    analyticsEl = null;
    quotaZone = null;
    mounted = null;
  };
  return body;
}

export function initUsage(hooks) {
  h = hooks;
}
