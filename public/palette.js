// Unified Command & Navigation Kernel:
// 1. Cmd+K / Ctrl+K global Command Palette (jump to chats + ?around= search hits + actions).
// 2. Cmd+F in-chat full-branch search bar (even across deferred historical messages).
// 3. Composer @file, @chat & #memory inline mention autocomplete.
// 4. Zero-cost Context Meter pill in the composer bar with 1-click /compact at >=75%.
import { icon } from './icons.js';
import { el } from './dom.js';
import { getContextMeter, formatContextLabels } from './context-meter.js';
import { paletteSnippetRows } from './snippets.js';
import { findChats } from './mention-chats.js';

const $ = (id) => document.getElementById(id);

let h = null;

/* ---------------- 1. Cmd+K Global Command Palette ---------------- */

let palOpen = false;
let palItems = [];
let palIdx = 0;
let palTimer = null;
let palTurn = 0;

function staticCommands() {
  const convId = h.currentConvId?.();
  const ctxLbl = formatContextLabels(getContextMeter());
  return [
    { id: 'new-chat', group: '常用动作', icon: 'plus', label: '新建对话', hint: 'Ctrl+Shift+O', run: () => h.newChat?.() },
    ...(!convId ? [
      { id: 'handoff-resume', group: '常用动作', icon: 'file-text', label: '从交接文档继续', hint: '/handoff', run: () => h.openHandoff?.({ focusContinue: true }) },
    ] : []),
    ...(convId ? [
      { id: 'find-chat', group: '当前对话', icon: 'search', label: '在当前对话中搜索消息', hint: 'Cmd/Ctrl+F', run: () => openChatFind() },
      { id: 'fork-chat', group: '当前对话', icon: 'git-branch', label: '从此分叉为独立新对话', hint: 'Fork', run: () => h.forkCurrent?.() },
      { id: 'compact-chat', group: '当前对话', icon: 'collapse', label: '压缩当前对话上下文', hint: '/compact', run: () => h.sendCommand?.('/compact') },
      { id: 'handoff-chat', group: '当前对话', icon: 'file-text', label: '让当前 AI 写交接文档', hint: '/handoff', run: () => h.openHandoff?.() },
      { id: 'status-chat', group: '当前对话', icon: 'gauge', label: '查看上下文与花费详情', hint: ctxLbl.short || '/status', run: () => h.openStatus?.() },
      { id: 'export-chat', group: '当前对话', icon: 'download', label: '导出当前对话为 Markdown', run: () => h.exportCurrent?.() },
      { id: 'panel-cp', group: '当前对话', icon: 'undo', label: '查看对话文件快照与回滚', run: () => h.openGitPanel?.({ tab: 'checkpoints' }) },
    ] : []),
    { id: 'panel-files', group: '面板与工作台', icon: 'folder', label: '打开文件与阅读器', run: () => h.openFiles?.() },
    { id: 'panel-term', group: '面板与工作台', icon: 'terminal', label: '打开终端面板', run: () => h.openTerminal?.() },
    { id: 'panel-browser', group: '面板与工作台', icon: 'globe', label: '打开云端浏览器', run: () => h.openBrowser?.() },
    { id: 'panel-side', group: '面板与工作台', icon: 'question', label: '打开旁路提问 (/btw)', run: () => h.openSide?.() },
    { id: 'panel-git', group: '面板与工作台', icon: 'git-branch', label: 'Git 变更、提交与文件快照', run: () => h.openGitPanel?.({ tab: 'git' }) },
    { id: 'open-center', group: '面板与工作台', icon: 'layers', label: '打开效率工作台（每日/待办/记忆）', run: () => h.openCenter?.() },
    { id: 'open-daily', group: '面板与工作台', icon: 'calendar', label: '打开每日任务 (/today)', run: () => h.openCenter?.('daily') },
    { id: 'open-todos', group: '面板与工作台', icon: 'todo', label: '打开待办清单 (/todo)', run: () => h.openCenter?.('todos') },
    { id: 'open-memory', group: '面板与工作台', icon: 'sparkles', label: '打开共享协作记忆中心', run: () => h.openMemory?.() },
    { id: 'open-tasks', group: '面板与工作台', icon: 'clock', label: '打开定时任务', run: () => h.openTasks?.() },
    { id: 'open-monitor', group: '面板与工作台', icon: 'monitor', label: '打开设备监控', run: () => h.openMonitor?.() },
    { id: 'open-usage', group: '账户与设置', icon: 'gauge', label: '查看实时额度、历史账本与用量趋势', run: () => h.openUsage?.() },
    { id: 'open-insights', group: '账户与设置', icon: 'activity', label: '查看个人词云、高频时段与行为画像', run: () => h.openUsage?.(null, { tab: 'portrait' }) },
    { id: 'open-layout', group: '账户与设置', icon: 'sliders', label: '调整按钮与菜单布局', run: () => h.openSettings?.('layout-editor') },
    { id: 'open-perm', group: '账户与设置', icon: 'shield', label: '权限模式与安全策略', run: () => h.openSettings?.('security') },
    { id: 'open-doctor', group: '账户与设置', icon: 'shield', label: '运行环境健康体检 (Doctor)', run: () => h.openSettings?.('doctor') },
    { id: 'open-ext', group: '账户与设置', icon: 'sparkles', label: '管理扩展、MCP 服务与技能', run: () => h.openSettings?.('extensions') },
    { id: 'open-snippets', group: '账户与设置', icon: 'braces', label: '管理常用 Prompt 模板', run: () => h.openSettings?.('snippets') },
    { id: 'open-settings', group: '账户与设置', icon: 'settings', label: '打开设置', run: () => h.openSettings?.() },
    { id: 'open-model', group: '账户与设置', icon: 'sliders', label: '切换 AI 服务 / 模型 / 推理强度', run: () => h.openModelPop?.() },
  ];
}

function renderPaletteList() {
  const list = $('pal-list');
  if (!list) return;
  list.replaceChildren();
  if (!palItems.length) {
    list.append(el('p', 'sheet-muted pal-empty', '没有匹配的命令或历史对话'));
    return;
  }
  palIdx = Math.max(0, Math.min(palIdx, palItems.length - 1));
  let curGroup = '';
  palItems.forEach((it, i) => {
    if (it.group && it.group !== curGroup) {
      curGroup = it.group;
      list.append(el('div', 'pal-group', curGroup));
    }
    const row = el('button', `pal-item${i === palIdx ? ' active' : ''}`);
    row.type = 'button';
    row.dataset.idx = String(i);
    const left = el('span', 'pal-item-main');
    left.append(icon(it.icon || 'search', 16));
    const txt = el('span', 'pal-item-txt');
    txt.append(el('span', 'pal-item-title', it.label));
    if (it.sub) txt.append(el('span', 'pal-item-sub', it.sub));
    left.append(txt);
    row.append(left);
    if (it.hint) row.append(el('span', 'pal-item-hint', it.hint));
    row.addEventListener('click', () => runPaletteItem(i));
    list.append(row);
  });
  list.querySelector('.pal-item.active')?.scrollIntoView({ block: 'nearest' });
}

function runPaletteItem(i) {
  const it = palItems[i];
  closePalette();
  it?.run?.();
}

async function queryPalette(raw) {
  clearTimeout(palTimer); // the hits still on their way belong to the text before
  const turn = (palTurn += 1);
  const q = String(raw || '').trim().toLowerCase();
  const found = staticCommands().filter((c) => !q || c.label.toLowerCase().includes(q) || (c.hint || '').toLowerCase().includes(q));
  const tpl = paletteSnippetRows(q, () => { if (palOpen) queryPalette($('pal-input')?.value || ''); });
  const cmds = q ? [...tpl, ...found] : [...found, ...tpl];
  palItems = cmds;
  palIdx = 0;
  renderPaletteList();
  if (!q) return;
  palTimer = setTimeout(async () => {
    try {
      const { conversations } = await h.api(`/api/conversations?q=${encodeURIComponent(q)}&limit=12`);
      if (!palOpen || turn !== palTurn) return;
      const convHits = (conversations || []).map((c) => ({
        id: `conv:${c.id}`,
        group: '历史对话命中',
        icon: 'message',
        label: c.title || '新对话',
        sub: c.snippet || (c.matchCount ? `命中 ${c.matchCount} 处` : ''),
        hint: c.matchedMessageId ? '直达消息' : '打开',
        run: () => h.openConversation?.(c.id, { around: c.matchedMessageId || null, highlightQuery: q }),
      }));
      palItems = [...cmds, ...convHits];
      renderPaletteList();
    } catch { /* ignore */ }
  }, 140);
}

export function openPalette() {
  const dlg = $('palette-dialog');
  const inp = $('pal-input');
  if (!dlg || !inp) return;
  palOpen = true;
  if (!dlg.open) dlg.showModal();
  inp.value = '';
  queryPalette('');
  inp.focus();
}

export function closePalette() {
  const dlg = $('palette-dialog');
  palOpen = false;
  clearTimeout(palTimer);
  if (dlg?.open) dlg.close();
}

/* ---------------- 2. In-Chat Cmd+F Search Bar ---------------- */

let findHits = [];
let findIdx = 0;
let findTimer = null;
let findTurn = 0;

export function closeChatFind() {
  const bar = $('chat-find');
  if (bar) bar.hidden = true;
  clearTimeout(findTimer);
  findTurn += 1;
  findHits = [];
}

export function openChatFind() {
  if (!h?.currentConvId?.()) { h?.toast?.('当前还没有打开对话'); return; }
  const bar = $('chat-find');
  const inp = $('chat-find-input');
  if (!bar || !inp) return;
  bar.hidden = false;
  inp.focus();
  inp.select();
}

async function jumpFindHit(idx) {
  if (!findHits.length) return;
  findIdx = (idx + findHits.length) % findHits.length;
  const hit = findHits[findIdx];
  const cnt = $('chat-find-count');
  if (cnt) cnt.textContent = `${findIdx + 1} / ${findHits.length}`;
  await h.jumpToMessage?.(hit.messageId, $('chat-find-input')?.value || '');
}

/* ---------------- 3. Context Meter moved to context-meter.js ---------------- */

/* ---------------- 4. @file, @chat & #memory Mention Autocomplete ---------------- */

let mentionTimer = null;
let mentionOpen = false;
let mentionItems = [];
let mentionIdx = 0;
let mentionRange = null; // { start, end, sigil }

export function closeMention() {
  clearTimeout(mentionTimer);
  const pop = $('mention-pop');
  if (pop) pop.hidden = true;
  mentionOpen = false;
  mentionItems = [];
  mentionRange = null;
}

function renderMention() {
  const pop = $('mention-pop');
  if (!pop) return;
  if (!mentionItems.length) { pop.hidden = true; mentionOpen = false; return; }
  pop.hidden = false;
  mentionOpen = true;
  mentionIdx = Math.max(0, Math.min(mentionIdx, mentionItems.length - 1));
  pop.replaceChildren();
  let active = null;
  mentionItems.forEach((it, i) => {
    if (it.group && it.group !== mentionItems[i - 1]?.group) pop.append(mentionGroup(it.group, mentionItems.filter((x) => x.group === it.group).length));
    const b = el('button', `cmd-item${it.group ? ' cmd-chat' : ''}${i === mentionIdx ? ' active' : ''}`);
    b.type = 'button';
    if (i === mentionIdx) active = b;
    b.append(el('span', 'cmd-name', it.title), el('span', 'cmd-desc', it.desc || ''));
    b.addEventListener('pointerdown', (e) => e.preventDefault()); // the text field keeps the focus
    b.addEventListener('click', () => applyMention(i)); // not on touch: that may be a scroll
    pop.append(b);
  });
  if (mentionIdx) active.scrollIntoView({ block: 'nearest' });
}

/** A group's name stays in view at the list's edge while its rows are scrolled out; a tap goes to them. */
function mentionGroup(name, count) {
  const b = el('button', 'cmd-group', `${name}（${count}）`);
  b.type = 'button';
  b.tabIndex = -1;
  b.addEventListener('pointerdown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    const pop = $('mention-pop');
    pop.scrollTop += b.nextElementSibling.getBoundingClientRect().top - pop.getBoundingClientRect().top - b.offsetHeight;
  });
  return b;
}

/** Files, then chats. One of the two may fail (a project's computer is offline) without the other. */
async function filesAndChats(q) {
  const key = h.currentProjectKey?.() || 'default';
  const found = await Promise.allSettled([
    h.api(`/api/projects/${encodeURIComponent(key)}/search?mode=files&q=${encodeURIComponent(q)}&limit=10`)
      .then((res) => (res.items || []).map((f) => ({ title: f.name, desc: f.path, insert: `\`${f.path}\`` }))),
    findChats(h, q),
  ]);
  return found.flatMap((r) => r.value || []);
}

function applyMention(i) {
  const it = mentionItems[i];
  const input = h?.input?.();
  if (!it || !input || !mentionRange) return;
  const val = input.value;
  const next = `${val.slice(0, mentionRange.start)}${it.insert} ${val.slice(mentionRange.end)}`;
  input.value = next;
  const pos = mentionRange.start + it.insert.length + 1;
  input.setSelectionRange(pos, pos);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  closeMention();
  input.focus();
}

function checkMention(input) {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const m = before.match(/(?:^|\s)([@#])([^\s@#]{0,60})$/);
  if (!m) { closeMention(); return; }
  const sigil = m[1];
  const q = m[2];
  const start = pos - m[2].length - 1;
  const range = { start, end: pos, sigil };
  mentionRange = range;
  // Not any more once the text was typed on, sent or left while the list was on its way.
  const wanted = () => mentionRange === range && input.value.slice(start, pos) === sigil + q;
  clearTimeout(mentionTimer);
  mentionTimer = setTimeout(async () => {
    try {
      if (sigil === '@') {
        const items = await filesAndChats(q);
        if (!wanted()) return;
        mentionItems = items;
      } else {
        const res = await h.api(`/api/memory?q=${encodeURIComponent(q)}`);
        if (!wanted()) return;
        mentionItems = (res.cards || []).slice(0, 10).map((c) => ({
          title: c.title, desc: c.id, insert: `[记忆:${c.id}]`,
        }));
      }
      mentionIdx = 0;
      renderMention();
    } catch { if (mentionRange === range) closeMention(); }
  }, 130);
}

export function handleMentionKey(e) {
  if (!mentionOpen || !mentionItems.length) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    mentionIdx = (mentionIdx + (e.key === 'ArrowDown' ? 1 : mentionItems.length - 1)) % mentionItems.length;
    renderMention();
    return true;
  }
  if (e.key === 'Tab' || e.key === 'Enter') {
    e.preventDefault();
    applyMention(mentionIdx);
    return true;
  }
  if (e.key === 'Escape') { e.preventDefault(); closeMention(); return true; }
  return false;
}

/* ---------------- Init ---------------- */

export function initPalette(hooks) {
  h = hooks;
  const dlg = $('palette-dialog');
  const inp = $('pal-input');
  if (dlg && inp) {
    dlg.addEventListener('click', (e) => { if (e.target === dlg) closePalette(); });
    dlg.addEventListener('close', () => { palOpen = false; });
    inp.addEventListener('input', () => queryPalette(inp.value));
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (palItems.length) { palIdx = (palIdx + (e.key === 'ArrowDown' ? 1 : palItems.length - 1)) % palItems.length; renderPaletteList(); }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        runPaletteItem(palIdx);
      }
    });
  }

  // In-chat Cmd+F bar
  const findInp = $('chat-find-input');
  findInp?.addEventListener('input', () => {
    clearTimeout(findTimer);
    const turn = (findTurn += 1);
    const q = findInp.value.trim();
    const cnt = $('chat-find-count');
    if (!q) { findHits = []; if (cnt) cnt.textContent = ''; return; }
    findTimer = setTimeout(async () => {
      const id = h.currentConvId?.();
      if (!id) return;
      try {
        const res = await h.api(`/api/conversations/${encodeURIComponent(id)}/search?q=${encodeURIComponent(q)}`);
        if (turn !== findTurn) return; // closed, or another query, or another chat
        findHits = res.hits || [];
        if (cnt) cnt.textContent = findHits.length ? `1 / ${findHits.length}` : '0 命中';
        if (findHits.length) jumpFindHit(0);
      } catch { /* ignore */ }
    }, 180);
  });
  findInp?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); jumpFindHit(findIdx + (e.shiftKey ? -1 : 1)); }
    if (e.key === 'Escape') { e.preventDefault(); closeChatFind(); }
  });
  $('chat-find-prev')?.addEventListener('click', () => jumpFindHit(findIdx - 1));
  $('chat-find-next')?.addEventListener('click', () => jumpFindHit(findIdx + 1));
  $('chat-find-close')?.addEventListener('click', closeChatFind);

  // Composer @file, @chat / #memory trigger
  const composerInput = h.input?.();
  composerInput?.addEventListener('input', () => checkMention(composerInput));
  composerInput?.addEventListener('blur', () => setTimeout(closeMention, 160));

  // Global Cmd+K / Cmd+F shortcuts
  document.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey || e.metaKey)) return;
    if (e.key.toLowerCase() === 'k' && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      if (palOpen) closePalette(); else openPalette();
    } else if (e.key.toLowerCase() === 'f' && !e.shiftKey && !e.altKey && h.currentConvId?.() && !$('files-panel')?.contains(document.activeElement)) {
      e.preventDefault();
      openChatFind();
    }
  });
}
