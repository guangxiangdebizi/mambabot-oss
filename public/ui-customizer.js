// Category-aligned Settings sections for Appearance/Layout (L2 Overview + 3 L3 sub-pages),
// Collaborative Memory & Distillation, Local Behavior Insights, and Safe Device Sign-Out.
// Always closes via closeDialogStack so nested sheets never leak behind.
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { drillGroup, drillRow } from './drilldown.js';
import { layoutEditorPane } from './layout-editor.js';
import { segControl, toggleRow } from './settings-sections.js';
import {
  MODULE_CATALOG, PRESET_LIST, getLifecycle, getUiConfig, isModuleAvailable,
  onLifecycleChange, onUiConfigChange, resetGuidance, resetUiConfig, saveUiPatch,
} from './ui-prefs.js';
import {
  ackBehavior, clearBehaviorData, getBehaviorInsights, loadBehaviorInsights, onBehaviorInsightsChange, trackEvent,
} from './behavior.js';

const THEMES = [['system', '自动'], ['light', '浅色'], ['dark', '深色']];
const TOPBAR_STYLES = [['collapsed', '折叠 1 颗'], ['icons', '纯图标'], ['labeled', '图标 + 文字']];
const DENSITIES = [['compact', '紧凑'], ['comfortable', '舒适'], ['spacious', '宽松']];
const DENSITY_NAME = { compact: '紧凑', comfortable: '舒适', spacious: '宽松' };
const WIDTHS = [['narrow', '窄'], ['normal', '适中'], ['wide', '宽'], ['full', '铺满']];
const CENTER_LAYOUTS = [['auto', '按设备自动'], ['wide', '桌面双栏'], ['compact', '单手紧凑']];
const GUIDANCE_OPTIONS = [['auto', '随使用自动退隐'], ['always', '始终显示引导'], ['quiet', '始终极简静默']];
const GUIDANCE_SHORT = { auto: '自动退隐', always: '始终显示', quiet: '极简静默' };
const PROACTIVE_CADENCE = [['1', '每天'], ['3', '每 3 天'], ['7', '每周'], ['0', '仅手动']];
const STAGE_LABELS = { onboarding: '初次上手期', familiar: '熟悉期', veteran: '熟练老用户' };

function closeSettingsDialog() {
  const dlg = document.getElementById('settings-dialog');
  if (dlg?.open) closeDialogStack(dlg);
}

async function commitUi(patch, h, rollback) {
  try {
    await saveUiPatch(patch, { silent: true });
    trackEvent('ui_change', Object.keys(patch || {})[0] || 'ui');
    h.toast?.('设置已生效');
  } catch (err) {
    if (err.status !== 401) h.toast?.(err.message);
    rollback?.();
  }
}

function makeLiveSlot(build, { watchBehavior = false } = {}) {
  const slot = el('div', 'ui-customizer-slot');
  const render = () => { if (slot.isConnected) slot.replaceChildren(...build()); };
  slot.replaceChildren(...build());
  const unsubs = [onUiConfigChange(render), onLifecycleChange(render)];
  if (watchBehavior) {
    loadBehaviorInsights();
    unsubs.push(onBehaviorInsightsChange(render));
  }
  slot._cleanup = () => { for (const u of unsubs) u(); };
  return slot;
}

function countPlaced(surfaceLayout) {
  if (!surfaceLayout) return 0;
  return (surfaceLayout.composer_bar?.length || 0)
    + (surfaceLayout.composer_plus?.length || 0)
    + (surfaceLayout.topbar_tools?.length || 0)
    + (surfaceLayout.topbar_menu?.length || 0);
}

/* ---------------- 1. 外观与布局 L2 Overview (Settings › appearance) ---------------- */

export function appearanceSection(section, h, nav) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();

    const aiStrip = el('div', 'ui-ai-strip');
    const aiText = el('div', 'ui-ai-strip-text');
    aiText.append(icon('sparkles', 16), el('span', '', '直接让 AI 实时调整界面布局，无需改代码且支持撤销'));
    const aiActs = el('div', 'ui-ai-strip-acts');
    const featBtn = el('button', 'btn btn-ghost btn-sm', '全部能力');
    featBtn.type = 'button';
    featBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.askAi?.('介绍一下 MambaBot 当前有哪些功能，按日常高频和进阶工具帮我整理一下');
    });
    const aiBtn = el('button', 'btn btn-primary btn-sm', 'AI 帮我配');
    aiBtn.type = 'button';
    aiBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.askAi?.('我想自定义 MambaBot 的界面控件与插槽布局，请直接调用实时界面工具先看下当前配置再帮我调整');
    });
    aiActs.append(featBtn, aiBtn);
    aiStrip.append(aiText, aiActs);

    const resetBtn = el('button', 'link-btn', '恢复默认');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      try { await resetUiConfig(); } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      finally { resetBtn.disabled = false; }
    });
    const baseSec = section('主题与预设', resetBtn);
    baseSec.append(aiStrip);

    if (h.getTheme && h.setTheme) {
      const themeRow = el('div', 'ui-field');
      themeRow.append(el('span', 'ui-field-label', '外观主题'), segControl(THEMES, h.getTheme(), '外观主题', (v) => h.setTheme(v)));
      baseSec.append(themeRow);
    }

    const presetWrap = el('div', 'ui-field');
    presetWrap.append(el('span', 'ui-field-label', cfg.preset === 'custom' ? '用户水平层级预设（当前：自定义）' : '用户水平层级预设'));
    const presetGrid = el('div', 'ui-presets');
    for (const p of PRESET_LIST) {
      const card = el('button', 'ui-preset-card');
      card.type = 'button';
      card.setAttribute('aria-pressed', String(cfg.preset === p.id));
      card.append(el('strong', '', p.name), el('span', '', p.desc));
      card.addEventListener('click', () => commitUi({ preset: p.id }, h));
      presetGrid.append(card);
    }
    presetWrap.append(presetGrid);
    baseSec.append(presetWrap);

    const enabledMods = MODULE_CATALOG.filter((m) => isModuleAvailable(m.id) && cfg.modules?.[m.id] !== false).length;
    const gMode = cfg.guidance?.mode || 'auto';
    const subNav = drillGroup('深度定制', [
      drillRow({
        iconName: 'grid',
        title: '界面控件与插槽布局',
        subtitle: '自由移动上下文、权限、工具到顶栏 / 输入栏 / + 菜单，双端独立',
        value: `桌面 ${countPlaced(cfg.layout?.desktop)} · 手机 ${countPlaced(cfg.layout?.touch)}`,
        onClick: () => nav?.openSub?.('layout-editor'),
      }),
      drillRow({
        iconName: 'sliders',
        title: '布局密度与功能模块',
        subtitle: '顶栏显示风格、界面密度、对话宽度与功能模块开关',
        value: `${DENSITY_NAME[cfg.density] || '舒适'} · ${enabledMods} 模块`,
        onClick: () => nav?.openSub?.('layout-modules'),
      }),
      drillRow({
        iconName: 'sparkles',
        title: '引导退隐与显示细节',
        subtitle: '时间周期渐进退隐、侧边栏与消息区元素显示',
        value: GUIDANCE_SHORT[gMode] || '自动退隐',
        onClick: () => nav?.openSub?.('guidance-details'),
      }),
    ]);

    return [baseSec, subNav];
  });
}

/* ---------------- 1A–1C. Appearance L3 Sub-pages ---------------- */

export function layoutEditorSubpage(_section, h) {
  const sec = el('section', 'set-section');
  sec.append(el('p', 'sheet-muted', '拖拽左侧把手或用下拉框，把任意控件放到顶栏、顶栏菜单、输入栏或 + 菜单；隐藏的控件仍可通过 / 与 ⌘K 直达。'));
  const pane = layoutEditorPane(h);
  sec.append(pane);
  sec._cleanup = () => pane._cleanup?.();
  return sec;
}

export function layoutModulesSubpage(section, h) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();

    const laySec = section('布局与显示形态');
    const tbWrap = el('div', 'ui-field');
    tbWrap.append(
      el('span', 'ui-field-label', '顶栏工具展示风格'),
      segControl(TOPBAR_STYLES, cfg.topbar.style, '顶栏工具展示风格', (style) => commitUi({ topbar: { style } }, h)),
    );
    laySec.append(tbWrap);

    const grid = el('div', 'ui-field-grid');
    const dField = el('div', 'ui-field');
    dField.append(el('span', 'ui-field-label', '界面密度'), segControl(DENSITIES, cfg.density, '界面密度', (density) => commitUi({ density }, h)));
    const wField = el('div', 'ui-field');
    wField.append(el('span', 'ui-field-label', '对话栏宽度'), segControl(WIDTHS, cfg.chat.width, '对话栏宽度', (width) => commitUi({ chat: { width } }, h)));
    const cField = el('div', 'ui-field');
    cField.append(el('span', 'ui-field-label', '工作台形态'), segControl(CENTER_LAYOUTS, cfg.center.layout, '工作台形态', (layout) => commitUi({ center: { layout } }, h)));
    grid.append(dField, wField, cField);
    laySec.append(grid);

    const modSec = section('功能模块开关');
    const buildModList = (groupKey, groupTitle) => {
      const wrap = el('div', 'ui-field');
      wrap.append(el('span', 'ui-field-label', groupTitle));
      const list = el('div', 'ui-toggle-list');
      for (const m of MODULE_CATALOG.filter((x) => x.group === groupKey)) {
        const avail = isModuleAvailable(m.id);
        list.append(toggleRow(
          m.title, m.desc, avail && cfg.modules[m.id] !== false,
          (on, inp) => commitUi({ modules: { [m.id]: on } }, h, () => { inp.checked = !on; }),
          { disabled: !avail, note: avail ? '' : '当前服务器未配置此服务' },
        ));
      }
      wrap.append(list);
      return wrap;
    };
    modSec.append(buildModList('workspace', '对话右侧面板'), buildModList('center', '效率工作台模块'));
    return [laySec, modSec];
  });
}

export function guidanceDetailsSubpage(section, h, nav) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();
    const lc = getLifecycle();

    const guideSec = section('引导与时间周期退隐');
    const gMode = cfg.guidance?.mode || 'auto';
    const gField = el('div', 'ui-field');
    gField.append(
      el('span', 'ui-field-label', '教学提示与空白页引导策略'),
      segControl(GUIDANCE_OPTIONS, gMode, '引导退隐策略', (mode) => commitUi({
        guidance: { mode, stageOverride: null },
        composer: { showHint: 'auto', showStarters: 'auto' },
      }, h)),
    );
    const stageMeta = el('div', 'ui-stage-bar');
    const stageLabel = STAGE_LABELS[lc?.inferredStage] || '初次上手期';
    stageMeta.append(el('span', 'sheet-muted', `当前阶段：${stageLabel}${lc?.reason ? `（${lc.reason}）` : ''}`));
    if (lc?.effectiveStage !== 'onboarding') {
      const replay = el('button', 'link-btn', '重新展示新手引导');
      replay.type = 'button';
      replay.addEventListener('click', () => resetGuidance().catch((err) => { if (err.status !== 401) h.toast?.(err.message); }));
      stageMeta.append(replay);
    }
    gField.append(stageMeta);
    guideSec.append(gField);

    const detSec = section('元素显示细节');
    const detailList = el('div', 'ui-toggle-list');
    const hintOn = cfg.composer.showHint === true || (cfg.composer.showHint === 'auto' && lc?.effective?.showComposerHint);
    const starterOn = cfg.composer.showStarters === true || (cfg.composer.showStarters === 'auto' && lc?.effective?.showEmptyStarters);
    const details = [
      ['侧边栏：项目分组', '在对话列表上方显示本地与远程项目', cfg.sidebar.showProjects, (v) => ({ sidebar: { showProjects: v } })],
      ['侧边栏：搜索框', '在左侧顶部显示历史对话全文搜索', cfg.sidebar.showSearch, (v) => ({ sidebar: { showSearch: v } })],
      ['输入栏：桌面快捷键提示', '在桌面端输入框下方显示发送快捷键', Boolean(hintOn), (v) => ({ composer: { showHint: v } })],
      ['空白页：新手引导胶囊', '在新对话空白页显示上手引导胶囊', Boolean(starterOn), (v) => ({ composer: { showStarters: v } })],
      ['消息区：时间戳', '每条消息下方显示发送与回复时间', cfg.chat.showTimestamps, (v) => ({ chat: { showTimestamps: v } })],
      ['消息区：模型角标', '在回复下方标注实际运行的模型名称', cfg.chat.showModelBadge, (v) => ({ chat: { showModelBadge: v } })],
      ['消息区：工具执行步骤', '显示读写文件、运行命令的折叠过程', cfg.chat.showToolDetails, (v) => ({ chat: { showToolDetails: v } })],
    ];
    for (const [title, desc, checked, makePatch] of details) {
      detailList.append(toggleRow(title, desc, checked, (on, inp) => commitUi(makePatch(on), h, () => { inp.checked = !on; })));
    }
    detSec.append(detailList);
    if (nav?.openSub) {
      detSec.append(drillGroup('', [
        drillRow({
          iconName: 'grid',
          title: '调整权限徽章、上下文与压缩按钮位置',
          subtitle: '已统一迁移至「界面控件与插槽布局」自由插拔',
          onClick: () => nav.openSub('layout-editor'),
        }),
      ]));
    }
    return [guideSec, detSec];
  });
}

/* ---------------- 2. 共享记忆与蒸馏 (Settings › ai › L3) ---------------- */

export function memorySettingsSection(section, h) {
  return makeLiveSlot(() => {
    const memCfg = getUiConfig().memory || {};
    const memOn = memCfg.enabled !== false;
    const openBtn = el('button', 'link-btn', '打开记忆中心 →');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.openMemory?.();
    });
    const sec = section('共享协作记忆与对话蒸馏', openBtn);
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '启用共享协作记忆中心',
      '统一管理个人偏好、项目决策与经验记忆，跨设备/多引擎同步。',
      memOn,
      (on, inp) => commitUi({ memory: { enabled: on } }, h, () => { inp.checked = !on; }),
    ));
    if (memOn) {
      list.append(
        toggleRow('跨 Claude / Codex / Antigravity 自动共享', '不同 AI 服务共用同一份受治理记忆库。', memCfg.shareAcrossAgents !== false, (on, inp) => commitUi({ memory: { shareAcrossAgents: on } }, h, () => { inp.checked = !on; })),
        toggleRow('对话自动注入核心记忆索引', '回复启动时注入低 Token 核心索引，AI 按需读取细节。', memCfg.autoInject !== false, (on, inp) => commitUi({ memory: { autoInject: on } }, h, () => { inp.checked = !on; })),
        toggleRow('定时自动蒸馏对话与用户问题', '定期提炼高频偏好，不改动原对话并自动脱敏密钥。', memCfg.autoDistill !== false, (on, inp) => commitUi({ memory: { autoDistill: on } }, h, () => { inp.checked = !on; })),
        toggleRow('允许外部电脑 / CLI 令牌同步', '通过可吊销令牌开放标准 HTTP MCP 双向同步。', memCfg.remoteSync !== false, (on, inp) => commitUi({ memory: { remoteSync: on } }, h, () => { inp.checked = !on; })),
      );
    }
    sec.append(list);
    if (memOn && memCfg.autoDistill !== false) {
      const distRow = el('div', 'ui-field bh-cadence');
      const curD = String(memCfg.distillDays ?? 3);
      distRow.append(
        el('span', 'sheet-muted', '自动蒸馏周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curD) ? curD : '3', '对话自动蒸馏周期', (v) => commitUi({ memory: { distillDays: Number(v) } }, h)),
      );
      sec.append(distRow);
    }
    return [sec];
  });
}

/* ---------------- 3. 本机交互习惯与隐私 (Settings › security › L3) ---------------- */

export function behaviorSettingsSection(section, h) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();
    const telOn = cfg.telemetry?.enabled !== false;
    const sec = section('本机使用习惯与智能优化');
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '记录本机界面交互习惯（零云端上传）',
      '仅记录面板点击、折叠路径与误触频次，绝不存聊天文字或路径。',
      telOn,
      (on, inp) => commitUi({ telemetry: { enabled: on } }, h, () => { inp.checked = !on; }),
    ));
    sec.append(list);
    if (telOn) {
      const cad = el('div', 'ui-field bh-cadence');
      const curDays = String(cfg.telemetry?.proactiveDays ?? 3);
      cad.append(
        el('span', 'sheet-muted', '主动提出优化建议周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curDays) ? curDays : '3', '主动优化提醒周期', (v) => commitUi({ telemetry: { proactiveDays: Number(v) } }, h)),
      );
      sec.append(cad);
      const ins = getBehaviorInsights();
      const insBox = el('div', 'bh-box');
      if (!ins) {
        insBox.append(el('p', 'sheet-muted', '正在读取本机使用习惯洞察…'));
      } else {
        const s = ins.summary || {};
        insBox.append(el('p', 'bh-stats', `近 ${s.windowDays || 14} 天：${s.totalEvents || 0} 次交互 · 活跃 ${s.activeDays || 0} 天 · ${ins.suggestions?.length || 0} 条建议`));
        for (const sg of ins.suggestions || []) {
          const item = el('div', 'bh-item');
          const txt = el('div', 'bh-item-text');
          txt.append(el('strong', '', sg.title), el('span', '', sg.reason));
          const btns = el('div', 'bh-item-btns');
          if (sg.suggestedPatch) {
            const ok = el('button', 'btn btn-primary btn-sm', '应用');
            ok.type = 'button';
            ok.addEventListener('click', async () => {
              ok.disabled = true;
              try {
                await saveUiPatch(sg.suggestedPatch, { silent: true });
                await ackBehavior({ id: sg.id, action: 'applied' });
                h.toast?.(`已应用：${sg.title}`);
              } catch (err) { ok.disabled = false; if (err.status !== 401) h.toast?.(err.message); }
            });
            btns.append(ok);
          }
          const ign = el('button', 'link-btn', '忽略');
          ign.type = 'button';
          ign.addEventListener('click', () => ackBehavior({ id: sg.id, action: 'dismissed' }).catch(() => {}));
          btns.append(ign);
          item.append(txt, btns);
          insBox.append(item);
        }
        const bar = el('div', 'bh-actions');
        const askBtn = el('button', 'btn btn-ghost btn-sm');
        askBtn.type = 'button';
        askBtn.append(icon('sparkles', 14), el('span', '', '让 AI 深度复盘优化'));
        askBtn.addEventListener('click', () => {
          closeSettingsDialog();
          h.askAi?.('请调用 get_behavior_insights 查看我最近的本机使用习惯，帮我分析哪些功能可以精简或开启、怎么调布局更顺手');
        });
        const clrBtn = el('button', 'link-btn', '清空本机记录');
        clrBtn.type = 'button';
        clrBtn.addEventListener('click', async () => {
          if (!(await h.confirmLogout?.('清空行为记录？', '将删除本机保存的使用习惯日志与统计，不影响对话和待办。', '清空', true))) return;
          await clearBehaviorData().catch((err) => { if (err.status !== 401) h.toast?.(err.message); });
        });
        bar.append(askBtn, clrBtn);
        insBox.append(bar);
      }
      sec.append(insBox);
    }
    return [sec];
  }, { watchBehavior: true });
}

/* ---------------- 4. 会话安全退出 (Settings › about L2) ---------------- */

export function logoutSafeSection(section, h) {
  const sec = section('当前设备会话');
  const row = el('div', 'ui-logout-row');
  row.append(el('p', 'sheet-muted', '退出后需重新输入登录密钥；对话、待办与配置保留在服务器。'));
  const btn = el('button', 'btn btn-ghost btn-sm ui-logout-btn');
  btn.type = 'button';
  btn.append(icon('logout', 16), el('span', '', '退出当前设备登录'));
  btn.addEventListener('click', async () => {
    if (!(await h.confirmLogout?.('退出登录？', '退出后需要重新输入登录密钥才能继续使用。', '退出登录', true))) return;
    closeSettingsDialog();
    await h.logout?.();
  });
  row.append(btn);
  sec.append(row);
  return sec;
}
