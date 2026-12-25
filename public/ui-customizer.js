// Category-aligned Settings sections for Appearance/Layout (L2 Overview + 3 L3 sub-pages),
// Collaborative Memory & Distillation, Local Behavior Insights, and Safe Device Sign-Out.
// Always closes via closeDialogStack so nested sheets never leak behind.
import { icon } from './icons.js';
import { clampLongPasteLimit, longPasteLimit, setLongPasteLimit } from './long-paste.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { drillGroup, drillRow } from './drilldown.js';
import { layoutEditorPane } from './layout-editor.js';
import { segControl, toggleRow } from './settings-sections.js';
import {
  CUSTOMIZE_PROMPT, MODULE_CATALOG, PRESET_LIST, getLifecycle, getUiConfig, isModuleAvailable,
  onLifecycleChange, onUiConfigChange, resetGuidance, resetUiConfig, saveUiPatch,
} from './ui-prefs.js';
import {
  ackBehavior, applyBehaviorSuggestion, clearBehaviorData, getBehaviorInsights, loadBehaviorInsights, onBehaviorInsightsChange, trackEvent,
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
const PROJ_CHAT_LIMITS = [['3', '3 个'], ['5', '5 个'], ['10', '10 个'], ['0', '全部']];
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
    const aiBtn = el('button', 'btn btn-primary btn-sm', 'AI 帮我配');
    aiBtn.type = 'button';
    aiBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.askAi?.(CUSTOMIZE_PROMPT);
    });
    aiActs.append(aiBtn);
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
    presetWrap.append(el('span', 'ui-field-label', cfg.preset === 'custom' ? '界面复杂度（当前：自定义）' : '界面复杂度'));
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
        title: '按钮与菜单布局',
        subtitle: '哪些按钮放在输入栏、+ 菜单、顶栏和右上角菜单，电脑和手机分开设',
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

export function guidanceDetailsSubpage(section, h) {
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
      ['侧边栏：定时任务按任务折叠', '历次运行收进「定时任务」，每个任务一行；关闭后和普通对话混排', cfg.sidebar.groupScheduled, (v) => ({ sidebar: { groupScheduled: v } })],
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
    if (cfg.sidebar.showProjects !== false) {
      const limField = el('div', 'ui-field');
      const curLim = String(cfg.sidebar.projectChatLimit ?? 5);
      limField.append(
        el('span', 'ui-field-label', '每个项目默认显示的最近对话数'),
        segControl(
          PROJ_CHAT_LIMITS,
          PROJ_CHAT_LIMITS.some(([v]) => v === curLim) ? curLim : '5',
          '每个项目默认显示的最近对话数',
          (v) => commitUi({ sidebar: { projectChatLimit: Number(v) } }, h),
        ),
        el('span', 'sheet-muted', '进行中、待审批和当前正在看的对话始终显示，不会被折叠。'),
      );
      detSec.append(limField);
    }
    return [guideSec, detSec];
  });
}

/* ---------------- 2. 共享记忆与蒸馏 (Settings › ai › L3) ---------------- */

export function memorySettingsSection(section, h) {
  return makeLiveSlot(() => {
    const memCfg = getUiConfig().memory || {};
    const memOn = memCfg.enabled !== false;
    const headActs = el('span', 'mem-act-row');
    const kernBtn = el('button', 'link-btn', '思维内核 →');
    kernBtn.type = 'button';
    kernBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.openMemory?.('kernel');
    });
    const openBtn = el('button', 'link-btn', '打开记忆中心 →');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.openMemory?.();
    });
    headActs.append(kernBtn, openBtn);
    const sec = section('共享 Wiki 记忆与对话蒸馏', headActs);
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
        toggleRow('Wiki 双链 1-hop 图谱召回', '检索时自动沿 [[slug]] 双向链接拉取关联知识卡片。', memCfg.wikiGraph !== false, (on, inp) => commitUi({ memory: { wikiGraph: on } }, h, () => { inp.checked = !on; })),
        toggleRow('定时自动蒸馏对话与用户问题', '定期提炼高频偏好，不改动原对话并自动脱敏密钥。', memCfg.autoDistill !== false, (on, inp) => commitUi({ memory: { autoDistill: on } }, h, () => { inp.checked = !on; })),
        toggleRow('允许外部电脑 / CLI 令牌同步', '通过可吊销令牌开放标准 HTTP MCP 双向同步。', memCfg.remoteSync !== false, (on, inp) => commitUi({ memory: { remoteSync: on } }, h, () => { inp.checked = !on; })),
      );
    }
    sec.append(list);
    if (memOn) {
      const tools = el('button', 'link-btn', '语义向量混合召回与 AI 编译审批 →');
      tools.type = 'button';
      tools.addEventListener('click', () => { closeSettingsDialog(); h.openMemory?.('distill'); });
      sec.append(tools);
    }
    if (memOn && memCfg.autoDistill !== false) {
      const distRow = el('div', 'ui-field bh-cadence');
      const curD = String(memCfg.distillDays ?? 3);
      distRow.append(
        el('span', 'sheet-muted', '自动蒸馏周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curD) ? curD : '3', '对话自动蒸馏周期', (v) => {
          const days = Number(v);
          return commitUi({ memory: { distillDays: days, autoDistill: days > 0 } }, h);
        }),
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
    const insightsBtn = el('button', 'link-btn', '查看完整用量与词云画像 →');
    insightsBtn.type = 'button';
    insightsBtn.addEventListener('click', () => h.openUsage?.(null, { tab: 'portrait' }));
    const sec = section('本机使用习惯与智能优化', insightsBtn);
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '记录本机界面交互习惯（零云端上传）',
      '仅记录面板点击、折叠路径与误触频次，绝不存聊天文字或路径。',
      telOn,
      (on, inp) => commitUi({ telemetry: { enabled: on } }, h, () => { inp.checked = !on; }),
    ));
    sec.append(list);
    const paste = el('label', 'ui-field');
    const pasteInput = el('input');
    pasteInput.type = 'number';
    pasteInput.min = '1000';
    pasteInput.max = '200000';
    pasteInput.step = '1000';
    pasteInput.value = String(longPasteLimit());
    pasteInput.setAttribute('aria-label', '长文本自动转附件的字数');
    paste.append(el('span', 'sheet-muted', '长文本粘贴超过这么多字就自动变成附件：'), pasteInput);
    pasteInput.addEventListener('change', () => {
      const n = setLongPasteLimit(clampLongPasteLimit(pasteInput.value));
      pasteInput.value = String(n);
      h.toast?.(`已设为 ${n.toLocaleString()} 字`);
    });
    sec.append(paste);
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
        const driftNote = s.drift?.emerging?.length ? ` · 近 ${s.drift.shortWindowDays} 天有 ${s.drift.emerging.length} 项上升趋势` : '';
        insBox.append(el('p', 'bh-stats', `近 ${s.windowDays || 14} 天：${s.totalEvents || 0} 次交互 · 活跃 ${s.activeDays || 0} 天 · ${ins.suggestions?.length || 0} 条建议${driftNote}`));
        const surfTag = { touch: '手机端', desktop: '桌面端', both: '双端' };
        const sigTag = { drift: '趋势变化', habit: '高频习惯', friction: '误触排查', discovery: '功能推荐', cleanup: '精简建议' };
        for (const sg of ins.suggestions || []) {
          const item = el('div', 'bh-item');
          const txt = el('div', 'bh-item-text');
          const head = el('div', 'bh-item-head');
          head.append(el('strong', '', sg.title));
          if (sg.surface && surfTag[sg.surface]) head.append(el('span', 'bh-tag', surfTag[sg.surface]));
          if (sg.signalType && sigTag[sg.signalType]) head.append(el('span', `bh-tag${sg.signalType === 'drift' ? ' is-drift' : ''}`, sigTag[sg.signalType]));
          txt.append(head, el('span', '', sg.reason));
          const btns = el('div', 'bh-item-btns');
          if (sg.suggestedLayoutOps?.ops?.length || sg.suggestedPatch) {
            const ok = el('button', 'btn btn-primary btn-sm', '应用');
            ok.type = 'button';
            ok.addEventListener('click', async () => {
              ok.disabled = true;
              try {
                await applyBehaviorSuggestion(sg);
              } catch (err) { ok.disabled = false; if (err.status !== 401) h.toast?.(err.message); }
            });
            btns.append(ok);
          }
          const ign = el('button', 'link-btn', '忽略');
          ign.type = 'button';
          ign.addEventListener('click', () => ackBehavior({ id: sg.id, action: 'dismissed', baselineMetric: sg.metric ?? null }).catch(() => {}));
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

