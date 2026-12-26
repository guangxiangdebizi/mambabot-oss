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
  layoutModulesSubpage, memorySettingsSection,
} from './ui-customizer.js';
import {
  accountLinksSection, concurrencySection, notifySection, permissionSection,
  providersSection, remoteImagesSection, sharesSection,
} from './settings-sections.js';
import { pushChannelsSection } from './notify-ui.js';
import { authSecuritySection, policyAuditSection } from './security-ui.js';
import { doctorSection, extensionsSection } from './ecosystem-ui.js';
import { failoverPage, failoverRow } from './failover.js';
import { autoTitlePage, autoTitleRow } from './auto-title.js';
import { replyLanguageSection } from './reply-language.js';
import { voicePage, voiceRow } from './voice-settings.js';
import { agentsPage, agentsSettingsRow } from './agents-settings.js';
import { trackEvent } from './behavior.js';
import { snippetsSection } from './snippets-settings.js';
import { handoffSettingsSection } from './handoff-settings.js';
import { uploadsPage } from './storage.js';
import { getCachedUsageGlance, usagePane } from './usage.js';
import { CLI_SUBPAGES, cliInstallSection, cliRecoverySection } from './cli-settings.js';

const $ = (id) => document.getElementById(id);
const WIDE = window.matchMedia('(min-width: 820px)');
const FINE = window.matchMedia('(hover: hover) and (pointer: fine)');

const PERM_NAMES = { manual: '逐条确认', acceptEdits: '自动改文件', auto: '自动判断', bypassPermissions: '完全放行' };
const PRESET_NAMES = { simple: '极简对话', standard: '标准', pro: '专业极客', custom: '自定义布局' };
const GUIDANCE_NAMES = { auto: '自动退隐', always: '显示引导', quiet: '极简静默' };

const TAB_ALIAS = { quota: 'usage', ui: 'appearance', layout: 'appearance', permission: 'security', privacy: 'security', version: 'about', account: 'about', backup: 'about' };

const SUBPAGES = {
  uploads: { parent: 'usage', title: '上传的文件', build: (_sec, h, nav) => [uploadsPage(h, nav)] },
  'layout-editor': { parent: 'appearance', title: '按钮与菜单布局', build: (sec, h, nav) => [layoutEditorSubpage(sec, h, nav)] },
  'layout-modules': { parent: 'appearance', title: '布局密度与功能模块', build: (sec, h, nav) => [layoutModulesSubpage(sec, h, nav)] },
  'guidance-details': { parent: 'appearance', title: '引导退隐与显示细节', build: (sec, h, nav) => [guidanceDetailsSubpage(sec, h, nav)] },
  failover: { parent: 'ai', title: '额度用完时自动换用', build: (sec, h) => [failoverPage(sec, h)] },
  'auto-title': { parent: 'ai', title: 'AI 自动生成会话标题', build: (sec, h) => [autoTitlePage(sec, h)] },
  voice: { parent: 'ai', title: '语音输入', build: (sec, h) => [voicePage(sec, h)] },
  agents: { parent: 'ai', title: '外部智能体', build: (_sec, h, nav) => [agentsPage(h, nav)] },
  extensions: { parent: 'ai', title: '扩展、MCP 与技能', build: (sec, h) => [extensionsSection(sec, h)] },
  'memory-cfg': { parent: 'ai', title: '共享协作记忆与蒸馏', build: (sec, h) => [memorySettingsSection(sec, h)] },
  snippets: { parent: 'ai', title: '常用 Prompt 模板', build: (sec, h) => [snippetsSection(sec, h)] },
  'handoff-doc': { parent: 'ai', title: '交接文档模板', build: (sec, h) => [handoffSettingsSection(sec, h)] },
  policy: { parent: 'security', title: '工具权限规则与审计', build: (sec, h) => [policyAuditSection(sec, h)] },
  shares: { parent: 'security', title: '已分享的对话', build: (sec, h) => [sharesSection(sec, h)] },
  behavior: { parent: 'security', title: '本机交互习惯与优化', build: (sec, h) => [behaviorSettingsSection(sec, h)] },
  push: { parent: 'connections', title: '服务端主动推送', build: (sec, h) => [pushChannelsSection(sec, h)] },
  machines: { parent: 'connections', title: '远程机器', build: (sec) => [machinesSection(sec)] },
  changelog: { parent: 'about', title: '更新日志与运行环境', build: (sec, h) => [changelogSubpage(sec, h)] },
  doctor: { parent: 'about', title: '环境健康体检', build: (sec, h) => [doctorSection(sec, h)] },
  'security-auth': { parent: 'about', title: '登录密钥与已登录的浏览器', build: (sec, h) => [authSecuritySection(sec, h)] },
  ...CLI_SUBPAGES,
};

const TABS = [
  {
    // Plan usage is read more often than anything else here, so it comes first and is the one home
    // of the quota dashboard (the model picker and the sidebar footer only show readings).
    id: 'usage',
    title: '额度与用量',
    icon: 'gauge',
    summary: (h) => {
      const id = h.defaultRuntime?.();
      const def = h.runtimes?.().find((r) => r.id === id);
      const g = getCachedUsageGlance(id);
      return g ? `${def?.short || def?.name || '默认 AI'} ${g.label} · 历史账本与洞察` : '实时额度、归因账本、时段热力与画像';
    },
    build: (_sec, _h, nav) => {
      trackEvent('usage_open', 'usage');
      return [usagePane(nav)];
    },
  },
  {
    id: 'appearance',
    title: '外观与布局',
    icon: 'sliders',
    summary: () => {
      const c = getUiConfig();
      return `${PRESET_NAMES[c.preset] || '标准'} · ${GUIDANCE_NAMES[c.guidance?.mode] || '自动退隐'}`;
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
        providersSection(sec, h, nav),
        cliInstallSection(sec, h),
        cliRecoverySection(sec, h),
        failoverRow(h, nav),
        agentsSettingsRow(h, nav),
        concurrencySection(sec, h),
        replyLanguageSection(sec, h),
        drillGroup('对话', [
          drillRow({
            iconName: 'languages',
            title: '发送前翻译',
            subtitle: '译为哪种语言、用哪个账号和模型',
            value: h.translateSummary?.() || '',
            onClick: (e) => {
              const row = e.currentTarget.closest('.dd-row');
              h.openTranslateSettings?.({ onClose: () => { const v = row?.querySelector('.dd-value'); if (v) v.textContent = h.translateSummary(); } });
            },
          }),
          autoTitleRow(h, nav),
          voiceRow(h, nav),
        ]),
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
          drillRow({
            iconName: 'braces',
            title: '常用 Prompt 模板',
            subtitle: '输入 /p 或按 Ctrl/⌘ + K 插入',
            onClick: () => nav.openSub('snippets'),
          }),
          drillRow({
            iconName: 'file-text',
            title: '交接文档模板',
            subtitle: '一键让当前 AI 整理交接文档（/handoff）',
            onClick: () => nav.openSub('handoff-doc'),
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
          subtitle: '系统通知 · Bark / ntfy / 飞书 / 钉钉 / 企微 / Telegram / Webhook',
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
    title: '登录与版本',
    icon: 'info',
    badge: () => hasVersionBadge(),
    summary: () => {
      const v = getVersionState();
      return versionBadgeText(v) || (v?.tag ? `${v.tag} · 体检、备份与退出登录` : '版本、体检、备份与退出登录');
    },
    build: (sec, h, nav) => [
      versionSettingsSection(sec, h),
      drillGroup('维护', [
        drillRow({
          iconName: 'history',
          title: '更新日志与运行环境',
          subtitle: '每个版本改了什么，各 AI CLI 的版本',
          onClick: () => nav.openSub('changelog'),
        }),
        drillRow({
          iconName: 'activity',
          title: '环境健康体检',
          subtitle: 'AI 服务、密钥、内存与推送是否正常',
          onClick: () => nav.openSub('doctor'),
        }),
        drillRow({
          iconName: 'download',
          title: '备份全部数据',
          subtitle: '下载 .tar.gz：对话、项目、记忆、待办、定时任务与配置（不含密钥与登录状态）',
          chevron: false,
          onClick: () => {
            const a = el('a');
            a.href = '/api/security/backup';
            a.download = '';
            document.body.append(a);
            a.click();
            a.remove();
          },
        }),
      ]),
      // Signing out lives here and nowhere else: with the login key and the signed-in browsers.
      drillGroup('登录', [
        drillRow({
          iconName: 'key',
          title: '登录密钥与已登录的浏览器',
          subtitle: '改登录密钥、开启两步验证，让其他浏览器退出登录',
          onClick: () => nav.openSub('security-auth'),
        }),
        drillRow({
          iconName: 'logout',
          title: '退出这台设备的登录',
          subtitle: '对话、待办和设置都留在服务器上',
          chevron: false,
          cls: 'dd-row-danger',
          onClick: async () => {
            if (!(await h.confirmLogout?.('退出这台设备的登录？', '退出后要重新输入登录密钥；对话、待办和设置都留在服务器上。', '退出登录', true))) return;
            dlg?.close();
            await h.logout?.();
          },
        }),
      ]),
    ],
  },
];

let h = null;
let dlg = null;
let stack = null;
let activeTab = 'usage';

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

const navApi = {
  openSub: (id) => pushSubpage(id),
  back: () => stack?.pop(),
  backTo: (id) => stack?.popTo(id),
  pushDetail: (frame) => {
    if (!frame || !stack) return;
    if (stack.top()?.id === frame.id) return;
    stack.push({
      id: frame.id,
      title: frame.title,
      backLabel: frame.backLabel || '返回',
      render: () => wrapPane([frame.render()]),
    });
  },
};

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
  // showModal focuses the first control, which is × on a phone: a stray tap there closes Settings.
  const title = $('settings-title');
  if (title) {
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }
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
  // `close` fires a task later: if Settings was opened again meanwhile, keep what it shows.
  dlg.addEventListener('close', () => { if (!dlg.open) stack.reset(null); });
  document.addEventListener('mb-open-settings', (e) => openSettings(e.detail));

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
