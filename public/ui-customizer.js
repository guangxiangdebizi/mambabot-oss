// Modular, category-aligned Settings sections for Appearance/Layout + Lifecycle Guidance,
// Collaborative Memory & Distillation, Local Behavior Insights, and Safe Device Sign-Out.
// Always closes via closeDialogStack so nested sheets never leak behind.
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { segControl, toggleRow } from './settings-sections.js';
import {
  MODULE_CATALOG, PRESET_LIST, TOPBAR_TOOL_META, getLifecycle, getUiConfig, isModuleAvailable,
  onLifecycleChange, onUiConfigChange, resetGuidance, resetUiConfig, saveUiPatch,
} from './ui-prefs.js';
import {
  ackBehavior, clearBehaviorData, getBehaviorInsights, loadBehaviorInsights, onBehaviorInsightsChange, trackEvent,
} from './behavior.js';

const THEMES = [['system', '自动'], ['light', '浅色'], ['dark', '深色']];
const TOPBAR_STYLES = [['collapsed', '折叠 1 颗'], ['icons', '纯图标'], ['labeled', '图标 + 文字']];
const DENSITIES = [['compact', '紧凑'], ['comfortable', '舒适'], ['spacious', '宽松']];
const WIDTHS = [['narrow', '窄'], ['normal', '适中'], ['wide', '宽'], ['full', '铺满']];
const CENTER_LAYOUTS = [['auto', '按设备自动'], ['wide', '桌面双栏'], ['compact', '单手紧凑']];
const GUIDANCE_OPTIONS = [['auto', '随使用自动退隐'], ['always', '始终显示引导'], ['quiet', '始终极简静默']];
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

/* ---------------- 1. 外观与布局 (Settings › appearance) ---------------- */

export function appearanceSection(section, h) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();
    const lc = getLifecycle();

    // Compact 1-line AI customizer & feature discovery strip (replaces noisy green block + home starters)
    const aiStrip = el('div', 'ui-ai-strip');
    const aiText = el('div', 'ui-ai-strip-text');
    aiText.append(icon('sparkles', 16), el('span', '', '用自然语言让 AI 帮你配界面，或随时查看全部平台能力'));
    const aiActs = el('div', 'ui-ai-strip-acts');
    const featBtn = el('button', 'btn btn-ghost btn-sm', '查看平台功能');
    featBtn.type = 'button';
    featBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.askAi?.('介绍一下 MambaBot 当前有哪些功能，按日常高频和进阶工具帮我整理一下');
    });
    const aiBtn = el('button', 'btn btn-primary btn-sm', 'AI 帮我配');
    aiBtn.type = 'button';
    aiBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.askAi?.('我想自定义一下 MambaBot 的界面布局，先结合当前平台功能简单问问我的偏好，再直接帮我调好');
    });
    aiActs.append(featBtn, aiBtn);
    aiStrip.append(aiText, aiActs);

    // Visual & Presets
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

    // Lifecycle & progressive guidance fading (orthogonal to preset!)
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
    const statusText = `当前周期判定：${stageLabel}${lc?.reason ? `（${lc.reason}）` : ''} · 随使用熟练度自动隐去发送框快捷键提示与主屏新手按钮，减少视觉疲劳。`;
    stageMeta.append(el('span', 'sheet-muted', statusText));
    if (lc?.effectiveStage !== 'onboarding') {
      const replay = el('button', 'link-btn', '重新展示新手引导');
      replay.type = 'button';
      replay.addEventListener('click', () => resetGuidance().catch((err) => { if (err.status !== 401) h.toast?.(err.message); }));
      stageMeta.append(replay);
    }
    gField.append(stageMeta);
    guideSec.append(gField);

    // Layout & Topbar
    const laySec = section('布局与工具栏');
    const tbWrap = el('div', 'ui-field');
    tbWrap.append(
      el('span', 'ui-field-label', '右上角工具栏'),
      segControl(TOPBAR_STYLES, cfg.topbar.style, '右上角工具栏风格', (style) => commitUi({ topbar: { style } }, h)),
    );
    const pinRow = el('div', 'ui-pins');
    const pinned = new Set(cfg.topbar.pinned || []);
    for (const t of TOPBAR_TOOL_META) {
      if (!isModuleAvailable(t.id) || cfg.modules[t.id] === false) continue;
      const chip = el('button', 'ui-pin-chip');
      chip.type = 'button';
      chip.setAttribute('aria-pressed', String(pinned.has(t.id)));
      chip.append(icon(t.icon, 15), el('span', '', t.short));
      chip.addEventListener('click', () => {
        const next = new Set(cfg.topbar.pinned || []);
        if (next.has(t.id)) next.delete(t.id); else next.add(t.id);
        commitUi({ topbar: { pinned: [...next] } }, h);
      });
      pinRow.append(chip);
    }
    if (pinRow.children.length) {
      tbWrap.append(el('p', 'sheet-muted', cfg.topbar.style === 'collapsed'
        ? '勾选高频面板常驻右上角（桌面悬停显字），其余收入四格折叠菜单。'
        : '勾选常驻面板（全不选则显示全部已启用面板）。'), pinRow);
    }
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

    // Feature Modules split cleanly into Workspace vs Workbench
    const modSec = section('功能模块');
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

    // Folded granular display toggles
    const more = el('details', 'ui-more-details');
    more.append(el('summary', '', '更多显示细节（侧边栏 / 输入栏 / 消息区）'));
    const detailList = el('div', 'ui-toggle-list');
    const hintOn = cfg.composer.showHint === true || (cfg.composer.showHint === 'auto' && lc?.effective?.showComposerHint);
    const starterOn = cfg.composer.showStarters === true || (cfg.composer.showStarters === 'auto' && lc?.effective?.showEmptyStarters);
    const details = [
      ['侧边栏：项目分组', '在左侧对话列表上方显示项目与远程项目', cfg.sidebar.showProjects, (v) => ({ sidebar: { showProjects: v } })],
      ['侧边栏：搜索框', '在左侧顶部显示历史对话全文搜索', cfg.sidebar.showSearch, (v) => ({ sidebar: { showSearch: v } })],
      ['输入栏：权限模式徽章', '在输入框左下角显示当前权限标签（点击直达权限设置）', cfg.composer.showPermChip, (v) => ({ composer: { showPermChip: v } })],
      ['输入栏：模型与强度摘要', '在输入框底部额外显示可点击的模型摘要（顶栏已有切换器）', cfg.composer.showModelLabel === true, (v) => ({ composer: { showModelLabel: v } })],
      ['输入栏：桌面快捷键提示', '在桌面端输入框下方显示发送快捷键（关闭即强制隐藏）', Boolean(hintOn), (v) => ({ composer: { showHint: v } })],
      ['空白页：新手引导胶囊', '在新对话空白页显示上手引导胶囊（关闭即强制隐藏）', Boolean(starterOn), (v) => ({ composer: { showStarters: v } })],
      ['消息区：时间戳', '每条消息下方显示发送/回复时间', cfg.chat.showTimestamps, (v) => ({ chat: { showTimestamps: v } })],
      ['消息区：模型角标', '在回复下方标注实际运行的模型名称', cfg.chat.showModelBadge, (v) => ({ chat: { showModelBadge: v } })],
      ['消息区：工具执行步骤', '显示 AI 读写文件、运行命令的折叠活动过程', cfg.chat.showToolDetails, (v) => ({ chat: { showToolDetails: v } })],
    ];
    for (const [title, desc, checked, makePatch] of details) {
      detailList.append(toggleRow(title, desc, checked, (on, inp) => commitUi(makePatch(on), h, () => { inp.checked = !on; })));
    }
    more.append(detailList);
    modSec.append(more);

    return [baseSec, guideSec, laySec, modSec];
  });
}

/* ---------------- 2. 共享记忆与蒸馏 (Settings › ai) ---------------- */

export function memorySettingsSection(section, h) {
  return makeLiveSlot(() => {
    const memCfg = getUiConfig().memory || {};
    const memOn = memCfg.enabled !== false;
    const openBtn = el('button', 'link-btn', '打开共享记忆中心 →');
    openBtn.type = 'button';
    openBtn.addEventListener('click', () => {
      closeSettingsDialog();
      h.openMemory?.();
    });
    const sec = section('共享协作记忆与对话蒸馏', openBtn);
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '启用共享协作记忆中心',
      '统一管理个人偏好、项目决策与经验记忆，跨设备/多厂商随时同步。',
      memOn,
      (on, inp) => commitUi({ memory: { enabled: on } }, h, () => { inp.checked = !on; }),
    ));
    if (memOn) {
      list.append(
        toggleRow('跨 Claude / Codex / Antigravity 自动共享', '不同 AI 服务共用同一份受治理的共享记忆库，切换服务不丢上下文。', memCfg.shareAcrossAgents !== false, (on, inp) => commitUi({ memory: { shareAcrossAgents: on } }, h, () => { inp.checked = !on; })),
        toggleRow('对话自动注入核心记忆索引', '回复启动时注入低 Token 核心索引，AI 按需读取细节。', memCfg.autoInject !== false, (on, inp) => commitUi({ memory: { autoInject: on } }, h, () => { inp.checked = !on; })),
        toggleRow('定时自动蒸馏对话与用户问题', '按周期扫描近期对话提炼高频偏好，绝不改动原对话并自动脱敏密钥。', memCfg.autoDistill !== false, (on, inp) => commitUi({ memory: { autoDistill: on } }, h, () => { inp.checked = !on; })),
        toggleRow('允许外部电脑 / CLI 令牌插拔同步', '通过可吊销令牌开放标准 HTTP MCP 与去中心化双向同步（私有卡绝不外泄）。', memCfg.remoteSync !== false, (on, inp) => commitUi({ memory: { remoteSync: on } }, h, () => { inp.checked = !on; })),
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

/* ---------------- 3. 本机交互习惯与隐私 (Settings › security) ---------------- */

export function behaviorSettingsSection(section, h) {
  return makeLiveSlot(() => {
    const cfg = getUiConfig();
    const telOn = cfg.telemetry?.enabled !== false;
    const sec = section('本机使用习惯与智能优化');
    const list = el('div', 'ui-toggle-list');
    list.append(toggleRow(
      '记录本机界面交互习惯（零云端上传）',
      '仅在本机记录面板点击、折叠路径与误触频次，绝不存聊天文字、路径或 URL。',
      telOn,
      (on, inp) => commitUi({ telemetry: { enabled: on } }, h, () => { inp.checked = !on; }),
    ));
    sec.append(list);
    if (telOn) {
      const cad = el('div', 'ui-field bh-cadence');
      const curDays = String(cfg.telemetry?.proactiveDays ?? 3);
      cad.append(
        el('span', 'sheet-muted', '主动提出优化建议的冷却周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curDays) ? curDays : '3', '主动优化提醒周期', (v) => commitUi({ telemetry: { proactiveDays: Number(v) } }, h)),
      );
      sec.append(cad);
      const ins = getBehaviorInsights();
      const insBox = el('div', 'bh-box');
      if (!ins) {
        insBox.append(el('p', 'sheet-muted', '正在读取本机使用习惯洞察…'));
      } else {
        const s = ins.summary || {};
        insBox.append(el('p', 'bh-stats', `近 ${s.windowDays || 14} 天：${s.totalEvents || 0} 次交互 · 活跃 ${s.activeDays || 0} 天 · ${ins.suggestions?.length || 0} 条优化建议`));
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

/* ---------------- 4. 会话安全退出 (Settings › about) ---------------- */

export function logoutSafeSection(section, h) {
  const sec = section('当前设备会话');
  const row = el('div', 'ui-logout-row');
  row.append(el('p', 'sheet-muted', '退出后需要重新输入登录密钥；对话、待办、记忆与界面配置均安全保留在服务器。'));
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
