// Structured 5-category Settings shell (#settings-dialog) with L1 -> L2 -> L3 Drilldown.
// Desktop (wide + fine pointer): 212px sidebar + right pane stack (L2 Overview -> L3 Sub-pages).
// Mobile / touch / narrow: full L1 Directory -> L2 Overview -> L3 Sub-page stack with scroll restore.
// Heavy APIs (extensions, doctor, shares, policy/audit, push channels, machines, auth sessions, changelog)
// lazy-load ONLY when entering their dedicated L3 sub-page.
import { icon } from './icons.js';
import { el } from './dom.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';
import { machinesSection } from './machines.js';
import { getUiConfig, onUiConfigChange } from './ui-prefs.js';
import {
  changelogSubpage, getVersionState, hasVersionBadge, onVersionChange, versionBadgeText, versionSettingsSection,
} from './version.js';
import {
  appearanceSection, behaviorSettingsSection, guidanceDetailsSubpage, layoutEditorSubpage,
  layoutModulesSubpage, logoutSafeSection, memorySettingsSection,
} from './ui-customizer.js';
import {
  accountLinksSection, concurrencySection, notifySection, permissionSection,
  providersSection, remoteImagesSection, sharesSection,
} from './settings-sections.js';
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

const TAB_ALIAS = { ui: 'appearance', layout: 'appearance', permission: 'security', privacy: 'security', version: 'about', account: 'about' };

const SUBPAGES = {
  'layout-editor': { parent: 'appearance', title: '界面控件与插槽布局', build: (sec, h, nav) => [layoutEditorSubpage(sec, h, nav)] },
  'layout-modules': { parent: 'appearance', title: '布局密度与功能模块', build: (sec, h, nav) => [layoutModulesSubpage(sec, h, nav)] },
  'guidance-details': { parent: 'appearance', title: '引导退隐与显示细节', build: (sec, h, nav) => [guidanceDetailsSubpage(sec, h, nav)] },
  extensions: { parent: 'ai', title: '扩展、MCP 与技能', build: (sec, h) => [extensionsSection(sec, h)] },
  'memory-cfg': { parent: 'ai', title: '共享协作记忆与蒸馏', build: (sec, h) => [memorySettingsSection(sec, h)] },
  policy: { parent: 'security', title: '工具权限规则与审计', build: (sec, h) => [policyAuditSection(sec, h)] },
  shares: { parent: 'security', title: '已分享的对话', build: (sec, h) => [sharesSection(sec, h)] },
  behavior: { parent: 'security', title: '本机交互习惯与优化', build: (sec, h) => [behaviorSettingsSection(sec, h)] },
  push: { parent: 'connections', title: '服务端主动推送', build: (sec, h) => [pushChannelsSection(sec, h)] },
  machines: { parent: 'connections', title: '远程机器', build: (sec) => [machinesSection(sec)] },
  changelog: { parent: 'about', title: '更新日志与运行环境', build: (sec, h) => [changelogSubpage(sec, h)] },
  doctor: { parent: 'about', title: '环境健康体检', build: (sec, h) => [doctorSection(sec, h)] },
  'security-auth': { parent: 'about', title: '登录密钥、设备与备份', build: (sec, h) => [authSecuritySection(sec, h)] },
};

const TABS = [
  {
    id: 'appearance',
    title: '外观与布局',
    icon: 'sliders',
    summary: () => {
      const c = getUiConfig();
      return `${PRESET_NAMES[c.preset] || '标准工作台'} · ${GUIDANCE_NAMES[c.guidance?.mode] || '自动退隐'}`;
    },
    build: (sec, h, nav) => [appearanceSection(sec, h, nav)],
  },
  {
    id: 'ai',
    title: 'AI 服务与记忆',
    icon: 'sparkles',
    summary: (h) => {
      const def = h.runtimes?.().find((r) => r.id === h.defaultRuntime?.());
      const memOn = getUiConfig().memory?.enabled !== false;
      return `${def?.short || def?.name || '默认 AI'} · ${memOn ? '记忆开启' : '记忆关闭'}`;
    },
    build: (sec, h, nav) => {
      const memOn = getUiConfig().memory?.enabled !== false;
      return [
        providersSection(sec, h),
        concurrencySection(sec, h),
        drillGroup('扩展与记忆', [
          drillRow({
            iconName: 'sparkles',
            title: '扩展、MCP 与技能',
            subtitle: '管理本机 MCP 服务、技能与全局规则',
            onClick: () => nav.openSub('extensions'),
          }),
          drillRow({
            iconName: 'layers',
            title: '共享协作记忆与蒸馏',
            subtitle: '跨端共享、核心索引注入与定时蒸馏周期',
            value: memOn ? '已开启' : '已关闭',
            onClick: () => nav.openSub('memory-cfg'),
          }),
        ]),
      ];
    },
  },
  {
    id: 'security',
    title: '权限与安全',
    icon: 'shield',
    summary: (h) => `权限：${PERM_NAMES[h.prefs?.().permissionMode || 'auto'] || '自动判断'} · 策略、分享与隐私`,
    build: (sec, h, nav) => {
      const telOn = getUiConfig().telemetry?.enabled !== false;
      return [
        permissionSection(sec, h),
        remoteImagesSection(sec, h),
        drillGroup('策略、分享与习惯', [
          drillRow({
            iconName: 'shield',
            title: '细粒度工具规则与审计日志',
            subtitle: '按工具与关键词定制放行/拒绝，查看授权审计',
            onClick: () => nav.openSub('policy'),
          }),
          drillRow({
            iconName: 'share',
            title: '已分享的对话',
            subtitle: '管理或随时撤销已创建的只读分享链接',
            onClick: () => nav.openSub('shares'),
          }),
          drillRow({
            iconName: 'sliders',
            title: '本机交互习惯与智能优化',
            subtitle: '零云端上传的交互统计与优化建议',
            value: telOn ? '已开启' : '已关闭',
            onClick: () => nav.openSub('behavior'),
          }),
        ]),
      ];
    },
  },
  {
    id: 'connections',
    title: '连接与通知',
    icon: 'monitor',
    summary: () => '系统通知、主动外推、远程机器与多站点',
    build: (sec, h, nav) => [
      notifySection(sec, h),
      drillGroup('主动外推与远程机器', [
        drillRow({
          iconName: 'bell',
          title: '服务端主动推送',
          subtitle: 'Bark / ntfy / 飞书 / 钉钉 / 企微 / Telegram / Webhook',
          onClick: () => nav.openSub('push'),
        }),
        drillRow({
          iconName: 'monitor',
          title: '远程机器 (SSH / SFTP)',
          subtitle: '通过本机 SSH 别名浏览与挂载远程电脑目录',
          onClick: () => nav.openSub('machines'),
        }),
      ]),
      accountLinksSection(sec, h),
    ],
  },
  {
    id: 'about',
    title: '版本与账户',
    icon: 'info',
    badge: () => hasVersionBadge(),
    summary: () => {
      const v = getVersionState();
      return versionBadgeText(v) || (v?.tag ? `${v.tag} · 日志、体检与账户` : '版本信息、体检与退出');
    },
    build: (sec, h, nav) => {
      const v = getVersionState();
      return [
        versionSettingsSection(sec, h),
        drillGroup('日志、体检与安全', [
          drillRow({
            iconName: 'info',
            title: '更新日志与运行环境',
            subtitle: '查看版本变更亮点与各 AI CLI 版本',
            value: v?.tag || '',
            onClick: () => nav.openSub('changelog'),
          }),
          drillRow({
            iconName: 'shield',
            title: '环境健康体检 (Doctor)',
            subtitle: '一键检测引擎、密钥安全、磁盘与网络状态',
            onClick: () => nav.openSub('doctor'),
          }),
          drillRow({
            iconName: 'key',
            title: '登录密钥、在线设备与备份',
            subtitle: '修改网页登录密钥、管理在线设备与全量备份',
            onClick: () => nav.openSub('security-auth'),
          }),
        ]),
        logoutSafeSection(sec, h),
      ];
    },
  },
];

let h = null;
let dlg = null;
let stack = null;
let activeTab = 'appearance';

const isWide = () => WIDE.matches && FINE.matches;

function section(title, ...extra) {
  const s = el('section', 'set-section');
  const head = el('div', 'sheet-section-head');
  head.append(el('h3', 'sheet-h', title), ...extra);
  s.append(head);
  return s;
}

function wrapPane(nodes) {
  const pane = el('div', 'set-pane');
  const fns = [];
  for (const n of nodes) {
    if (!n) continue;
    if (n._cleanup) fns.push(n._cleanup);
    pane.append(n);
  }
  if (fns.length) pane._cleanup = () => { for (const f of fns) { try { f(); } catch { /* ignore */ } } };
  return pane;
}

const navApi = { openSub: (id) => pushSubpage(id) };

function buildCategoryFrame(tabId, backLabel = '设置') {
  const tab = TABS.find((t) => t.id === tabId) || TABS[0];
  return {
    id: `tab:${tab.id}`,
    title: tab.title,
    backLabel,
    render: () => wrapPane(tab.build(section, h, navApi)),
  };
}

function buildSubpageFrame(subId) {
  const sub = SUBPAGES[subId];
  if (!sub) return null;
  const parent = TABS.find((t) => t.id === sub.parent) || TABS[0];
  return {
    id: `sub:${subId}`,
    title: sub.title,
    backLabel: parent.title,
    render: () => wrapPane(sub.build(section, h, navApi)),
  };
}

function pushSubpage(subId) {
  const frame = buildSubpageFrame(subId);
  if (!frame || !stack) return;
  if (stack.top()?.id === frame.id) return;
  trackEvent('settings_sub', subId);
  stack.push(frame);
}

function renderSidebar() {
  const nav = $('settings-nav');
  if (!nav) return;
  const head = el('div', 'set-nav-head');
  head.append(el('strong', '', '设置'));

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
  nav.replaceChildren(head, list);
}

function buildMobileDirectoryFrame() {
  return {
    id: 'dir',
    title: '设置',
    render: () => {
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
          trackEvent('settings_tab', tab.id);
          stack.push(buildCategoryFrame(tab.id, '设置'));
        });
        list.append(row);
      }
      return list;
    },
  };
}

function mountSettings({ openTab = null, openSub = null } = {}) {
  if (!dlg || !stack) return;
  const wide = isWide();
  dlg.dataset.layout = wide ? 'wide' : 'compact';
  $('settings-nav').hidden = !wide;

  if (openSub && SUBPAGES[openSub]) {
    activeTab = SUBPAGES[openSub].parent;
  } else if (openTab) {
    activeTab = openTab;
  }

  if (wide) {
    renderSidebar();
    stack.reset(buildCategoryFrame(activeTab));
    if (openSub && SUBPAGES[openSub]) stack.push(buildSubpageFrame(openSub));
  } else {
    stack.reset(buildMobileDirectoryFrame());
    if (openTab || openSub) {
      stack.push(buildCategoryFrame(activeTab, '设置'));
      if (openSub && SUBPAGES[openSub]) stack.push(buildSubpageFrame(openSub));
    }
  }
}

function selectTab(id) {
  activeTab = id;
  trackEvent('settings_tab', id);
  if (isWide()) {
    renderSidebar();
    stack.reset(buildCategoryFrame(id));
  } else {
    stack.reset(buildMobileDirectoryFrame());
    stack.push(buildCategoryFrame(id, '设置'));
  }
}

export function openSettings(focus = null) {
  if (!dlg) return;
  const normalized = focus ? (TAB_ALIAS[focus] || focus) : null;
  let openTab = null;
  let openSub = null;
  if (normalized && SUBPAGES[normalized]) {
    openSub = normalized;
    openTab = SUBPAGES[normalized].parent;
  } else if (normalized && TABS.some((t) => t.id === normalized)) {
    openTab = normalized;
  }
  if (!dlg.open) dlg.showModal();
  mountSettings({ openTab, openSub });
}

export function initSettings(hooks) {
  h = hooks;
  dlg = $('settings-dialog');
  if (!dlg) return;

  stack = createDrillStack({
    host: $('settings-body'),
    titleEl: $('settings-title'),
    backBtn: $('settings-back'),
    dialog: dlg,
  });

  dlg.addEventListener('click', (e) => {
    if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
  });
  dlg.addEventListener('close', () => stack.reset(null));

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

  const onMedia = () => {
    if (!dlg.open) return;
    const topId = stack.top()?.id || '';
    const subId = topId.startsWith('sub:') ? topId.slice(4) : null;
    const tabId = topId.startsWith('tab:') ? topId.slice(4) : (subId ? SUBPAGES[subId]?.parent : null);
    mountSettings({ openTab: tabId, openSub: subId });
  };
  WIDE.addEventListener('change', onMedia);
  FINE.addEventListener('change', onMedia);

  const refreshChrome = () => {
    if (!dlg.open) return;
    if (isWide()) renderSidebar();
    else if (stack.top()?.id === 'dir') stack.rerender();
  };
  onVersionChange(refreshChrome);
  onUiConfigChange(refreshChrome);
}
