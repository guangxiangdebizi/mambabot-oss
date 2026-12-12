// Slimmed facade: /status, conversation sharing, Markdown export, browser notifications,
// "/" command palette, and focused "+" composer menu. Settings & Usage live in their own
// dedicated modules (settings.js, usage.js) and are re-exported here for clean compatibility.
import { icon } from './icons.js';
import { openMonitor } from './monitor.js';
import { openCenter } from './center.js';
import { el } from './dom.js';
import { initTasks, openTasks, stopTasksPoll, whenInZone as when } from './tasks.js';
import { isModuleEnabled } from './ui-prefs.js';
import { openSettings } from './settings.js';
import { openUsage } from './usage.js';
import { showSystemNotification } from './notify-ui.js';
import { getContextMeter } from './palette.js';

export { openSettings, openTasks, openUsage };

let h = null;
const $ = (id) => document.getElementById(id);

function button(text, cls, onClick, iconName) {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 16));
  b.append(el('span', '', text));
  b.addEventListener('click', onClick);
  return b;
}

function section(title, ...extra) {
  const s = el('section', 'sheet-section');
  const head = el('div', 'sheet-section-head');
  head.append(el('h3', 'sheet-h', title), ...extra);
  s.append(head);
  return s;
}

const runtimeOf = (id) => h.runtimes().find((r) => r.id === id) || null;

/* ================= notifications ================= */

export function notify(text, opts = {}) {
  showSystemNotification('MambaBot', text, opts);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && document.title.startsWith('● ')) document.title = document.title.slice(2);
});

/* ================= Markdown export ================= */

export async function exportMarkdown(id) {
  let conv;
  try { conv = (await h.api(`/api/conversations/${id}`)).conversation; } catch (err) {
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

export async function exportJson(id) {
  let conv;
  try { conv = (await h.api(`/api/conversations/${id}`)).conversation; } catch (err) {
    if (err.status !== 401) h.toast(err.message);
    return;
  }
  const title = conv.title || '新对话';
  const payload = {
    exportedAt: new Date().toISOString(),
    id: conv.id, title, projectId: conv.projectId || null,
    settings: conv.settings || null, leafId: conv.leafId,
    messages: conv.messages,
  };
  const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
  const a = el('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${title.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 60) || 'chat'}.json`;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

/* ================= sharing ================= */

const shareUrl = (token) => `${location.origin}/s/${token}`;

export async function openShare(convId) {
  const dlg = $('share-dialog');
  const body = $('share-body');
  let share = null;
  let busy = false;
  let expiryHours = '';
  const render = (error = '') => {
    body.replaceChildren();
    if (!share) {
      body.append(el('p', 'dialog-text', '生成一个只读链接，拿到链接的人不用登录就能看到当前分支的对话、内联图片与展示的文件。不含工具输入输出与授权细节。'));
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
      const meta = [
        `快照时间 ${when(share.updatedAt)}`,
        `${share.messageCount} 条消息`,
        share.mediaCount ? `${share.mediaCount} 个白名单媒体` : '',
        share.expiresAt ? (share.expired ? '已过期' : `${when(share.expiresAt)} 过期`) : '永久有效',
      ].filter(Boolean).join(' · ');
      body.append(row, el('p', 'sheet-muted', `${meta}。之后有新内容可点“更新为当前内容”，链接不变。`));
    }
    const expRow = el('label', 'share-exp-row');
    expRow.append(el('span', '', '有效期'));
    const sel = el('select', 'share-exp-sel');
    for (const [v, lbl] of [['', '永不过期'], ['24', '24 小时后过期'], ['168', '7 天后过期'], ['720', '30 天后过期']]) {
      const opt = el('option', '', lbl);
      opt.value = v;
      sel.append(opt);
    }
    sel.value = expiryHours;
    sel.addEventListener('change', () => { expiryHours = sel.value; });
    expRow.append(sel);
    body.append(expRow);
    if (error) body.append(el('p', 'sheet-error', error));
    const actions = el('div', 'share-actions');
    if (share) {
      actions.append(button('停止分享', 'btn btn-ghost danger-text', () => act('DELETE', '已停止分享，旧链接失效')), el('span', 'spacer'));
    }
    actions.append(
      button('关闭', 'btn btn-ghost', () => dlg.close()),
      button(share ? '更新为当前内容' : '创建链接', 'btn btn-primary', () => act('POST', share ? '已更新' : '链接已创建'), share ? 'refresh' : 'share'),
    );
    for (const b of actions.querySelectorAll('button')) b.disabled = busy;
    body.append(actions);
  };
  const act = async (method, okText) => {
    busy = true;
    render();
    try {
      const payload = method === 'POST' ? { expiresInHours: expiryHours ? Number(expiryHours) : null } : undefined;
      share = (await h.api(`/api/conversations/${convId}/share`, { method, body: payload })).share;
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
  if (data?.lastCompact) ctxSec.append(el('p', 'sheet-muted', `当前分支已压缩 ${data.compactions} 次，最近一次在${when(data.lastCompact.at)}。`));
  if (data?.injectedMemory?.injectedCards?.length) {
    const im = data.injectedMemory;
    const names = im.injectedCards.map((c) => `${c.mode === 'pinned' ? '★' : ''}${c.title}`).join('、');
    ctxSec.append(el('p', 'sheet-muted', `已注入共享记忆（${im.injectedCards.length} 张 · 约 ${im.estTokens} tokens）：${names}${im.omittedPinned?.length ? `（另有 ${im.omittedPinned.length} 张置顶未注入）` : ''}`));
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
    : '把较早的对话总结成摘要，释放上下文空间。也可直接发送 /compact。'));
  ctxSec.append(compactRow);
  body.append(ctxSec);

  const spendSec = section('花费');
  if (data) {
    const { branch, cli } = data.spend;
    const dl = el('dl', 'kv');
    if (cli && cli.missing < cli.sessions) dl.append(el('dt', '', '本对话累计'), el('dd', '', `${usd(cli.costUsd)}（含所有分支）`));
    const recorded = branch.replies - branch.unrecorded;
    const planOnly = data.provider === 'codex' || data.provider === 'gemini';
    dl.append(el('dt', '', '当前分支'), el('dd', '', recorded ? (planOnly && !branch.costUsd ? `${recorded} 条回复有记录` : `${usd(branch.costUsd)}（${recorded} 条回复有记录）`) : `共 ${branch.replies} 条回复（按套餐额度计入）`));
    if (recorded) dl.append(el('dt', '', '当前分支 tokens'), el('dd', '', `输入 ${tokens(branch.inputTokens)} · 输出 ${tokens(branch.outputTokens)} · 缓存读 ${tokens(branch.cacheReadTokens)} · 缓存写 ${tokens(branch.cacheWriteTokens)}`));
    spendSec.append(dl);
    if (cli && cli.missing < cli.sessions) {
      spendSec.append(el('p', 'sheet-muted', `“本对话累计”与终端 /cost 同源${cli.missing ? `，有 ${cli.missing} 个会话记录缺失` : ''}。`));
    }
    spendSec.append(el('p', 'sheet-muted', data.provider === 'codex'
      ? 'Codex 回复按 ChatGPT 套餐额度消耗，不折算金额。'
      : data.provider === 'gemini'
      ? 'Antigravity 回复按 Google AI 套餐额度消耗；实时配额可在「额度与用量」查看。'
      : '金额按 API 标价折算，订阅账号实际按套餐额度消耗。'));
    spendSec.append(
      button('查看实时额度与用量 →', 'link-btn', () => { $('status-dialog').close(); openUsage(); }),
      button('导出完整 JSON 备份', 'link-btn', () => status.convId && exportJson(status.convId)),
    );
  } else {
    spendSec.append(el('p', 'sheet-muted', error ? '—' : '正在读取…'));
  }
  body.append(spendSec);
}

/* ================= "/" command palette ================= */

const WEB_COMMANDS = [
  { name: 'new', description: '新建对话', run: () => h.newChat() },
  { name: 'clear', description: '开始新对话（网页端每个对话上下文独立）', run: () => h.newChat() },
  { name: 'model', description: '选择模型和推理强度', run: () => h.openModelPop() },
  { name: 'effort', description: '调整推理强度', run: () => h.openModelPop() },
  { name: 'btw', argumentHint: '<问题>', description: '旁路提问：在右侧“提问”面板马上回答，不打断当前任务', needs: 'btw', mod: 'side', run: () => h.setComposer('/btw ') },
  { name: 'compact', description: '压缩当前对话上下文，释放空间', needs: 'compact', run: () => h.sendCommand('/compact') },
  { name: 'status', description: '查看当前对话上下文占用和花费', run: () => openStatus() },
  { name: 'context', description: '同 /status：上下文占用明细', needs: 'context', run: () => openStatus() },
  { name: 'cost', description: '同 /status：本对话花费', run: () => openStatus() },
  { name: 'usage', description: '打开「额度与用量」查看各服务实时配额与重置倒计时', run: () => openUsage() },
  { name: 'settings', description: '打开系统设置（外观、AI、权限、连接、版本）', run: () => openSettings() },
  { name: 'ui', description: '打开「外观与布局」定制预设、引导退隐与模块开关', run: () => openSettings('appearance') },
  { name: 'changelog', description: '查看 MambaBot 版本更新日志与检查更新', run: () => openSettings('about') },
  { name: 'doctor', description: '打开环境健康体检（诊断引擎、密钥与连接状态）', run: () => openSettings('about') },
  { name: 'export-json', description: '导出当前对话完整 JSON 备份', run: () => h.currentConv()?.id && exportJson(h.currentConv().id) },
  { name: 'insights', description: '让 AI 结合本机使用习惯复盘并优化界面布局', run: () => h.askAi?.('请读取我最近的本机使用习惯洞察（get_behavior_insights），结合数据逐条跟我说说哪些界面或功能值得开启、调整或精简') },
  { name: 'help', description: '向 AI 询问 MambaBot 全部功能与定制方式', run: () => h.askAi?.('介绍一下 MambaBot 当前有哪些功能，以及怎么帮你定制界面布局') },
  { name: 'today', description: '打开每日任务（工作台）', mod: 'daily', run: () => openCenter('daily') },
  { name: 'todo', description: '打开待办清单（工作台）', mod: 'todos', run: () => openCenter('todos') },
  { name: 'memory', description: '打开共享协作记忆中心', mod: 'memory', run: () => h.openMemory?.() },
  { name: 'tasks', description: '查看和管理定时任务', mod: 'tasks', run: () => openTasks() },
  { name: 'monitor', description: '打开设备监控', mod: 'monitor', run: () => openMonitor() },
  { name: 'rename', description: '重命名当前对话', run: () => h.renameCurrent() },
  { name: 'fork', description: '将当前对话分叉为独立新对话', run: () => h.forkCurrent?.() },
  { name: 'find', description: '在当前对话内搜索历史消息 (⌘/Ctrl+F)', run: () => h.openChatFind?.() },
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
  } catch { palette.cli = []; } finally {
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
  if (!palette.items.length) pop.append(el('p', 'slash-empty', palette.loading ? '正在读取指令…' : '没有匹配的指令'));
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
  if (c.web) { h.setComposer(''); c.run(); }
  else h.setComposer(`/${c.name} `);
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
  } else return;
  e.preventDefault();
  e.stopPropagation();
}

/* ================= "+" menu (focused message-context actions) ================= */

const PERM_CHOICES = [
  ['manual', '逐条确认'],
  ['acceptEdits', '自动改文件'],
  ['auto', '自动判断'],
  ['bypassPermissions', '完全放行'],
];
const PERM_TEXT = Object.fromEntries(PERM_CHOICES);

function openPermSubmenu(anchor) {
  const cur = h.prefs?.()?.permissionMode || 'auto';
  const items = PERM_CHOICES.map(([value, label]) => ({
    icon: value === cur ? 'check' : 'shield',
    label: value === cur ? `${label}（当前）` : label,
    danger: value === 'bypassPermissions',
    run: async () => {
      if (value === cur) return;
      try {
        const { prefs } = await h.api('/api/prefs', { method: 'PUT', body: { permissionMode: value } });
        window.dispatchEvent(new CustomEvent('mambabot:prefs', { detail: prefs }));
        h.toast?.(`已切换为「${label}」，下一条回复生效`);
      } catch (err) {
        if (err.status !== 401) h.toast?.(err.message);
      }
    },
  }));
  // Re-open after closePops() tick so the submenu stays anchored cleanly on the "+" button.
  setTimeout(() => h.openMenu(anchor, items), 0);
}

export function openPlusMenu(anchor) {
  const curMode = h.prefs?.()?.permissionMode || 'auto';
  const meter = getContextMeter();
  const pct = meter ? Math.max(0, Math.min(100, Math.round(meter.pct || 0))) : null;
  const curConv = h.currentConv?.();
  const canCompact = Boolean(curConv?.id && !curConv.live && h.currentRuntime?.()?.features?.compact !== false);
  const items = [
    { icon: 'file', label: '上传文件或图片', run: () => h.pickFiles() },
    { icon: 'slash', label: '插入指令 (/)', run: () => h.setComposer('/') },
    { icon: 'shield', label: `权限模式：${PERM_TEXT[curMode] || curMode} ›`, run: () => openPermSubmenu(anchor) },
    { icon: 'question', label: '旁路提问 (/btw)', mod: 'side', run: () => h.openSide() },
    { icon: 'collapse', label: pct !== null ? `上下文与花费（已用 ${pct}%）` : '上下文与花费', run: () => openStatus() },
    ...(pct !== null && pct >= 75 && canCompact
      ? [{ icon: 'layers', label: `压缩上下文 (/compact · ${pct}%)`, run: () => h.sendCommand('/compact') }]
      : []),
    { icon: 'gauge', label: '额度与用量', run: () => openUsage() },
    { icon: 'settings', label: '设置', run: () => openSettings() },
  ].filter((x) => !x.mod || isModuleEnabled(x.mod));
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
    if (e.target.closest('[data-close]') || !e.target.closest('.viewer-bar, .viewer-nav, #viewer-img')) viewer.close();
  });
  viewer.addEventListener('close', () => { $('viewer-img').removeAttribute('src'); });
  for (const id of ['tasks-dialog', 'status-dialog']) {
    const dlg = $(id);
    dlg.addEventListener('click', (e) => {
      if (e.target.closest('[data-close]') || e.target === dlg) dlg.close();
    });
    dlg.addEventListener('close', () => {
      if (id === 'tasks-dialog') stopTasksPoll();
    });
  }
}
