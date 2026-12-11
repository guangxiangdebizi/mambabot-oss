// Settings UI sections for declarative layout customization ("界面与布局"), theme, AI-guided
// customization launch, and safe account sign-out (tucked at the bottom of Settings away from
// everyday navigation so it is never tapped by accident).
import { icon } from './icons.js';
import { el } from './dom.js';
import {
  MODULE_CATALOG, PRESET_LIST, TOPBAR_TOOL_META, getUiConfig, isModuleAvailable,
  onUiConfigChange, resetUiConfig, saveUiPatch,
} from './ui-prefs.js';
import {
  ackBehavior, clearBehaviorData, getBehaviorInsights, loadBehaviorInsights, onBehaviorInsightsChange,
} from './behavior.js';

const THEMES = [['system', '自动'], ['light', '浅色'], ['dark', '深色']];
const TOPBAR_STYLES = [['collapsed', '折叠成 1 颗'], ['icons', '纯图标'], ['labeled', '图标 + 文字']];
const DENSITIES = [['compact', '紧凑'], ['comfortable', '舒适'], ['spacious', '宽松']];
const WIDTHS = [['narrow', '窄'], ['normal', '适中'], ['wide', '宽'], ['full', '铺满']];
const CENTER_LAYOUTS = [['auto', '按设备自动'], ['wide', '桌面双栏'], ['compact', '单手紧凑']];
const PROACTIVE_CADENCE = [['1', '每天'], ['3', '每 3 天'], ['7', '每周'], ['0', '仅手动']];

function segControl(options, current, label, onPick) {
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', label);
  const pick = (val) => {
    for (const b of seg.children) {
      const on = b.dataset.val === val;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    onPick(val);
  };
  for (const [val, text] of options) {
    const b = el('button', '', text);
    b.type = 'button';
    b.dataset.val = val;
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(val === current));
    b.tabIndex = val === current ? 0 : -1;
    b.addEventListener('click', () => { if (b.getAttribute('aria-checked') !== 'true') pick(val); });
    seg.append(b);
  }
  return seg;
}

function toggleRow(title, desc, checked, onChange, { disabled = false, note = '' } = {}) {
  const row = el('label', `ui-toggle-row${disabled ? ' disabled' : ''}`);
  const text = el('span', 'ui-toggle-text');
  text.append(el('span', 'ui-toggle-title', title), el('span', 'ui-toggle-desc', note || desc));
  const sw = el('span', 'ui-switch');
  const inp = el('input');
  inp.type = 'checkbox';
  inp.checked = checked;
  inp.disabled = disabled;
  inp.addEventListener('change', () => onChange(inp.checked, inp));
  sw.append(inp, el('span', 'ui-switch-track'));
  row.append(text, sw);
  return row;
}

let activeCleanup = null;

/** Builds the live-syncing "界面与布局" section inside Settings. */
export function uiCustomizerSection(section, h) {
  activeCleanup?.();
  const slot = el('div', 'ui-customizer-slot');
  slot.id = 'settings-ui-section';

  const commit = async (patch, rollback) => {
    try {
      await saveUiPatch(patch, { silent: true });
      h.toast?.('界面布局已更新');
    } catch (err) {
      if (err.status !== 401) h.toast?.(err.message);
      rollback?.();
    }
  };

  const render = () => {
    const cfg = getUiConfig();
    const resetBtn = el('button', 'link-btn', '恢复默认');
    resetBtn.type = 'button';
    resetBtn.addEventListener('click', async () => {
      resetBtn.disabled = true;
      try { await resetUiConfig(); } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      finally { resetBtn.disabled = false; }
    });
    const sec = section('界面与布局', resetBtn);

    // AI conversational customization launcher
    const aiCard = el('div', 'ui-ai-banner');
    const aiInfo = el('div', 'ui-ai-info');
    aiInfo.append(
      el('strong', '', '用对话让 AI 帮你定制界面'),
      el('span', '', '直接告诉 AI 你的使用习惯（例如“只要聊天不要待办”“右上角只留浏览器”），实时生效。'),
    );
    const aiBtn = el('button', 'btn btn-primary btn-sm');
    aiBtn.type = 'button';
    aiBtn.append(icon('sparkles', 15), el('span', '', '让 AI 帮我配'));
    aiBtn.addEventListener('click', () => {
      document.getElementById('settings-dialog')?.close();
      h.askAi?.('我想自定义一下 MambaBot 的界面布局，先结合当前平台功能简单问问我的偏好，再直接帮我调好');
    });
    aiCard.append(aiInfo, aiBtn);
    sec.append(aiCard);

    // Theme (per device, always reachable even when User Center is bypassed in simple mode)
    if (h.getTheme && h.setTheme) {
      const themeRow = el('div', 'ui-field');
      themeRow.append(
        el('span', 'ui-field-label', '外观主题'),
        segControl(THEMES, h.getTheme(), '外观主题', (v) => h.setTheme(v)),
      );
      sec.append(themeRow);
    }

    // Presets
    const presetWrap = el('div', 'ui-field');
    presetWrap.append(el('span', 'ui-field-label', cfg.preset === 'custom' ? '布局预设（当前：自定义）' : '布局预设'));
    const presetGrid = el('div', 'ui-presets');
    for (const p of PRESET_LIST) {
      const card = el('button', 'ui-preset-card');
      card.type = 'button';
      card.setAttribute('aria-pressed', String(cfg.preset === p.id));
      card.append(el('strong', '', p.name), el('span', '', p.desc));
      card.addEventListener('click', () => commit({ preset: p.id }));
      presetGrid.append(card);
    }
    presetWrap.append(presetGrid);
    sec.append(presetWrap);

    // Topbar style + pinned tools
    const tbWrap = el('div', 'ui-field');
    tbWrap.append(
      el('span', 'ui-field-label', '右上角工具栏'),
      segControl(TOPBAR_STYLES, cfg.topbar.style, '右上角工具栏风格', (style) => commit({ topbar: { style } })),
    );
    const pinHint = el('p', 'sheet-muted', cfg.topbar.style === 'collapsed'
      ? '默认折叠成一个简洁图标按钮；勾选下方常用面板可单独常驻右上角（电脑悬停显字）。'
      : '选择常驻右上角的面板（全部不选则显示全部已启用面板）。');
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
        commit({ topbar: { pinned: [...next] } });
      });
      pinRow.append(chip);
    }
    tbWrap.append(pinHint);
    if (pinRow.children.length) tbWrap.append(pinRow);
    sec.append(tbWrap);

    // Feature module toggles
    const modWrap = el('div', 'ui-field');
    modWrap.append(el('span', 'ui-field-label', '功能模块开关'));
    const modList = el('div', 'ui-toggle-list');
    for (const m of MODULE_CATALOG) {
      const avail = isModuleAvailable(m.id);
      const checked = avail && cfg.modules[m.id] !== false;
      modList.append(toggleRow(
        m.title, m.desc, checked,
        (on, inp) => commit({ modules: { [m.id]: on } }, () => { inp.checked = !on; }),
        { disabled: !avail, note: avail ? '' : '当前服务器未配置此服务' },
      ));
    }
    modWrap.append(modList);
    sec.append(modWrap);

    // Typography, density & width
    const layoutGrid = el('div', 'ui-field-grid');
    const dField = el('div', 'ui-field');
    dField.append(el('span', 'ui-field-label', '界面密度'), segControl(DENSITIES, cfg.density, '界面密度', (density) => commit({ density })));
    const wField = el('div', 'ui-field');
    wField.append(el('span', 'ui-field-label', '对话栏宽度'), segControl(WIDTHS, cfg.chat.width, '对话栏宽度', (width) => commit({ chat: { width } })));
    const cField = el('div', 'ui-field');
    cField.append(el('span', 'ui-field-label', '用户中心形态'), segControl(CENTER_LAYOUTS, cfg.center.layout, '用户中心形态', (layout) => commit({ center: { layout } })));
    layoutGrid.append(dField, wField, cField);
    sec.append(layoutGrid);

    // Local behavior telemetry & proactive AI self-iteration block
    const bhWrap = el('div', 'ui-field');
    bhWrap.append(el('span', 'ui-field-label', '智能使用习惯优化（仅存本机服务器）'));
    const bhBox = el('div', 'ui-toggle-list');
    const telOn = cfg.telemetry?.enabled !== false;
    bhBox.append(toggleRow(
      '采集本机界面交互习惯',
      '记录面板点击、折叠路径与未用模块，供 AI 主动提出个性化改进建议；绝不上传外部，绝不记录聊天文字与文件路径。',
      telOn,
      (on, inp) => commit({ telemetry: { enabled: on } }, () => { inp.checked = !on; }),
    ));
    bhWrap.append(bhBox);
    if (telOn) {
      const cadenceRow = el('div', 'ui-field bh-cadence');
      const curDays = String(cfg.telemetry?.proactiveDays ?? 3);
      cadenceRow.append(
        el('span', 'sheet-muted', 'AI 主动提出优化建议的冷却周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curDays) ? curDays : '3', '主动优化提醒周期', (v) => commit({ telemetry: { proactiveDays: Number(v) } })),
      );
      bhWrap.append(cadenceRow);
      const ins = getBehaviorInsights();
      const insBox = el('div', 'bh-box');
      if (!ins) {
        insBox.append(el('p', 'sheet-muted', '正在读取本机使用习惯洞察…'));
      } else {
        const s = ins.summary || {};
        insBox.append(el('p', 'bh-stats', `近 ${s.windowDays || 14} 天：已记录 ${s.totalEvents || 0} 次交互 · 活跃 ${s.activeDays || 0} 天 · 当前 ${ins.suggestions?.length || 0} 条优化建议`));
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
          document.getElementById('settings-dialog')?.close();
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
      bhWrap.append(insBox);
    }
    sec.append(bhWrap);

    // Collaborative Memory Hub & Periodic Distillation toggles (default ON, every knob user-controllable)
    const memCfg = cfg.memory || {};
    const memOn = memCfg.enabled !== false;
    const memWrap = el('div', 'ui-field');
    const memHead = el('div', 'bh-actions');
    memHead.append(el('span', 'ui-field-label', '共享协作记忆与对话蒸馏（跨端 / 多厂商去中心化）'));
    const openMemBtn = el('button', 'link-btn', '打开共享记忆中心 →');
    openMemBtn.type = 'button';
    openMemBtn.addEventListener('click', () => {
      document.getElementById('settings-dialog')?.close();
      h.openMemory?.();
    });
    memHead.append(openMemBtn);
    memWrap.append(memHead);
    const memList = el('div', 'ui-toggle-list');
    memList.append(toggleRow(
      '启用共享协作记忆中心',
      '默认开启。统一管理个人偏好、项目决策与经验记忆，随时可一键关闭或导出。',
      memOn,
      (on, inp) => commit({ memory: { enabled: on } }, () => { inp.checked = !on; }),
    ));
    if (memOn) {
      memList.append(
        toggleRow('跨 Claude / Codex / Antigravity 自动共享', '不同 AI 厂商和模型共用同一份受治理的共享记忆库，切换服务不丢上下文。', memCfg.shareAcrossAgents !== false, (on, inp) => commit({ memory: { shareAcrossAgents: on } }, () => { inp.checked = !on; })),
        toggleRow('对话自动注入精炼核心记忆索引', '每次启动回复时注入低 Token 占用的核心索引，AI 按需读取细节。', memCfg.autoInject !== false, (on, inp) => commit({ memory: { autoInject: on } }, () => { inp.checked = !on; })),
        toggleRow('定时自动蒸馏对话与用户问题', '按周期扫描近期对话，提炼高频问题与明确偏好，绝不修改原对话、自动脱敏密钥。', memCfg.autoDistill !== false, (on, inp) => commit({ memory: { autoDistill: on } }, () => { inp.checked = !on; })),
        toggleRow('允许跨电脑 / 外部 CLI 令牌快速插拔', '通过可吊销令牌开放标准 HTTP MCP 与去中心化双向同步（仅共享卡，私有卡绝不外泄）。', memCfg.remoteSync !== false, (on, inp) => commit({ memory: { remoteSync: on } }, () => { inp.checked = !on; })),
      );
    }
    memWrap.append(memList);
    if (memOn && memCfg.autoDistill !== false) {
      const distRow = el('div', 'ui-field bh-cadence');
      const curD = String(memCfg.distillDays ?? 3);
      distRow.append(
        el('span', 'sheet-muted', '对话与问题自动蒸馏周期：'),
        segControl(PROACTIVE_CADENCE, PROACTIVE_CADENCE.some(([v]) => v === curD) ? curD : '3', '对话自动蒸馏周期', (v) => commit({ memory: { distillDays: Number(v) } })),
      );
      memWrap.append(distRow);
    }
    sec.append(memWrap);

    // Advanced detail toggles (folded by default so Settings stays airy)
    const more = el('details', 'ui-more-details');
    more.append(el('summary', '', '更多显示细节（侧边栏 / 输入栏 / 消息区）'));
    const detailList = el('div', 'ui-toggle-list');
    const details = [
      ['侧边栏：项目分组', '在左侧对话列表上方显示项目与远程项目', cfg.sidebar.showProjects, (v) => ({ sidebar: { showProjects: v } })],
      ['侧边栏：搜索框', '在左侧顶部显示历史对话全文搜索', cfg.sidebar.showSearch, (v) => ({ sidebar: { showSearch: v } })],
      ['输入栏：权限模式徽章', '在输入框左下角显示当前权限模式标签', cfg.composer.showPermChip, (v) => ({ composer: { showPermChip: v } })],
      ['输入栏：模型与强度摘要', '在输入框底部显示当前模型名与推理强度', cfg.composer.showModelLabel, (v) => ({ composer: { showModelLabel: v } })],
      ['输入栏：快捷键提示语', '在输入框下方显示 Enter 发送等小字提示', cfg.composer.showHint, (v) => ({ composer: { showHint: v } })],
      ['空白页：快捷引导词', '新对话空白页显示“平台功能/定制界面”快捷胶囊', cfg.composer.showStarters, (v) => ({ composer: { showStarters: v } })],
      ['消息区：时间戳', '每条消息下方显示发送/回复时间', cfg.chat.showTimestamps, (v) => ({ chat: { showTimestamps: v } })],
      ['消息区：模型角标', '在回复下方标注实际运行的模型名称', cfg.chat.showModelBadge, (v) => ({ chat: { showModelBadge: v } })],
      ['消息区：工具执行步骤', '显示 AI 读写文件、运行命令的折叠活动过程', cfg.chat.showToolDetails, (v) => ({ chat: { showToolDetails: v } })],
    ];
    for (const [title, desc, checked, makePatch] of details) {
      detailList.append(toggleRow(title, desc, checked, (on, inp) => commit(makePatch(on), () => { inp.checked = !on; })));
    }
    more.append(detailList);
    sec.append(more);

    slot.replaceChildren(sec);
  };

  render();
  loadBehaviorInsights();
  const rerenderOpen = () => {
    if (document.getElementById('settings-dialog')?.open && slot.isConnected) render();
  };
  const unsub1 = onUiConfigChange(rerenderOpen);
  const unsub2 = onBehaviorInsightsChange(rerenderOpen);
  activeCleanup = () => { unsub1(); unsub2(); activeCleanup = null; };
  slot._cleanup = activeCleanup;
  return slot;
}

/** Calm, low-salience logout section placed at the very bottom of Settings to avoid misclicks. */
export function logoutSafeSection(section, h) {
  const sec = section('会话与账户');
  const row = el('div', 'ui-logout-row');
  row.append(el('p', 'sheet-muted', '退出后需要重新输入登录密钥；你的对话、待办和界面配置都会安全保留在服务器上。'));
  const btn = el('button', 'btn btn-ghost btn-sm ui-logout-btn');
  btn.type = 'button';
  btn.append(icon('logout', 16), el('span', '', '退出当前设备登录'));
  btn.addEventListener('click', async () => {
    if (!(await h.confirmLogout?.('退出登录？', '退出后需要重新输入登录密钥才能继续使用。', '退出登录', true))) return;
    document.getElementById('settings-dialog')?.close();
    await h.logout?.();
  });
  row.append(btn);
  sec.append(row);
  return sec;
}
