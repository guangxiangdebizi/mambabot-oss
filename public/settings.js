// Structured 5-category Settings shell (#settings-dialog).
// Desktop (wide + fine pointer): clean 2-column window with 212px left sidebar & focused right pane.
// Mobile / touch / narrow: iOS/ChatGPT-style 5-row directory -> drill-down detail page with ‹ 设置 back.
// Lazy-renders ONLY the active category so opening Settings never triggers an 8-API request storm.
import { icon } from './icons.js';
import { el } from './dom.js';
import { machinesSection } from './machines.js';
import { getUiConfig, onUiConfigChange } from './ui-prefs.js';
import { getVersionState, hasVersionBadge, onVersionChange, versionBadgeText } from './version.js';
import { appearanceSection, behaviorSettingsSection, logoutSafeSection, memorySettingsSection } from './ui-customizer.js';
import {
  accountLinksSection, concurrencySection, notifySection, permissionSection,
  providersSection, remoteImagesSection, sharesSection,
} from './settings-sections.js';
import { versionSettingsSection } from './version.js';
import { pushChannelsSection } from './notify-ui.js';
import { authSecuritySection, policyAuditSection } from './security-ui.js';
import { doctorSection, extensionsSection } from './ecosystem-ui.js';
import { trackEvent } from './behavior.js';

const $ = (id) => document.getElementById(id);
const WIDE = window.matchMedia('(min-width: 820px)');
const FINE = window.matchMedia('(hover: hover) and (pointer: fine)');

const PERM_NAMES = { manual: '逐条确认', acceptEdits: '自动改文件', auto: '自动判断', bypassPermissions: '完全放行' };
const PRESET_NAMES = { simple: '极简对话', standard: '标准工作台', pro: '专业极客', custom: '自定义布局' };
const GUIDANCE_NAMES = { auto: '自动退隐', always: '显示引导', quiet: '极简静默' };

const TAB_ALIAS = { ui: 'appearance', layout: 'appearance', permission: 'security', privacy: 'security', version: 'about', account: 'about', machines: 'connections' };

const TABS = [
  {
    id: 'appearance',
    title: '外观与布局',
    icon: 'sliders',
    summary: () => {
      const c = getUiConfig();
      return `${PRESET_NAMES[c.preset] || '标准工作台'} · ${GUIDANCE_NAMES[c.guidance?.mode] || '自动退隐'}`;
    },
    build: (sec, h) => [appearanceSection(sec, h)],
  },
  {
    id: 'ai',
    title: 'AI 服务与记忆',
    icon: 'sparkles',
    summary: (h) => {
      const def = h.runtimes?.().find((r) => r.id === h.defaultRuntime?.());
      const memOn = getUiConfig().memory?.enabled !== false;
      return `${def?.short || def?.name || '默认 AI'} · ${memOn ? '共享记忆开启' : '共享记忆关闭'}`;
    },
    build: (sec, h) => [providersSection(sec, h), concurrencySection(sec, h), extensionsSection(sec, h), memorySettingsSection(sec, h)],
  },
  {
    id: 'security',
    title: '权限与安全',
    icon: 'shield',
    summary: (h) => `权限：${PERM_NAMES[h.prefs?.().permissionMode || 'auto'] || '自动判断'} · 策略、审计与分享`,
    build: (sec, h) => [permissionSection(sec, h), policyAuditSection(sec, h), remoteImagesSection(sec, h), sharesSection(sec, h), behaviorSettingsSection(sec, h)],
  },
  {
    id: 'connections',
    title: '连接与通知',
    icon: 'monitor',
    summary: () => '系统通知、外推通道、远程机器与多站点',
    build: (sec, h) => [notifySection(sec, h), pushChannelsSection(sec, h), machinesSection(sec), accountLinksSection(sec, h)],
  },
  {
    id: 'about',
    title: '版本与账户',
    icon: 'info',
    badge: () => hasVersionBadge(),
    summary: () => {
      const v = getVersionState();
      const b = versionBadgeText(v);
      return b || (v?.tag ? `${v.tag} · 更新日志与账户` : '版本信息、更新日志与退出');
    },
    build: (sec, h) => [versionSettingsSection(sec, h), doctorSection(sec, h), authSecuritySection(sec, h), logoutSafeSection(sec, h)],
  },
];

let h = null;
let dlg = null;
let activeTab = 'appearance';
let mobileView = 'list'; // 'list' | 'detail'
let cleanups = [];

function isWide() {
  return WIDE.matches && FINE.matches;
}

function section(title, ...extra) {
  const s = el('section', 'set-section');
  const head = el('div', 'sheet-section-head');
  head.append(el('h3', 'sheet-h', title), ...extra);
  s.append(head);
  return s;
}

function clearPaneCleanups() {
  for (const fn of cleanups) {
    try { fn(); } catch { /* ignore */ }
  }
  cleanups = [];
}

function renderSidebar() {
  const nav = $('settings-nav');
  if (!nav) return;
  const items = [];
  const head = el('div', 'set-nav-head');
  head.append(el('strong', '', '设置'));
  items.push(head);

  const list = el('div', 'set-nav-list');
  list.setAttribute('role', 'tablist');
  list.setAttribute('aria-orientation', 'vertical');
  for (const tab of TABS) {
    const b = el('button', 'set-nav-item');
    b.type = 'button';
    b.dataset.tab = tab.id;
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(tab.id === activeTab));
    b.tabIndex = tab.id === activeTab ? 0 : -1;
    b.append(icon(tab.icon, 17), el('span', 'set-nav-label', tab.title));
    if (tab.badge?.()) {
      const dot = el('span', `set-nav-dot${getVersionState()?.updateAvailable ? ' warn' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      b.append(dot);
    }
    b.addEventListener('click', () => selectTab(tab.id));
    list.append(b);
  }
  items.push(list);
  nav.replaceChildren(...items);
}

function renderMobileDirectory() {
  const body = $('settings-body');
  clearPaneCleanups();
  const list = el('div', 'set-dir');
  for (const tab of TABS) {
    const row = el('button', 'set-dir-row');
    row.type = 'button';
    row.dataset.tab = tab.id;
    const ico = el('span', 'set-dir-ico');
    ico.append(icon(tab.icon, 18));
    const text = el('span', 'set-dir-text');
    text.append(el('span', 'set-dir-title', tab.title), el('span', 'set-dir-sub', tab.summary(h)));
    const right = el('span', 'set-dir-right');
    if (tab.badge?.()) {
      const dot = el('span', `set-nav-dot${getVersionState()?.updateAvailable ? ' warn' : ''}`);
      dot.setAttribute('aria-hidden', 'true');
      right.append(dot);
    }
    right.append(icon('chevron-right', 16));
    row.append(ico, text, right);
    row.addEventListener('click', () => {
      activeTab = tab.id;
      mobileView = 'detail';
      trackEvent('settings_tab', tab.id);
      renderSettings();
    });
    list.append(row);
  }
  body.replaceChildren(list);
  body.scrollTop = 0;
}

function renderActivePane() {
  const body = $('settings-body');
  clearPaneCleanups();
  const tab = TABS.find((t) => t.id === activeTab) || TABS[0];
  const pane = el('div', 'set-pane');
  const nodes = tab.build(section, h);
  for (const n of nodes) {
    if (n?._cleanup) cleanups.push(n._cleanup);
    pane.append(n);
  }
  body.replaceChildren(pane);
  body.scrollTop = 0;
}

function renderSettings() {
  if (!dlg) return;
  const wide = isWide();
  const tab = TABS.find((t) => t.id === activeTab) || TABS[0];
  dlg.dataset.layout = wide ? 'wide' : 'compact';
  $('settings-nav').hidden = !wide;

  const backBtn = $('settings-back');
  const showBack = !wide && mobileView === 'detail';
  if (backBtn) backBtn.hidden = !showBack;
  $('settings-title').textContent = (wide || mobileView === 'detail') ? tab.title : '设置';

  if (wide) {
    renderSidebar();
    renderActivePane();
  } else if (mobileView === 'list') {
    renderMobileDirectory();
  } else {
    renderActivePane();
  }
}

function selectTab(id) {
  if (activeTab === id && (isWide() || mobileView === 'detail')) return;
  activeTab = id;
  if (!isWide()) mobileView = 'detail';
  trackEvent('settings_tab', id);
  renderSettings();
}

export function openSettings(focus = null) {
  if (!dlg) return;
  const normalized = focus ? (TAB_ALIAS[focus] || focus) : null;
  const matched = normalized && TABS.find((t) => t.id === normalized);
  if (matched) {
    activeTab = matched.id;
    mobileView = 'detail';
  } else {
    activeTab = activeTab || 'appearance';
    mobileView = isWide() ? 'detail' : 'list';
  }
  if (!dlg.open) dlg.showModal();
  renderSettings();
}

export function initSettings(hooks) {
  h = hooks;
  dlg = $('settings-dialog');
  if (!dlg) return;

  $('settings-back')?.addEventListener('click', () => {
    mobileView = 'list';
    renderSettings();
  });
  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', clearPaneCleanups);

  $('settings-nav')?.addEventListener('keydown', (e) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const items = [...$('settings-nav').querySelectorAll('[role="tab"]')];
    const i = items.indexOf(document.activeElement);
    if (i < 0) return;
    e.preventDefault();
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
    items[next].focus();
    items[next].click();
  });

  const onMedia = () => { if (dlg.open) renderSettings(); };
  WIDE.addEventListener('change', onMedia);
  FINE.addEventListener('change', onMedia);
  const refreshBadges = () => {
    if (!dlg.open) return;
    if (isWide()) renderSidebar();
    else if (mobileView === 'list') renderMobileDirectory();
  };
  onVersionChange(refreshBadges);
  onUiConfigChange(refreshBadges);
}
