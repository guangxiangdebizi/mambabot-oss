// Settings (multi-service plan usage & account), /status, sharing, "/" palette and "+" menu.
// Everything shown here comes from the backend; nothing is invented client-side.
import { icon } from './icons.js';
import { machinesSection } from './machines.js';
import { openMonitor } from './monitor.js';
import { openCenter } from './center.js';
import { el } from './dom.js';
import { initTasks, openTasks, stopTasksPoll, whenInZone as when } from './tasks.js';
import { isModuleEnabled } from './ui-prefs.js';
import { logoutSafeSection, uiCustomizerSection } from './ui-customizer.js';

export { openTasks };

let h = null; // hooks from app.js
const $ = (id) => document.getElementById(id);

function button(text, cls, onClick, iconName) {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 16));
  b.append(el('span', '', text));
  b.addEventListener('click', onClick);
  return b;
}

function until(iso) {
  const ms = Date.parse(iso) - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return '即将重置';
  const m = Math.round(ms / 60000);
  const d = Math.floor(m / 1440);
  const hr = Math.floor((m % 1440) / 60);
  const mi = m % 60;
  if (d) return `${d} 天 ${hr} 小时后`;
  if (hr) return `${hr} 小时 ${mi} 分后`;
  return `${mi} 分钟后`;
}

/* ================= settings ================= */

const LIMIT_LABEL = {
  session: '5 小时额度', weekly_all: '每周额度（所有模型）', weekly_opus: '每周额度（Opus）', weekly_sonnet: '每周额度（Sonnet）',
};
const limitLabel = (l) => l.name || LIMIT_LABEL[l.kind] || (l.group === 'weekly' ? `每周额度（${l.scope || l.kind}）` : l.kind || '套餐额度');

const settings = {
  data: null, error: '', loading: false, runtime: null, seq: 0, ctrl: null, cache: new Map(),
  usageSlot: null, acctSlot: null, aboutSlot: null, claudeSlot: null,
};
let machinesSec = null;

const runtimeOf = (id) => h.runtimes().find((r) => r.id === id) || null;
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
  const cached = settings.cache.get(r.id)?.data;
  const limits = cached?.usage?.limits || [];
  if (limits.some((l) => l.exhausted || (l.percent ?? 0) >= 95)) return 'out';
  if (limits.some((l) => (l.percent ?? 0) >= 75 || l.severity === 'warning' || l.severity === 'critical')) return 'warn';
  return cached ? 'ok' : 'unknown';
}

export function openSettings(focus = null) {
  const dlg = $('settings-dialog');
  if (!dlg.open) { dlg.showModal(); machinesSec = null; }
  settings.runtime = h.defaultRuntime() || h.runtimes()[0]?.id || 'claude';
  buildSettingsLayout();
  loadAccount(false, settings.runtime);
  if (focus === 'ui') $('settings-ui-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function loadAccount(force, targetRuntime = settings.runtime) {
  const rt = targetRuntime || h.defaultRuntime() || 'claude';
  settings.runtime = rt;
  const my = ++settings.seq;
  settings.ctrl?.abort();
  const ctrl = new AbortController();
  settings.ctrl = ctrl;
  const hit = !force ? settings.cache.get(rt) : null;
  settings.data = hit ? hit.data : (settings.data?.runtime === rt ? settings.data : null);
  settings.loading = true;
  settings.error = '';
  renderDynamicSettings();
  try {
    const qs = `?runtime=${encodeURIComponent(rt)}${force ? '&refresh=1' : ''}`;
    const data = await h.api(`/api/account${qs}`, { signal: ctrl.signal });
    settings.cache.set(rt, { at: Date.now(), data });
    if (my !== settings.seq) return;
    settings.data = data;
  } catch (err) {
    if (err.name === 'AbortError' || my !== settings.seq || err.status === 401) return;
    settings.error = err.message;
  } finally {
    if (my === settings.seq) {
      settings.loading = false;
      renderDynamicSettings();
    }
  }
}

function section(title, ...extra) {
  const s = el('section', 'sheet-section');
  const head = el('div', 'sheet-section-head');
  head.append(el('h3', 'sheet-h', title), ...extra);
  s.append(head);
  return s;
}

const RESET_KIND = { five_hour: '5 小时', '5-hour': '5 小时', weekly: '每周', full: '全部', fable: 'Fable' };

function resetsView(r) {
  const box = el('div', 'usage-resets');
  if (!r) {
    box.append(el('p', 'sheet-muted', '额度重置卡：Claude 没有返回这个账号的重置卡信息（没有重置卡，或这项功能还没对这个账号开放）。'));
    return box;
  }
  const lines = [];
  for (const g of r.grants) {
    const name = g.label || `${RESET_KIND[g.type] || g.type || ''}重置卡`;
    const left = g.left === null ? '' : `剩 ${g.left}${g.total !== null ? `/${g.total}` : ''} 次`;
    const state = g.paused ? '暂停中' : g.left === 0 ? '已用完' : g.usableNow ? '现在可用' : '到达限额后可用';
    lines.push([name, [left, state, g.endsAt && `${when(g.endsAt)} 前有效`].filter(Boolean).join(' · ')]);
  }
  if (r.session) {
    lines.push(['每周会话重置', r.session.available ? '现在可用'
      : `已用${r.session.nextAvailableAt ? `，${when(r.session.nextAvailableAt)} 后可再用` : ''}`]);
  }
  const head = el('div', 'usage-top');
  head.append(el('span', 'usage-name', '额度重置卡'), el('span', 'usage-pct', r.grants.length ? `共剩 ${r.left} 次` : (lines.length ? '' : '没有')));
  box.append(head);
  for (const [name, text] of lines) box.append(el('p', 'usage-reset', `${name}：${text}`));
  if (r.left > 0 || r.session?.available) box.append(el('p', 'sheet-muted', '使用方法：在 Claude Code 交互界面（命令行里直接运行 claude）输入 /limit-reset。'));
  return box;
}

function buildSettingsLayout() {
  const body = $('settings-body');
  body.replaceChildren();
  settings.claudeSlot = el('div');
  settings.usageSlot = el('div');
  const switchSlot = el('div');
  settings.acctSlot = el('div');
  const sharesSlot = el('div');
  settings.aboutSlot = el('div');
  machinesSec ||= machinesSection(section);

  body.append(
    settings.claudeSlot, settings.usageSlot, uiCustomizerSection(section, h), permissionSection(),
    remoteImagesSection(), runSection(), notifySection(), machinesSec, switchSlot,
    settings.acctSlot, sharesSlot, settings.aboutSlot, logoutSafeSection(section, h),
  );
  renderProviders(settings.claudeSlot);
  renderDynamicSettings();
  renderAccountLinks(switchSlot);
  renderSharesSection(sharesSlot);
}

/** Updates Usage, Account and About in place without rebuilding forms or jumping scroll position. */
function renderDynamicSettings() {
  if (!settings.usageSlot || !$('settings-dialog')?.open) return;
  const { data, error, loading, runtime } = settings;
  const runtimes = h.runtimes();
  const defRt = h.defaultRuntime();
  const selectedRt = runtimeOf(runtime) || runtimeOf(defRt) || runtimes[0] || null;

  const stamp = el('span', 'sheet-meta', data ? `更新于 ${when(data.fetchedAt)}` : '');
  const refresh = button(loading ? '读取中…' : '刷新', 'link-btn', () => loadAccount(true, settings.runtime));
  refresh.disabled = loading;
  const titleName = selectedRt && runtimes.length > 1 ? `用量 · ${selectedRt.name}` : '用量';
  const usage = section(titleName, stamp, refresh);

  if (runtimes.length > 1) {
    const bar = el('div', 'usage-switch');
    bar.setAttribute('role', 'tablist');
    bar.setAttribute('aria-label', '选择要查看额度的 AI 服务');
    runtimes.forEach((r) => {
      const active = r.id === (selectedRt?.id || runtime);
      const pill = el('button', 'usage-pill');
      pill.type = 'button';
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', String(active));
      pill.tabIndex = active ? 0 : -1;
      pill.dataset.runtime = r.id;
      const dot = el('span', 'pill-dot');
      dot.dataset.level = pillDotLevel(r);
      dot.setAttribute('aria-hidden', 'true');
      pill.append(dot, el('span', 'pill-label', pillShortName(r)));
      if (r.id === defRt) {
        const tag = el('span', 'pill-tag', '默认');
        tag.title = '新对话默认使用的服务';
        pill.append(tag);
      }
      pill.addEventListener('click', () => {
        if (settings.runtime !== r.id) loadAccount(false, r.id);
      });
      bar.append(pill);
    });
    bar.addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
      const tabs = [...bar.querySelectorAll('[role="tab"]')];
      const idx = tabs.indexOf(document.activeElement);
      if (idx < 0) return;
      e.preventDefault();
      const next = e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : (idx + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
      tabs[next].focus();
      tabs[next].click();
    });
    usage.append(bar);
  }

  const panel = el('div', 'usage-panel');
  panel.setAttribute('aria-busy', String(loading));
  if (data?.machineName) panel.append(el('p', 'sheet-muted', `这是「${data.machineName}」上登录的账号和额度；这个服务的回复在那台电脑上运行。`));
  if (error) panel.append(el('p', 'sheet-error', `读取失败：${error}`));
  if (!data && !error) panel.append(el('p', 'sheet-muted', '正在读取…'));
  if (data && !data.usage?.available) panel.append(el('p', 'sheet-muted', '当前服务暂未返回配额明细。'));
  for (const l of data?.usage?.limits || []) {
    const row = el('div', 'usage-row');
    const top = el('div', 'usage-top');
    const label = limitLabel(l);
    top.append(el('span', 'usage-name', label), el('span', 'usage-pct', l.percent === null ? '—' : `已用 ${l.percent}%`));
    const pBar = el('div', 'usage-bar');
    pBar.setAttribute('role', 'progressbar');
    pBar.setAttribute('aria-label', label);
    pBar.setAttribute('aria-valuemin', '0');
    pBar.setAttribute('aria-valuemax', '100');
    pBar.setAttribute('aria-valuenow', String(l.percent ?? 0));
    const fill = el('span', `usage-fill${(l.percent ?? 0) >= 90 || l.severity === 'critical' ? ' crit' : (l.percent ?? 0) >= 75 || l.severity === 'warning' ? ' warn' : ''}`);
    fill.style.width = `${l.percent ?? 0}%`;
    pBar.append(fill);
    row.append(top, pBar);
    if (l.resetsAt) row.append(el('p', 'usage-reset', `${when(l.resetsAt)} 重置（${until(l.resetsAt)}）`));
    else if (l.idle) row.append(el('p', 'usage-reset', '尚未开始计时（首次调用后开启 5 小时窗口）'));
    panel.append(row);
  }
  if (data?.usage?.available) {
    const xu = data.usage.extraUsage || {};
    if (data.provider === 'gemini') {
      panel.append(el('p', 'sheet-muted', '额度来自当前 Google AI（Antigravity）套餐，各模型组共享各自的 5 小时与每周窗口；查询配额不调用模型。'));
    } else if (data.provider === 'codex') {
      panel.append(el('p', 'sheet-muted', '额度来自当前 ChatGPT 账号；此处不会修改套餐或开通独立 API 计费。'));
    } else {
      panel.append(el('p', 'sheet-muted', xu.enabled
        ? `额外用量：已开启${xu.utilization !== null ? `，已用 ${xu.utilization}%` : ''}`
        : '额外用量：未开启（额度用完后会暂停，等重置，不会额外扣费）'));
      panel.append(resetsView(data.usage.resets));
    }
  }
  usage.append(panel);
  settings.usageSlot.replaceChildren(usage);

  const acct = section(selectedRt && runtimes.length > 1 ? `账号 · ${pillShortName(selectedRt)}` : '账号');
  const dl = el('dl', 'kv');
  const kv = (k, v) => { if (v) dl.append(el('dt', '', k), el('dd', '', v)); };
  kv('邮箱', data?.account?.email);
  kv('套餐', data?.account?.plan);
  kv('组织', data?.account?.organization);
  if (dl.children.length) acct.append(dl);
  else acct.append(el('p', 'sheet-muted', data ? '当前账号尚未登录或未公开账号信息' : '正在读取…'));
  settings.acctSlot.replaceChildren(acct);

  const about = section('关于');
  const dl2 = el('dl', 'kv');
  if (data?.version) {
    const cliName = data.provider === 'codex' ? 'Codex CLI' : data.provider === 'gemini' ? 'Antigravity CLI' : 'Claude Code';
    dl2.append(el('dt', '', cliName), el('dd', '', data.version));
  }
  dl2.append(el('dt', '', '网址'), el('dd', '', location.host));
  about.append(dl2, el('p', 'sheet-muted', data?.provider === 'codex'
    ? '通过官方 Codex app-server 使用 ChatGPT 账号，账号与额度直接读取自 Codex。'
    : data?.provider === 'gemini'
    ? '通过 Google 官方 Antigravity CLI 接入 Google AI 套餐（含 Gemini 及套餐内模型），账号与实时配额直接读取自 CLI，不消耗额度。'
    : '用量和账号直接读取自 Claude Code（与终端里的 /usage 相同），读取不会调用模型，也不消耗额度。'));
  settings.aboutSlot.replaceChildren(about);
}

/* ================= notifications ================= */

const NOTIFY_KEY = 'aw.notify';
const notifySupported = () => typeof Notification !== 'undefined';
function notifyEnabled() {
  try { return localStorage.getItem(NOTIFY_KEY) === '1'; } catch { return false; }
}

export function notify(text) {
  if (document.visibilityState === 'visible') return;
  if (!document.title.startsWith('● ')) document.title = `● ${document.title}`;
  if (!notifyEnabled() || !notifySupported() || Notification.permission !== 'granted') return;
  try {
    const n = new Notification('MambaBot', { body: text, tag: 'assistant-web', icon: '/icon.svg' });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* e.g. Android Chrome without a service worker */ }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && document.title.startsWith('● ')) document.title = document.title.slice(2);
});

function notifySection() {
  const sec = section('提醒');
  const opt = el('label', 'perm-opt');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = notifyEnabled() && notifySupported() && Notification.permission === 'granted';
  const text = el('span', 'perm-text');
  text.append(el('span', 'perm-label', '系统通知'), el('span', 'perm-desc', '网页在后台时，回复完成、出错或需要你授权，就发一条系统通知。标签页标题前的 ● 不用开也会有。只在这台设备上生效。'));
  opt.append(box, text);
  const note = el('p', 'sheet-muted');
  const explain = () => {
    if (!notifySupported()) note.textContent = '这个浏览器不支持网页通知。iPhone 需要先把网页“添加到主屏幕”，再从主屏幕打开。';
    else if (Notification.permission === 'denied') note.textContent = '浏览器已拒绝本网站的通知，需要在浏览器的网站设置里重新允许。';
    else note.textContent = '';
    note.hidden = !note.textContent;
  };
  box.disabled = !notifySupported();
  box.addEventListener('change', async () => {
    let on = box.checked;
    if (on && Notification.permission !== 'granted') on = (await Notification.requestPermission()) === 'granted';
    box.checked = on;
    try { localStorage.setItem(NOTIFY_KEY, on ? '1' : '0'); } catch { /* private mode */ }
    explain();
    if (on) h.toast('已开启通知');
  });
  explain();
  sec.append(opt, note);
  return sec;
}

/* ================= Markdown export ================= */

export async function exportMarkdown(id) {
  let conv;
  try {
    conv = (await h.api(`/api/conversations/${id}`)).conversation;
  } catch (err) {
    if (err.status !== 401) h.toast(err.message);
    return;
  }
  const byId = new Map(conv.messages.map((m) => [m.id, m]));
  const path = [];
  for (let m = byId.get(conv.leafId); m; m = byId.get(m.parentId)) path.unshift(m);
  const title = conv.title || '新对话';
  const out = [`# ${title}`, '', `导出于 ${new Date().toLocaleString('zh-CN', { hour12: false })}`, ''];
  for (const m of path) {
    const who = m.role === 'user' ? '我' : (m.provider === 'codex' ? 'Codex' : m.provider === 'gemini' ? 'Antigravity' : 'Claude');
    out.push(`## ${who}`, '');
    for (const a of m.attachments || []) out.push(`> 附件：${a.name}`);
    for (const p of m.parts) {
      if (p.type === 'text' && p.text) out.push(p.text, '');
      else if (p.type === 'file' && p.attachment) out.push(`> 展示的文件：${p.attachment.name}${p.caption ? `（${p.caption}）` : ''}`, '');
      else if (p.type === 'compact' && p.state === 'done') out.push('*（上下文已压缩）*', '');
      else if (p.type === 'notice') out.push(`> ${p.text}`, '');
      else if (p.type === 'followup') out.push(`**我（追加${p.undelivered ? '，未送达' : ''}）：** ${p.text || ''}`, '');
    }
    if (m.error) out.push(`> ${m.error}`, '');
  }
  const blob = new Blob([`${out.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`], { type: 'text/markdown;charset=utf-8' });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'chat'}.md`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ================= permissions ================= */

const PERM_OPTIONS = [
  ['manual', '逐条确认', '每个需要授权的操作都弹出卡片，由你允许或拒绝。最稳妥，也最费事。'],
  ['acceptEdits', '自动允许改文件', '读写、编辑文件直接放行；运行命令、联网等其他操作仍需你确认。'],
  ['auto', '自动判断', '由当前 AI 服务判断风险：常规操作直接执行，拿不准的仍会弹卡片问你。'],
  ['bypassPermissions', '完全放行', '工具和命令直接执行，不逐条确认。删除数据、修改系统配置和对外发送等操作，助理仍须先征得你的明确同意。'],
];

function permissionSection() {
  const sec = section('权限');
  const current = h.prefs().permissionMode || 'auto';
  const group = el('div', 'perm-list');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '权限模式');
  const warn = el('p', 'perm-warn', '完全放行时，能登录这个网页的人、每个定时任务，以及助理浏览网页时读到的内容，都可能直接以 root 执行命令，中间不会再停下来问你。请保管好登录密钥。助理仍会在删除数据、改系统配置、对外发送之前先在回复里问你。');
  warn.hidden = current !== 'bypassPermissions';
  for (const [value, label, desc] of PERM_OPTIONS) {
    const opt = el('label', `perm-opt${value === 'bypassPermissions' ? ' risky' : ''}`);
    const r = el('input');
    r.type = 'radio';
    r.name = 'perm-mode';
    r.value = value;
    r.checked = value === current;
    const text = el('span', 'perm-text');
    text.append(el('span', 'perm-label', label), el('span', 'perm-desc', desc));
    opt.append(r, text);
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { permissionMode: value } });
        h.setPrefs(prefs);
        warn.hidden = value !== 'bypassPermissions';
        h.toast(`已切换为“${label}”，从下一条回复开始生效`);
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
        group.querySelector(`input[value="${h.prefs().permissionMode || 'auto'}"]`).checked = true;
      } finally {
        group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
      }
    });
    group.append(opt);
  }
  sec.append(group, warn, el('p', 'sheet-muted', '对所有对话和定时任务生效；正在进行的回复保持原来的模式。'));
  return sec;
}

/* ================= web images in replies ================= */

const REMOTE_OPTIONS = [
  ['auto', '自动显示', '回复里的网络图片由服务器代为下载并直接显示（手机在国内也能看到海外图片）。'],
  ['click', '点击后显示', '先显示一个“加载图片”按钮，点了才下载。网页内容可能诱导助理在图片链接里夹带信息，对此有顾虑时选这个。'],
];

function remoteImagesSection() {
  const sec = section('外链图片');
  const current = h.prefs().remoteImages || 'auto';
  const group = el('div', 'perm-list');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '回复中的网络图片');
  for (const [value, label, desc] of REMOTE_OPTIONS) {
    const opt = el('label', 'perm-opt');
    const r = el('input');
    r.type = 'radio';
    r.name = 'remote-images';
    r.value = value;
    r.checked = value === current;
    const text = el('span', 'perm-text');
    text.append(el('span', 'perm-label', label), el('span', 'perm-desc', desc));
    opt.append(r, text);
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { remoteImages: value } });
        h.setPrefs(prefs);
        h.rerender?.();
        h.toast(`网络图片：${label}`);
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
        group.querySelector(`input[value="${h.prefs().remoteImages || 'auto'}"]`).checked = true;
      } finally {
        group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
      }
    });
    group.append(opt);
  }
  sec.append(group, el('p', 'sheet-muted', '服务器上的本地图片（截图、生成的图表）总是直接显示。'));
  return sec;
}

/* ================= concurrency ================= */

const PER_RUN_MB = 400;

function runSection() {
  const sec = section('同时进行的回复');
  const row = el('div', 'inline-row');
  const sel = el('select');
  sel.id = 'max-runs';
  sel.setAttribute('aria-label', '最多同时进行的回复数');
  const info = el('p', 'sheet-muted', '读取中…');
  row.append(el('label', 'run-label', '最多'), sel, el('span', '', '个'));
  sec.append(row, info);
  (async () => {
    let sys;
    try { sys = await h.api('/api/system'); } catch (err) { if (err.status !== 401) info.textContent = err.message; return; }
    for (let n = 1; n <= sys.maxRunsCap; n += 1) { const o = el('option', '', String(n)); o.value = String(n); sel.append(o); }
    sel.value = String(sys.maxRuns);
    const gb = (mb) => (mb / 1024).toFixed(1);
    const suggest = sys.memAvailableMb ? Math.max(1, Math.min(sys.maxRunsCap, Math.floor((sys.memAvailableMb + sys.activeRuns * PER_RUN_MB) / PER_RUN_MB))) : null;
    info.textContent = `超过上限的新消息会提示稍后再试，到点的定时任务会顺延（最多 30 分钟）。每条进行中的回复约占 300–400 MB 内存，浏览器开着时另占约 0.5–1 GB。`
      + (sys.memTotalMb ? `服务器现在可用 ${gb(sys.memAvailableMb)} GB / 共 ${gb(sys.memTotalMb)} GB，进行中 ${sys.activeRuns} 个${suggest ? `，按当前内存估算建议不超过 ${suggest} 个` : ''}。内存不够时 Linux 会直接杀掉进程（没有 swap）。` : '');
    sel.addEventListener('change', async () => {
      sel.disabled = true;
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { maxRuns: Number(sel.value) } });
        h.setPrefs(prefs);
        h.toast(`最多同时 ${prefs.maxRuns} 个回复`);
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
        sel.value = String(sys.maxRuns);
      } finally {
        sel.disabled = false;
      }
    });
  })();
  return sec;
}

/* ================= sharing ================= */

const shareUrl = (token) => `${location.origin}/s/${token}`;

export async function openShare(convId) {
  const dlg = $('share-dialog');
  const body = $('share-body');
  let share = null;
  let busy = false;
  const render = (error = '') => {
    body.replaceChildren();
    if (!share) {
      body.append(el('p', 'dialog-text', '生成一个只读链接，拿到链接的人不用登录就能看到当前这条分支到此刻为止的对话文字。不会包含附件文件、工具的输入输出和授权细节；之后的新消息也不会自动出现在链接里。'));
    } else {
      const row = el('div', 'share-link');
      const input = el('input');
      input.readOnly = true;
      input.value = shareUrl(share.token);
      input.setAttribute('aria-label', '分享链接');
      input.addEventListener('focus', () => input.select());
      row.append(input, button('复制', 'btn btn-primary btn-sm', async () => {
        try { await navigator.clipboard.writeText(input.value); h.toast('链接已复制'); } catch { input.select(); h.toast('请手动复制'); }
      }, 'copy'));
      body.append(row, el('p', 'sheet-muted', `快照时间 ${when(share.updatedAt)} · ${share.messageCount} 条消息。对话之后有新内容，可以点“更新为当前内容”，链接不变。`));
    }
    if (error) body.append(el('p', 'sheet-error', error));
    const actions = el('div', 'share-actions');
    if (share) {
      const stop = button('停止分享', 'btn btn-ghost danger-text', () => act('DELETE', '已停止分享，旧链接失效'));
      actions.append(stop, el('span', 'spacer'));
    }
    actions.append(button('关闭', 'btn btn-ghost', () => dlg.close()));
    const main = button(share ? '更新为当前内容' : '创建链接', 'btn btn-primary', () => act('POST', share ? '已更新' : '链接已创建'), share ? 'refresh' : 'share');
    actions.append(main);
    for (const b of actions.querySelectorAll('button')) b.disabled = busy;
    body.append(actions);
  };
  const act = async (method, okText) => {
    busy = true;
    render();
    try {
      share = (await h.api(`/api/conversations/${convId}/share`, { method, body: method === 'POST' ? {} : undefined })).share;
      h.toast(okText);
      busy = false;
      render();
    } catch (err) {
      busy = false;
      if (err.status !== 401) render(err.message);
    }
  };
  body.replaceChildren(el('p', 'dialog-text', '读取中…'));
  if (!dlg.open) dlg.showModal();
  try {
    share = (await h.api(`/api/conversations/${convId}/share`)).share;
    render();
  } catch (err) {
    if (err.status !== 401) render(err.message);
  }
}

async function renderProviders(container) {
  container.replaceChildren();
  try {
    const { providers, active } = await h.api('/api/providers');
    if (providers.length > 1) {
      const sec = section('新对话默认的 AI 服务');
      const group = el('div', 'perm-list');
      group.setAttribute('role', 'radiogroup');
      group.setAttribute('aria-label', 'AI 服务与账号');
      for (const p of providers) {
        const opt = el('label', 'perm-opt');
        const input = el('input');
        input.type = 'radio'; input.name = 'ai-provider'; input.value = p.id; input.checked = p.active;
        input.disabled = p.remote ? !p.remote.available && !p.active : Boolean(p.availability && !['ready', 'unknown'].includes(p.availability.state));
        input.dataset.available = String(!input.disabled);
        const text = el('span', 'perm-text');
        const desc = p.remote && !p.remote.available ? p.remote.message || '暂不可用' : p.email || '本机已登录账号';
        text.append(el('span', 'perm-label', p.name), el('span', 'perm-desc', desc));
        opt.append(input, text); group.append(opt);
        if (p.availability) {
          const st = el('p', 'sheet-muted', p.availability.message);
          st.setAttribute('role', 'status');
          group.append(st);
          const actions = el('div', 'sheet-section-head');
          const label = p.id === 'codex' ? 'Codex' : 'Antigravity';
          const check = button(`检查 ${label} 连接`, 'link-btn', async () => {
            check.disabled = true;
            check.textContent = '检查中…';
            try {
              const result = await h.api(`/api/providers/${p.id}/check`, { method: 'POST', body: {} });
              h.toast(result.availability.message);
              await h.reloadModels();
              renderProviders(container);
              renderDynamicSettings();
            } catch (err) {
              check.disabled = false; check.textContent = `检查 ${label} 连接`;
              if (err.status !== 401) h.toast(err.message);
            }
          });
          const web = el('a', 'link-btn', p.webLabel || `打开 ${label} 网页`);
          web.href = p.webUrl; web.target = '_blank'; web.rel = 'noopener noreferrer';
          actions.append(check, web); group.append(actions);
        }
        input.addEventListener('change', async () => {
          if (!input.checked) return;
          group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
          try {
            const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: p.machine ? { runtime: p.id } : { provider: p.id } });
            h.setPrefs(prefs);
            await h.reloadModels();
            h.toast(`新对话将默认使用 ${p.name}；已有对话和定时任务不变`);
            await renderProviders(container);
            loadAccount(false, h.defaultRuntime());
          } catch (err) {
            input.checked = false;
            const old = group.querySelector(`input[value="${CSS.escape(active)}"]`);
            if (old) old.checked = true;
            group.querySelectorAll('input').forEach((x) => { x.disabled = x.dataset.available !== 'true'; });
            if (err.status !== 401) h.toast(err.message);
            renderDynamicSettings();
          }
        });
      }
      sec.append(group, el('p', 'sheet-muted', '这里只决定新对话从哪个服务开始。每个对话、每个定时任务都固定在自己的服务和账号上，切换这里不会改动它们。想查看其他服务的实时配额，直接点下方“用量”里的服务胶囊即可，不用切默认服务。'));
      container.append(sec);
    }
  } catch { /* Older servers only have Claude accounts. */ }
  await renderClaudeAccounts(container);
}

async function renderClaudeAccounts(container) {
  let accounts;
  try {
    accounts = (await h.api('/api/claude-accounts')).accounts;
  } catch {
    return;
  }
  if (accounts.length < 2) return;
  const sec = section('新对话默认的 Claude 账号');
  const group = el('div', 'perm-list');
  group.setAttribute('role', 'radiogroup');
  group.setAttribute('aria-label', '新对话默认的 Claude 账号');
  for (const a of accounts) {
    const opt = el('label', 'perm-opt');
    const r = el('input');
    r.type = 'radio';
    r.name = 'claude-account';
    r.value = a.id;
    r.checked = a.active;
    const text = el('span', 'perm-text');
    const desc = [a.email, a.plan, a.sharedHistory ? '共享对话记录和记忆' : '独立对话记录（跨号续聊会附带可见文字）'].filter(Boolean).join(' · ');
    text.append(el('span', 'perm-label', a.name), el('span', 'perm-desc', desc));
    opt.append(r, text);
    r.addEventListener('change', async () => {
      if (!r.checked) return;
      group.querySelectorAll('input').forEach((x) => { x.disabled = true; });
      try {
        await h.api('/api/prefs', { method: 'PUT', body: { claudeAccount: a.id } });
        await h.reloadModels();
        h.toast(`新的 Claude 对话将默认使用“${a.name}”；已有对话和定时任务不变`);
        await renderProviders(container);
        loadAccount(false, `claude:${a.id}`);
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
        group.querySelectorAll('input').forEach((x) => { x.disabled = false; });
        const cur = accounts.find((x) => x.active);
        if (cur) group.querySelector(`input[value="${CSS.escape(cur.id)}"]`).checked = true;
      }
    });
    group.append(opt);
  }
  sec.append(group, el('p', 'sheet-muted', '只显示已实际登录的 Claude 账号。这里只决定新对话用哪个账号；已有对话和定时任务各自保持原来的账号。'));
  container.append(sec);
}

async function renderAccountLinks(container) {
  let links;
  try {
    links = (await h.api('/api/account-links')).links;
  } catch {
    return;
  }
  if (!links.length) return;
  const sec = section('切换站点');
  const list = el('div', 'account-links');
  for (const link of links) {
    const current = new URL(link.url).host === location.host;
    const item = el(current ? 'span' : 'a', `account-link${current ? ' current' : ''}`);
    if (!current) item.href = link.url;
    item.append(el('span', '', link.name), el('span', 'account-link-note', current ? '当前' : new URL(link.url).host));
    list.append(item);
  }
  sec.append(list, el('p', 'sheet-muted', '每个站点是独立的 MambaBot，会话、记忆和定时任务互不相通；第一次进入需要单独登录。'));
  container.append(sec);
}

async function renderSharesSection(container) {
  const sec = section('已分享的对话');
  container.append(sec);
  let list;
  try {
    list = (await h.api('/api/shares')).shares;
  } catch (err) {
    if (err.status !== 401) sec.append(el('p', 'sheet-error', err.message));
    return;
  }
  if (!list.length) {
    sec.append(el('p', 'sheet-muted', '还没有分享过对话。在对话的“⋯”菜单里选“分享”即可生成只读链接。'));
    return;
  }
  const ul = el('ul', 'share-list');
  for (const s of list) {
    const li = el('li', 'share-item');
    const a = el('a', '', s.title);
    a.href = shareUrl(s.token);
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    li.append(a, el('span', '', when(s.updatedAt)), button('停止分享', 'link-btn danger-text', async () => {
      try {
        await h.api(`/api/shares/${s.token}`, { method: 'DELETE' });
        h.toast('已停止分享');
        li.remove();
        if (!ul.children.length) ul.replaceWith(el('p', 'sheet-muted', '没有正在分享的对话。'));
      } catch (err) {
        if (err.status !== 401) h.toast(err.message);
      }
    }));
    ul.append(li);
  }
  sec.append(ul);
}

/* ================= /status: context window and spend ================= */

const CATEGORY_LABEL = {
  system_prompt: '系统提示', system_tools: '系统工具', memory_files: '记忆文件', skills: '技能',
  messages: '对话消息', mcp_tools: 'MCP 工具', custom_agents: '自定义代理', autocompact_buffer: '自动压缩预留', free_space: '剩余空间',
};
const tokens = (n) => (n === null || n === undefined ? '—' : n >= 1e6 ? `${+(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${+(n / 1000).toFixed(1)}k` : String(n));
const usd = (c) => `$${c < 1 ? c.toFixed(4) : c.toFixed(2)}`;

const status = { convId: null, data: null, error: '', loading: false };

export function openStatus(convId) {
  const id = convId || h.currentConv()?.id || null;
  const dlg = $('status-dialog');
  if (status.convId !== id) status.data = null;
  status.convId = id;
  if (!dlg.open) dlg.showModal();
  renderStatusSheet();
  if (id) loadStatus();
}

async function loadStatus() {
  const id = status.convId;
  status.loading = true;
  status.error = '';
  renderStatusSheet();
  try {
    const data = await h.api(`/api/conversations/${id}/status`);
    if (status.convId === id) status.data = data;
  } catch (err) {
    if (err.status === 401) return;
    if (status.convId === id) status.error = err.message;
  } finally {
    if (status.convId === id) {
      status.loading = false;
      renderStatusSheet();
    }
  }
}

function renderStatusSheet() {
  const body = $('status-body');
  body.replaceChildren();
  if (!status.convId) {
    body.append(el('p', 'sheet-muted', '当前还没有对话。发出第一条消息后，这里会显示上下文占用和花费。'));
    return;
  }
  const { data, error, loading } = status;
  const refresh = button(loading ? '读取中…' : '刷新', 'link-btn', () => loadStatus());
  refresh.disabled = loading;
  const ctxSec = section('上下文', el('span', 'sheet-meta', data ? `更新于 ${when(data.fetchedAt)}` : ''), refresh);
  if (error) ctxSec.append(el('p', 'sheet-error', `读取失败：${error}`));
  if (!data && !error) ctxSec.append(el('p', 'sheet-muted', h.currentRuntime()?.provider === 'claude' || !h.currentRuntime() ? '正在读取…（会短暂启动一次 Claude Code，不调用模型）' : '正在读取…'));
  const ctx = data?.context;
  if (data && !ctx) ctxSec.append(el('p', 'sheet-muted', data.contextError || '暂无上下文数据'));
  if (ctx) {
    const pct = ctx.percentage ?? (ctx.maxTokens ? Math.round((ctx.totalTokens / ctx.maxTokens) * 100) : 0);
    const row = el('div', 'usage-row');
    const top = el('div', 'usage-top');
    top.append(el('span', 'usage-name', `${tokens(ctx.totalTokens)} / ${tokens(ctx.maxTokens)} tokens`), el('span', 'usage-pct', `已用 ${pct}%`));
    const bar = el('div', 'usage-bar');
    bar.setAttribute('role', 'progressbar');
    bar.setAttribute('aria-label', '上下文占用');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(pct));
    const fill = el('span', `usage-fill${pct >= 90 ? ' crit' : pct >= 75 ? ' warn' : ''}`);
    fill.style.width = `${Math.min(100, pct)}%`;
    bar.append(fill);
    row.append(top, bar);
    ctxSec.append(row);
    const dl = el('dl', 'kv');
    const model = data.model.resolvedModel || ctx.model;
    dl.append(el('dt', '', '模型'), el('dd', '', `${data.model.displayName}${model && model !== data.model.displayName ? `（${model}）` : ''}`));
    dl.append(el('dt', '', '最大上下文'), el('dd', '', `${(ctx.maxTokens ?? 0).toLocaleString()} tokens`));
    for (const c of ctx.categories || []) {
      if (c.kind === 'deferred' || (!c.tokens && c.kind !== 'free')) continue;
      dl.append(el('dt', '', CATEGORY_LABEL[c.id] || c.name), el('dd', '', `${tokens(c.tokens)}`));
    }
    ctxSec.append(dl);
  }
  if (data?.running) ctxSec.append(el('p', 'sheet-muted', '回复进行中：显示的是这条回复开始之前的上下文。'));
  if (data?.lastCompact) {
    ctxSec.append(el('p', 'sheet-muted', `当前分支已压缩 ${data.compactions} 次，最近一次在${when(data.lastCompact.at)}。`));
  }
  const cur = h.currentConv();
  const rtFeatures = (data?.runtime && runtimeOf(data.runtime)?.features) || h.currentRuntime()?.features;
  const canCompact = data?.hasSession && cur?.id === status.convId && !cur.live && !data.running && rtFeatures?.compact !== false;
  const compactRow = el('div', 'status-actions');
  const compact = button('压缩上下文', 'btn btn-ghost btn-sm', () => {
    $('status-dialog').close();
    h.sendCommand('/compact');
  }, 'collapse');
  compact.disabled = !canCompact;
  compactRow.append(compact, el('span', 'sheet-muted', rtFeatures?.compact === false
    ? '当前服务由 CLI 自动管理会话上下文。'
    : '把较早的对话总结成摘要，释放上下文空间。也可以在输入框发送 /compact，后面可以跟上要保留的重点。'));
  ctxSec.append(compactRow);
  body.append(ctxSec);

  const spendSec = section('花费');
  if (data) {
    const { branch, cli } = data.spend;
    const dl = el('dl', 'kv');
    if (cli && cli.missing < cli.sessions) {
      dl.append(el('dt', '', '本对话累计'), el('dd', '', `${usd(cli.costUsd)}（含所有分支）`));
    }
    const recorded = branch.replies - branch.unrecorded;
    const planOnly = data.provider === 'codex' || data.provider === 'gemini';
    dl.append(el('dt', '', '当前分支'), el('dd', '', recorded ? (planOnly && !branch.costUsd ? `${recorded} 条回复有记录` : `${usd(branch.costUsd)}（${recorded} 条回复有记录）`) : `共 ${branch.replies} 条回复（按套餐额度计入）`));
    if (recorded) dl.append(el('dt', '', '当前分支 tokens'), el('dd', '', `输入 ${tokens(branch.inputTokens)} · 输出 ${tokens(branch.outputTokens)} · 缓存读 ${tokens(branch.cacheReadTokens)} · 缓存写 ${tokens(branch.cacheWriteTokens)}`));
    spendSec.append(dl);
    if (cli && cli.missing < cli.sessions) {
      spendSec.append(el('p', 'sheet-muted', `“本对话累计”是 Claude Code 在会话记录里记下的总数（与终端 /cost 同源）${cli.missing ? `，有 ${cli.missing} 个会话记录缺失，未计入` : ''}。`));
    }
    spendSec.append(el('p', 'sheet-muted', data.provider === 'codex'
      ? 'Codex 回复按 ChatGPT 套餐额度消耗，只记录 tokens，不折算金额。'
      : data.provider === 'gemini'
      ? 'Antigravity 回复按 Google AI 套餐额度消耗，不折算单次 API 金额；实时配额可在“用量与设置”查看。'
      : '金额是 Claude Code 按 API 标价折算的等价费用。用订阅账号登录时不按这个金额扣费，实际消耗看套餐额度。'));
    spendSec.append(button('查看套餐用量', 'link-btn', () => { $('status-dialog').close(); openSettings(); }));
  } else {
    spendSec.append(el('p', 'sheet-muted', error ? '—' : '正在读取…'));
  }
  body.append(spendSec);
}

/* ================= "/" command palette ================= */

const WEB_COMMANDS = [
  { name: 'new', description: '新建对话', run: () => h.newChat() },
  { name: 'clear', description: '开始新对话（网页端每个对话的上下文相互独立）', run: () => h.newChat() },
  { name: 'model', description: '选择模型和推理强度', run: () => h.openModelPop() },
  { name: 'effort', description: '调整推理强度', run: () => h.openModelPop() },
  { name: 'btw', argumentHint: '<问题>', description: '旁路提问：在右侧“提问”面板马上回答，不打断正在进行的任务，也不进入对话上下文', needs: 'btw', mod: 'side', run: () => h.setComposer('/btw ') },
  { name: 'compact', description: '压缩当前对话的上下文（总结较早的内容，释放空间）', needs: 'compact', run: () => h.sendCommand('/compact') },
  { name: 'status', description: '查看上下文占用、最大上下文和本对话花费', run: () => openStatus() },
  { name: 'context', description: '同 /status：上下文占用明细', needs: 'context', run: () => openStatus() },
  { name: 'cost', description: '同 /status：本对话花费', run: () => openStatus() },
  { name: 'usage', description: '查看各服务用量、重置时间和账号', run: () => openSettings() },
  { name: 'ui', description: '自定义界面布局、极简/专业预设与功能模块开关', run: () => openSettings('ui') },
  { name: 'help', description: '向 AI 询问 MambaBot 的全部功能与定制方式', run: () => h.askAi?.('介绍一下 MambaBot 当前有哪些功能，以及怎么帮你定制界面布局') },
  { name: 'tasks', description: '查看和管理定时任务', mod: 'tasks', run: () => openTasks() },
  { name: 'todo', description: '打开待办清单（用户中心）', mod: 'todos', run: () => openCenter('todos') },
  { name: 'today', description: '打开今天的每日任务（用户中心）', mod: 'daily', run: () => openCenter('daily') },
  { name: 'rename', description: '重命名当前对话', run: () => h.renameCurrent() },
  { name: 'browser', description: '打开云端浏览器面板', mod: 'browser', run: () => h.openBrowser() },
  { name: 'upload', description: '上传文件或图片', run: () => h.pickFiles() },
];

const HIDDEN = new Set([
  'color', 'focus', 'heapdump', 'config', 'autocompact', 'reload-plugins', 'reload-skills', 'auto-mode-setup',
  'agents', 'extra-usage', 'usage-credits', 'output-style', 'mcp', 'fast', 'loop', 'schedule', 'ultrareview',
  'workflow-launch-exec', 'remote-workflow', 'import', 'heap',
]);

const palette = { cli: null, cliFor: null, loading: false, items: [], active: 0, open: false };

async function loadCommands() {
  const rt = h.currentRuntime()?.id || '';
  if ((palette.cli && palette.cliFor === rt) || palette.loading) return;
  palette.loading = true;
  try {
    palette.cli = (await h.api(`/api/commands${rt ? `?runtime=${encodeURIComponent(rt)}` : ''}`)).commands;
  } catch {
    palette.cli = [];
  } finally {
    palette.cliFor = rt;
    palette.loading = false;
    updatePalette();
  }
}

function allCommands() {
  const features = h.currentRuntime()?.features;
  const webCommands = WEB_COMMANDS.filter((c) => (!c.needs || !features || features[c.needs]) && (!c.mod || isModuleEnabled(c.mod)));
  const web = new Set(WEB_COMMANDS.map((c) => c.name));
  const cli = (palette.cli || []).filter((c) => !HIDDEN.has(c.name) && !web.has(c.name));
  return [...webCommands.map((c) => ({ ...c, web: true })), ...cli];
}

function query() {
  const m = h.input().value.match(/^\/([\w:.-]*)$/);
  return m ? m[1].toLowerCase() : null;
}

function updatePalette() {
  const q = query();
  const pop = $('slash-pop');
  if (q === null) { closePalette(); return; }
  if (!palette.cli || palette.cliFor !== (h.currentRuntime()?.id || '')) loadCommands();
  const all = allCommands();
  const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = all.filter((c) => !c.name.toLowerCase().startsWith(q) && (c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)));
  palette.items = [...starts, ...contains].slice(0, 40);
  palette.active = Math.min(palette.active, Math.max(0, palette.items.length - 1));
  pop.replaceChildren();
  if (!palette.items.length) {
    pop.append(el('p', 'slash-empty', palette.loading ? '正在读取指令…' : '没有匹配的指令'));
  }
  palette.items.forEach((c, i) => {
    const opt = el('div', `slash-opt${i === palette.active ? ' active' : ''}`);
    opt.id = `slash-${i}`;
    opt.setAttribute('role', 'option');
    opt.setAttribute('aria-selected', String(i === palette.active));
    const top = el('div', 'slash-top');
    top.append(el('span', 'slash-name', `/${c.name}`));
    if (c.argumentHint) top.append(el('span', 'slash-hint', c.argumentHint));
    if (c.web) top.append(el('span', 'slash-badge', '网页'));
    opt.append(top, el('div', 'slash-desc', c.description));
    opt.addEventListener('mousedown', (e) => e.preventDefault());
    opt.addEventListener('click', () => choose(i));
    pop.append(opt);
  });
  pop.hidden = false;
  palette.open = true;
  h.input().setAttribute('aria-expanded', 'true');
  h.input().setAttribute('aria-activedescendant', palette.items.length ? `slash-${palette.active}` : '');
  pop.querySelector('.slash-opt.active')?.scrollIntoView({ block: 'nearest' });
}

function closePalette() {
  $('slash-pop').hidden = true;
  palette.open = false;
  palette.active = 0;
  h.input().setAttribute('aria-expanded', 'false');
  h.input().removeAttribute('aria-activedescendant');
}

function choose(i) {
  const c = palette.items[i];
  if (!c) return;
  closePalette();
  if (c.web) {
    h.setComposer('');
    c.run();
  } else {
    h.setComposer(`/${c.name} `);
  }
}

function onKeydown(e) {
  if (!palette.open || e.isComposing || e.keyCode === 229) return;
  const n = palette.items.length;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!n) return;
    palette.active = (palette.active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
    updatePalette();
  } else if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') {
    if (!n) return;
    choose(palette.active);
  } else if (e.key === 'Escape') {
    closePalette();
  } else {
    return;
  }
  e.preventDefault();
  e.stopPropagation();
}

/* ================= "+" menu ================= */

export function openPlusMenu(anchor) {
  const items = [
    { icon: 'file', label: '上传文件或图片', run: () => h.pickFiles() },
    { icon: 'slash', label: '指令', run: () => h.setComposer('/') },
    { icon: 'folder', label: '文件', mod: 'files', run: () => h.openFiles() },
    { icon: 'terminal', label: '终端', mod: 'terminal', run: () => h.openTerminal() },
    { icon: 'globe', label: '浏览器', mod: 'browser', run: () => h.openBrowser() },
    { icon: 'question', label: '旁路提问', mod: 'side', run: () => h.openSide() },
    { icon: 'user', label: '用户中心', show: isModuleEnabled('daily') || isModuleEnabled('todos'), run: () => openCenter() },
    { icon: 'clock', label: '定时任务', mod: 'tasks', run: () => openTasks() },
    { icon: 'monitor', label: '设备监控', mod: 'monitor', run: () => openMonitor() },
    { icon: 'collapse', label: '上下文与花费', run: () => openStatus() },
    { icon: 'sliders', label: '界面与布局', run: () => openSettings('ui') },
    { icon: 'gauge', label: '用量与设置', run: () => openSettings() },
  ].filter((x) => (!x.mod || isModuleEnabled(x.mod)) && x.show !== false);
  h.openMenu(anchor, items);
}

/* ================= wiring ================= */

export function initExtras(hooks) {
  h = hooks;
  initTasks(hooks);
  const input = h.input();
  input.setAttribute('aria-controls', 'slash-pop');
  input.setAttribute('aria-autocomplete', 'list');
  input.addEventListener('input', () => { palette.active = 0; updatePalette(); });
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) closePalette(); }, 150));
  input.form.addEventListener('keydown', onKeydown, true);
  const viewer = $('image-viewer');
  viewer.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || !e.target.closest('.viewer-bar, .viewer-nav')) viewer.close();
  });
  viewer.addEventListener('close', () => { $('viewer-img').removeAttribute('src'); });
  for (const id of ['settings-dialog', 'tasks-dialog', 'status-dialog']) {
    const dlg = $(id);
    dlg.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
    });
    dlg.addEventListener('close', () => {
      if (id === 'tasks-dialog') stopTasksPoll();
      if (id === 'settings-dialog') settings.ctrl?.abort();
    });
  }
}
