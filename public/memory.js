// Collaborative Memory Hub & Periodic Conversation Distillation UI sheet (#memory-dialog).
// Three focused views:
// 1. 记忆卡片 (Cards): cognitive-typed cards, search, create/edit/pin/ratify/archive, provenance badges.
// 2. 定时蒸馏 (Distill): auto-distill toggle, cadence, 1-click local distillation, AI deep consolidation, import.
// 3. 跨端接入 (Connect): scoped revocable tokens + 1-click copy snippets for Claude Code, Codex, Antigravity & peer sync.
import { icon } from './icons.js';
import { el } from './dom.js';
import { getUiConfig, saveUiPatch } from './ui-prefs.js';

const $ = (id) => document.getElementById(id);

const KIND_META = {
  profile: { label: '偏好画像', desc: '长期协作偏好与习惯' },
  project: { label: '项目决策', desc: '架构决策与关键约束' },
  lesson: { label: '经验教训', desc: '避坑与可复用方法' },
  distilled: { label: '对话蒸馏', desc: '从近期对话自动提炼' },
  shared: { label: '共享协作', desc: '跨设备跨模型共享背景' },
};
const KIND_KEYS = ['all', 'profile', 'project', 'lesson', 'distilled', 'shared', 'archived'];
const DISTILL_CADENCE = [['1', '每天'], ['3', '每 3 天'], ['7', '每周'], ['0', '仅手动']];

let h = {};
let data = null;
let loading = false;
let error = '';
let activeTab = 'cards'; // 'cards' | 'distill' | 'connect'
let filterKind = 'all';
let searchText = '';
let editingCard = null; // null | 'new' | card object
let mintedToken = null; // { token, record } shown once after creation
let busyAction = false;

function fmtTime(iso) {
  if (!iso) return '尚未运行';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

function copyText(text, okMsg = '已复制到剪贴板') {
  if (!navigator.clipboard?.writeText) { h.toast?.('当前浏览器不支持自动复制，请手动选择复制'); return; }
  navigator.clipboard.writeText(text).then(() => h.toast?.(okMsg)).catch(() => h.toast?.('复制失败，请手动选择'));
}

function segControl(options, current, label, onPick) {
  const seg = el('div', 'seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', label);
  for (const [val, text] of options) {
    const b = el('button', '', text);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(val === current));
    b.addEventListener('click', () => { if (val !== current) onPick(val); });
    seg.append(b);
  }
  return seg;
}

export function initMemory(hooks) {
  h = hooks;
  const dlg = $('memory-dialog');
  if (!dlg) return;
  dlg.querySelector('[data-close]')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
}

export async function openMemory(tab = null) {
  const dlg = $('memory-dialog');
  if (!dlg) return;
  if (tab) activeTab = tab;
  editingCard = null;
  if (!dlg.open) dlg.showModal();
  await loadMemory();
}

export function refreshMemoryIfOpen() {
  if ($('memory-dialog')?.open) loadMemory({ silent: true });
}

async function loadMemory({ silent = false } = {}) {
  if (!silent) { loading = true; error = ''; render(); }
  try {
    const qs = filterKind === 'archived' ? '?archived=1' : '';
    const [m, inj] = await Promise.all([h.api(`/api/memory${qs}`), h.api('/api/memory/injection-preview').catch(() => null)]);
    data = { ...m, injection: inj?.injection || null };
    error = '';
  } catch (err) {
    if (err.status !== 401) error = err.message;
  } finally {
    loading = false;
    render();
  }
}

function render() {
  const body = $('memory-body');
  if (!body) return;
  body.replaceChildren();

  const memCfg = getUiConfig().memory || {};
  const enabled = memCfg.enabled !== false;

  // Compact header bar: master switch status + 3-tab navigation
  const top = el('div', 'mem-top');
  const tabs = el('div', 'seg mem-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [id, label] of [['cards', '记忆卡片'], ['distill', '定时蒸馏'], ['connect', '跨端接入']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(activeTab === id));
    b.addEventListener('click', () => { activeTab = id; editingCard = null; render(); });
    tabs.append(b);
  }
  const statusPill = el('span', `mem-pill ${enabled ? 'on' : 'off'}`, enabled ? `已开启 · ${data?.stats?.active ?? 0} 张活跃` : '已暂停（可在设置开启）');
  top.append(tabs, statusPill);
  body.append(top);

  if (error) body.append(el('p', 'sheet-error', `读取失败：${error}`));
  if (loading && !data) {
    body.append(el('p', 'sheet-muted', '正在读取共享记忆中心…'));
    return;
  }

  if (activeTab === 'cards') renderCardsTab(body);
  else if (activeTab === 'distill') renderDistillTab(body);
  else renderConnectTab(body);
}

/* ---------------- Tab 1: Memory Cards ---------------- */

function renderCardsTab(body) {
  const bar = el('div', 'mem-bar');
  const search = el('input', 'mem-search');
  search.type = 'search';
  search.placeholder = '搜索标题、标签或正文…';
  search.value = searchText;
  search.addEventListener('input', () => { searchText = search.value; renderListOnly(); });

  const newBtn = el('button', 'btn btn-primary btn-sm');
  newBtn.type = 'button';
  newBtn.append(icon('plus', 15), el('span', '', '新建记忆卡'));
  newBtn.addEventListener('click', () => { editingCard = editingCard === 'new' ? null : 'new'; render(); });
  bar.append(search, newBtn);
  body.append(bar);

  const chips = el('div', 'mem-chips');
  for (const k of KIND_KEYS) {
    const label = k === 'all' ? '全部' : k === 'archived' ? `已归档 (${data?.stats?.archived ?? 0})` : KIND_META[k].label;
    const b = el('button', 'mem-chip', label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(filterKind === k));
    b.addEventListener('click', () => {
      const needReload = (filterKind === 'archived') !== (k === 'archived');
      filterKind = k;
      if (needReload) loadMemory({ silent: true });
      else render();
    });
    chips.append(b);
  }
  body.append(chips);

  if (data?.injection) {
    const inj = data.injection;
    const barBox = el('div', 'mem-budget-bar');
    const warnBits = [];
    if (inj.omittedPinned?.length) warnBits.push(`${inj.omittedPinned.length} 张置顶超上限未注入`);
    if (inj.truncatedCards?.length) warnBits.push(`${inj.truncatedCards.length} 张置顶内容超 220 字被截断`);
    barBox.append(
      el('span', '', `每次对话自动注入：${inj.injectedCards.length} 张卡 · ${inj.charCount}/${inj.maxChars} 字（约 ${inj.estTokens} tokens）`),
      ...(warnBits.length ? [el('span', 'mem-warn', `⚠ ${warnBits.join('；')}`)] : []),
    );
    body.append(barBox);
  }

  if (editingCard) body.append(buildCardEditor(editingCard === 'new' ? null : editingCard));

  const listWrap = el('div', 'mem-list');
  listWrap.id = 'mem-card-list';
  body.append(listWrap);
  renderListOnly();
}

function renderListOnly() {
  const wrap = $('mem-card-list');
  if (!wrap) return;
  wrap.replaceChildren();
  const q = searchText.trim().toLowerCase();
  const cards = (data?.cards || []).filter((c) => {
    if (filterKind === 'archived') { if (c.status !== 'archived') return false; }
    else { if (c.status === 'archived') return false; if (filterKind !== 'all' && c.kind !== filterKind) return false; }
    if (!q) return true;
    return `${c.id} ${c.title} ${(c.tags || []).join(' ')} ${c.body}`.toLowerCase().includes(q);
  });
  if (!cards.length) {
    const empty = el('div', 'mem-empty');
    empty.append(
      el('p', '', '还没有符合条件的记忆卡片。'),
      el('p', 'sheet-muted', '你可以点右上角“新建记忆卡”、切换到“定时蒸馏”自动从近期对话提炼，或在聊天里直接让 AI 帮你记住偏好与决策。'),
    );
    wrap.append(empty);
    return;
  }
  for (const c of cards) wrap.append(buildCardItem(c));
}

function buildCardItem(c) {
  const item = el('article', `mem-card${c.status === 'candidate' ? ' candidate' : ''}`);
  const head = el('div', 'mem-card-head');
  const titleWrap = el('div', 'mem-card-title');
  if (c.pinned) titleWrap.append(icon('pin', 14));
  titleWrap.append(el('strong', '', c.title));
  const badges = el('div', 'mem-badges');
  badges.append(el('span', 'mem-badge kind', KIND_META[c.kind]?.label || c.kind));
  badges.append(el('span', `mem-badge ${c.scope === 'private' ? 'priv' : 'shared'}`, c.scope === 'private' ? '仅本机' : '跨端共享'));
  if (c.status === 'candidate') badges.append(el('span', 'mem-badge warn', '待确认'));
  head.append(titleWrap, badges);

  const preview = el('p', 'mem-card-body', c.body.slice(0, 260) + (c.body.length > 260 ? '…' : ''));
  const meta = el('div', 'mem-card-meta');
  const prov = c.provenance || {};
  const srcLabel = prov.source === 'distill' ? '自动蒸馏' : prov.source === 'sync' ? `跨端同步 (${prov.device || 'peer'})` : prov.source === 'agent' ? `AI (${prov.provider || 'agent'})` : '手动编辑';
  meta.append(el('span', '', `${c.id} · v${c.version || 1} · ${srcLabel} · ${fmtTime(c.updatedAt)}`));

  const acts = el('div', 'mem-card-acts');
  const isConflict = c.status === 'candidate' && (c.tags || []).includes('conflict');
  if (isConflict) {
    const keepL = el('button', 'btn btn-ghost btn-sm', '保留本地版');
    keepL.type = 'button';
    keepL.addEventListener('click', () => resolveConflict(c.id, 'keep_local'));
    const useR = el('button', 'btn btn-primary btn-sm', '采纳此冲突版');
    useR.type = 'button';
    useR.addEventListener('click', () => resolveConflict(c.id, 'accept_conflict'));
    acts.append(keepL, useR);
  } else if (c.status === 'candidate') {
    const ratify = el('button', 'btn btn-primary btn-sm', '确认生效');
    ratify.type = 'button';
    ratify.addEventListener('click', () => patchCard(c.id, { status: 'active', baseRev: c.rev }, '记忆卡已确认生效'));
    acts.append(ratify);
  }
  if (c.status === 'archived') {
    const rest = el('button', 'link-btn', '恢复生效');
    rest.type = 'button';
    rest.addEventListener('click', () => patchCard(c.id, { status: 'active' }, '已恢复生效'));
    const hardDel = el('button', 'link-btn danger', '彻底删除');
    hardDel.type = 'button';
    hardDel.addEventListener('click', async () => {
      if (!(await h.confirm?.('彻底删除记忆卡？', `将永久删除“${c.title}”及其 Markdown 文件，不可恢复。`, '删除', true))) return;
      await h.api(`/api/memory/cards/${encodeURIComponent(c.id)}?hard=1`, { method: 'DELETE' });
      h.toast?.('已彻底删除');
      await loadMemory({ silent: true });
    });
    acts.append(rest, hardDel);
  } else {
    const pinBtn = el('button', 'link-btn', c.pinned ? '取消置顶' : '置顶注入');
    pinBtn.type = 'button';
    pinBtn.addEventListener('click', () => patchCard(c.id, { pinned: !c.pinned, baseRev: c.rev }, c.pinned ? '已取消置顶' : '已置顶到每次对话核心记忆'));
    const editBtn = el('button', 'link-btn', '编辑');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => { editingCard = c; render(); });
    const delBtn = el('button', 'link-btn danger', '归档');
    delBtn.type = 'button';
    delBtn.addEventListener('click', () => archiveCard(c));
    acts.append(pinBtn, editBtn, delBtn);
  }

  item.append(head, preview, meta, acts);
  if (c.history?.some((x) => x.body)) {
    const det = el('details', 'mem-hist');
    det.append(el('summary', '', `历史版本快照 (${c.history.filter((x) => x.body).length})`));
    for (const ver of c.history.filter((x) => x.body)) {
      const row = el('div', 'mem-hist-row');
      row.append(el('span', 'sheet-muted', `v${ver.version} · ${fmtTime(ver.updatedAt)} · ${ver.actor || 'owner'}`));
      const rb = el('button', 'link-btn', '一键回滚');
      rb.type = 'button';
      rb.addEventListener('click', () => rollbackCard(c.id, ver.version));
      row.append(rb);
      det.append(row);
    }
    item.append(det);
  }
  return item;
}

async function rollbackCard(id, version) {
  try {
    await h.api(`/api/memory/cards/${encodeURIComponent(id)}/rollback`, { method: 'POST', body: { version } });
    h.toast?.(`已回滚至 v${version}`);
    await loadMemory({ silent: true });
  } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
}

async function resolveConflict(id, mode) {
  try {
    await h.api(`/api/memory/conflicts/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { mode } });
    h.toast?.('冲突已合并解决');
    await loadMemory({ silent: true });
  } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
}

function buildCardEditor(card) {
  const form = el('form', 'mem-editor');
  form.append(el('h4', 'mem-editor-h', card ? `编辑记忆卡：${card.id}` : '新建共享记忆卡'));

  const row1 = el('div', 'mem-form-grid');
  const titleIn = el('input');
  titleIn.placeholder = '标题（例如：个人开发规范与审美偏好）';
  titleIn.value = card?.title || '';
  titleIn.required = true;

  const idIn = el('input');
  idIn.placeholder = '英文 slug（可选，如 owner-profile）';
  idIn.value = card?.id || '';
  if (card) idIn.disabled = true;
  row1.append(titleIn, idIn);

  const row2 = el('div', 'mem-form-grid three');
  const kindSel = el('select');
  for (const [k, v] of Object.entries(KIND_META)) {
    const o = el('option', '', v.label);
    o.value = k;
    if ((card?.kind || 'shared') === k) o.selected = true;
    kindSel.append(o);
  }
  const scopeSel = el('select');
  for (const [v, t] of [['shared', '跨端/跨模型共享'], ['private', '仅本机私有（不对外同步）']]) {
    const o = el('option', '', t);
    o.value = v;
    if ((card?.scope || 'shared') === v) o.selected = true;
    scopeSel.append(o);
  }
  const tagsIn = el('input');
  tagsIn.placeholder = '标签（逗号分隔）';
  tagsIn.value = (card?.tags || []).join(', ');
  row2.append(kindSel, scopeSel, tagsIn);

  const bodyIn = el('textarea');
  bodyIn.rows = 6;
  bodyIn.placeholder = '支持 Markdown；写清楚稳定事实、决策或避坑经验，切勿写入密码或私钥。';
  bodyIn.value = card?.body || '';
  bodyIn.required = true;

  const pinLbl = el('label', 'mem-check');
  const pinChk = el('input');
  pinChk.type = 'checkbox';
  pinChk.checked = Boolean(card?.pinned);
  pinLbl.append(pinChk, el('span', '', '置顶到核心记忆（每次新对话自动精炼注入 Claude / Codex / Antigravity）'));

  const foot = el('div', 'mem-editor-acts');
  const saveBtn = el('button', 'btn btn-primary btn-sm', card ? '保存更新' : '创建记忆卡');
  saveBtn.type = 'submit';
  const cancelBtn = el('button', 'btn btn-ghost btn-sm', '取消');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', () => { editingCard = null; render(); });
  foot.append(saveBtn, cancelBtn);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      ...(idIn.value.trim() ? { id: idIn.value.trim() } : {}),
      title: titleIn.value.trim(),
      kind: kindSel.value,
      scope: scopeSel.value,
      pinned: pinChk.checked,
      tags: tagsIn.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      body: bodyIn.value.trim(),
      ...(card?.rev ? { baseRev: card.rev } : {}),
    };
    saveBtn.disabled = true;
    try {
      await h.api('/api/memory/cards', { method: 'POST', body: payload });
      editingCard = null;
      h.toast?.(card ? '记忆卡已更新并同步' : '已创建共享记忆卡');
      await loadMemory({ silent: true });
      h.refreshCenter?.();
    } catch (err) {
      saveBtn.disabled = false;
      if (err.status !== 401) h.toast?.(err.message);
    }
  });

  form.append(row1, row2, bodyIn, pinLbl, foot);
  return form;
}

async function patchCard(id, patch, msg) {
  try {
    await h.api(`/api/memory/cards/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
    h.toast?.(msg);
    await loadMemory({ silent: true });
    h.refreshCenter?.();
  } catch (err) {
    if (err.status !== 401) h.toast?.(err.message);
  }
}

async function archiveCard(c) {
  const ok = await h.confirm?.('归档这张记忆卡？', `「${c.title}」将从活跃共享记忆中移出（内容仍保留在历史记录中）。`, '归档', false);
  if (!ok) return;
  try {
    await h.api(`/api/memory/cards/${encodeURIComponent(c.id)}`, { method: 'DELETE' });
    h.toast?.('已归档记忆卡');
    await loadMemory({ silent: true });
    h.refreshCenter?.();
  } catch (err) {
    if (err.status !== 401) h.toast?.(err.message);
  }
}

/* ---------------- Tab 2: Periodic Distillation ---------------- */

function renderDistillTab(body) {
  const mem = getUiConfig().memory || {};
  const st = data?.distill || {};
  const box = el('div', 'mem-panel');
  box.append(
    el('h4', 'mem-sec-h', '对话与用户问题定时蒸馏'),
    el('p', 'sheet-muted', '自动扫描近 14 天对话，提取你反复关注的问题、明确表达过的偏好和跨模型工作脉络（自动脱敏密钥，不修改原始对话、不消耗额外交费），写入共享记忆卡。'),
  );

  const ctrl = el('div', 'mem-cadence');
  ctrl.append(
    el('span', 'ui-field-label', '自动蒸馏周期'),
    segControl(DISTILL_CADENCE, String(mem.distillDays ?? 3), '对话自动蒸馏周期', async (v) => {
      const days = Number(v);
      await saveUiPatch({ memory: { distillDays: days, autoDistill: days > 0 } }, { silent: true });
      h.toast?.(days > 0 ? `已设为每 ${days} 天自动蒸馏` : '已改为仅手动蒸馏');
      await loadMemory({ silent: true });
    }),
  );
  box.append(ctrl);

  const meta = el('div', 'mem-stats-box');
  const ls = st.lastStats;
  meta.append(
    el('div', '', `上次蒸馏：${fmtTime(st.lastRunIso)}（累计 ${st.totalRuns || 0} 次）`),
    el('div', 'sheet-muted', ls
      ? `最近一次扫描 ${ls.conversationsScanned} 个对话 / ${ls.totalUserTurns} 条提问，提取 ${ls.questionsExtracted} 条关注点与 ${ls.preferencesExtracted} 条偏好信号。`
      : '尚未执行过蒸馏，点下方按钮即可立刻提炼你的近期对话。'),
  );
  box.append(meta);

  const acts = el('div', 'mem-act-row');
  const runBtn = el('button', 'btn btn-primary btn-sm');
  runBtn.type = 'button';
  runBtn.disabled = busyAction;
  runBtn.append(icon('refresh', 14), el('span', '', busyAction ? '蒸馏中…' : '立即蒸馏近期对话'));
  runBtn.addEventListener('click', async () => {
    busyAction = true; render();
    try {
      const res = await h.api('/api/memory/distill', { method: 'POST', body: { force: true } });
      h.toast?.(`蒸馏完成：扫描 ${res.digest?.conversationsScanned ?? 0} 个对话，更新 ${(res.written || []).length} 张卡片`);
      await loadMemory({ silent: true });
      h.refreshCenter?.();
    } catch (err) {
      if (err.status !== 401) h.toast?.(err.message);
    } finally { busyAction = false; render(); }
  });

  const aiBtn = el('button', 'btn btn-ghost btn-sm');
  aiBtn.type = 'button';
  aiBtn.append(icon('sparkles', 14), el('span', '', '让 AI 深度语义蒸馏'));
  aiBtn.addEventListener('click', () => {
    $('memory-dialog')?.close();
    h.askAi?.('请调用 memory_distill_status 和 memory_read("distilled-user-questions") 查看近期蒸馏摘要，再结合 memory_list 现有记忆，帮我把值得长期保留的偏好、项目决策或经验教训精炼成结构化记忆卡（去重、合并冲突），等我确认或直接用 memory_upsert 更新。');
  });

  const impBtn = el('button', 'link-btn', '导入本机 ai-memory-hub 卡片');
  impBtn.type = 'button';
  impBtn.addEventListener('click', async () => {
    try {
      const res = await h.api('/api/memory/import-local', { method: 'POST', body: {} });
      h.toast?.(res.imported?.length ? `已导入 ${res.imported.length} 张本机记忆卡` : '未发现可导入的 ~/.ai-memory-client/web/*.md 文件');
      await loadMemory({ silent: true });
      h.refreshCenter?.();
    } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
  });
  acts.append(runBtn, aiBtn, impBtn);
  box.append(acts);
  body.append(box);
}

/* ---------------- Tab 3: Cross-Device / Cross-CLI Plug-and-Play ---------------- */

function renderConnectTab(body) {
  const ep = data?.endpoints || { mcp: `${location.origin}/api/memory/mcp`, sync: `${location.origin}/api/memory/sync`, bridge: `${location.origin}/api/memory/bridge.mjs` };
  const sampleTok = mintedToken?.token || '<你的接入令牌>';

  const intro = el('div', 'mem-panel');
  intro.append(
    el('h4', 'mem-sec-h', `跨电脑 / 跨 CLI 去中心化快速插拔（节点 ${data?.stats?.nodeId || 'local'}）`),
    el('p', 'sheet-muted', '为每台电脑或 CLI（Claude Code、Codex、Antigravity、Cursor 等）签发独立可吊销令牌：支持标准 HTTP MCP 实时读写，也支持去中心化拉取/推送并自动防并发覆盖。仅同步“跨端共享”卡片，私有卡片绝不外泄。'),
  );

  // Mint token form
  const form = el('form', 'mem-token-form');
  const nameIn = el('input');
  nameIn.placeholder = '设备/CLI 名称（如 ThinkPad-Codex、Mac-Claude）';
  nameIn.required = true;
  const vendorSel = el('select');
  for (const [v, t] of [['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['gemini', 'Antigravity / Gemini'], ['cursor', 'Cursor / IDE'], ['peer', '去中心化节点']]) {
    const o = el('option', '', t); o.value = v; vendorSel.append(o);
  }
  const rwSel = el('select');
  for (const [v, t] of [['rw', '可读写'], ['ro', '仅只读']]) {
    const o = el('option', '', t); o.value = v; rwSel.append(o);
  }
  const addBtn = el('button', 'btn btn-primary btn-sm', '生成接入令牌');
  addBtn.type = 'submit';
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    addBtn.disabled = true;
    try {
      const res = await h.api('/api/memory/tokens', {
        method: 'POST',
        body: { name: nameIn.value.trim(), device: nameIn.value.trim(), vendor: vendorSel.value, write: rwSel.value === 'rw' },
      });
      mintedToken = { token: res.token, record: res.record };
      nameIn.value = '';
      h.toast?.('已生成接入令牌（仅显示这一次，请及时复制）');
      await loadMemory({ silent: true });
    } catch (err) {
      addBtn.disabled = false;
      if (err.status !== 401) h.toast?.(err.message);
    }
  });
  form.append(nameIn, vendorSel, rwSel, addBtn);
  intro.append(form);

  if (mintedToken) {
    const banner = el('div', 'mem-token-once');
    banner.append(
      el('strong', '', `新令牌（${mintedToken.record.name}）— 仅展示一次，下方命令已自动填入：`),
      el('code', '', mintedToken.token),
    );
    const cp = el('button', 'btn btn-ghost btn-sm', '复制令牌');
    cp.type = 'button';
    cp.addEventListener('click', () => copyText(mintedToken.token, '令牌已复制'));
    banner.append(cp);
    intro.append(banner);
  }

  // Active tokens list
  const toks = data?.tokens || [];
  if (toks.length) {
    const ul = el('div', 'mem-tok-list');
    for (const t of toks) {
      const row = el('div', 'mem-tok-row');
      const info = el('div', 'mem-tok-info');
      info.append(
        el('strong', '', `${t.name}（${t.vendor} · ${t.scopes.includes('write') ? '读写' : '只读'}）`),
        el('span', 'sheet-muted', `${t.prefix}… · 创建于 ${fmtTime(t.createdAt)} · 最近接入 ${fmtTime(t.lastUsedAt)}`),
      );
      const rev = el('button', 'link-btn danger', '吊销');
      rev.type = 'button';
      rev.addEventListener('click', async () => {
        if (!(await h.confirm?.('吊销接入令牌？', `「${t.name}」将立即失去共享记忆访问权限。`, '吊销', true))) return;
        await h.api(`/api/memory/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
        if (mintedToken?.record?.id === t.id) mintedToken = null;
        h.toast?.('已吊销令牌');
        await loadMemory({ silent: true });
      });
      row.append(info, rev);
      ul.append(row);
    }
    intro.append(ul);
  }
  body.append(intro);

  // Plug-and-play snippets for every major CLI & decentralized node
  const snippets = [
    ['Claude Code CLI（一行 HTTP MCP 接入）', `claude mcp add --transport http mambabot-memory "${ep.mcp}" --header "Authorization: Bearer ${sampleTok}"`],
    ['Codex CLI（~/.codex/config.toml）', `[mcp_servers.mambabot-memory]\nurl = "${ep.mcp}"\nbearer_token_env_var = "MAMBAMEM_TOKEN"\n# export MAMBAMEM_TOKEN="${sampleTok}"`],
    ['Antigravity / Cursor / 通用 MCP JSON', JSON.stringify({ mcpServers: { 'mambabot-memory': { type: 'http', url: ep.mcp, headers: { Authorization: `Bearer ${sampleTok}` } } } }, null, 2)],
    ['任意电脑去中心化文件同步（自动写入 CLAUDE.md / AGENTS.md / GEMINI.md 托管块）', `curl -fsSL -H "Authorization: Bearer ${sampleTok}" "${ep.bridge}" -o memory-bridge.mjs && MAMBAMEM_TOKEN="${sampleTok}" node memory-bridge.mjs apply-cli`],
  ];
  const snWrap = el('div', 'mem-panel');
  snWrap.append(el('h4', 'mem-sec-h', '一键快速插拔配置'));
  for (const [label, code] of snippets) {
    const blk = el('div', 'mem-snip');
    const sh = el('div', 'mem-snip-head');
    sh.append(el('span', '', label));
    const cp = el('button', 'link-btn', '复制');
    cp.type = 'button';
    cp.addEventListener('click', () => copyText(code));
    sh.append(cp);
    const pre = el('pre', 'mem-code');
    pre.textContent = code;
    blk.append(sh, pre);
    snWrap.append(blk);
  }
  body.append(snWrap);
}
