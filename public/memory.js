// Collaborative Memory Hub & Periodic Conversation Distillation UI sheet (#memory-dialog).
// Uses L2 scannable drillRows + L3 Card Detail / Editor / Rollback stack (via drilldown.js).
import { icon } from './icons.js';
import { el } from './dom.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';
import { getUiConfig, saveUiPatch } from './ui-prefs.js';
import { KIND_META, buildCardDetail, buildCardEditor, buildCliConnectBox, fmtMemTime } from './memory-detail.js';

const $ = (id) => document.getElementById(id);
const KIND_KEYS = ['all', 'profile', 'project', 'lesson', 'distilled', 'shared', 'archived'];
const DISTILL_CADENCE = [['1', '每天'], ['3', '每 3 天'], ['7', '每周'], ['0', '仅手动']];
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();

let h = {};
let stack = null;
let data = null;
let loading = false;
let error = '';
let activeTab = 'cards';
let filterKind = 'all';
let searchText = '';
let mintedToken = null;
let busyAction = false;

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
  stack = createDrillStack({
    host: $('memory-body'),
    titleEl: $('memory-title'),
    backBtn: $('memory-back'),
    dialog: dlg,
  });
  dlg.querySelector('[data-close]')?.addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => stack?.reset(null));
}

export async function openMemory(tab = null) {
  const dlg = $('memory-dialog');
  if (!dlg) return;
  if (tab) activeTab = tab;
  if (!dlg.open) dlg.showModal();
  stack?.reset(rootFrame());
  await loadMemory();
}

export function refreshMemoryIfOpen() {
  if ($('memory-dialog')?.open) loadMemory({ silent: true });
}

async function loadMemory({ silent = false } = {}) {
  if (!silent) { loading = true; error = ''; stack?.rerender(); }
  try {
    const qs = filterKind === 'archived' ? '?archived=1' : '';
    const [m, inj] = await Promise.all([h.api(`/api/memory${qs}`), h.api('/api/memory/injection-preview').catch(() => null)]);
    data = { ...m, injection: inj?.injection || null };
    error = '';
  } catch (err) {
    if (err.status !== 401) error = err.message;
  } finally {
    loading = false;
    stack?.rerender();
  }
}

function rootFrame() {
  return {
    id: 'mem-root',
    title: '共享协作记忆中心',
    render: () => renderRoot(),
  };
}

function openCardDetail(cardId) {
  stack?.push({
    id: `mem-card:${cardId}`,
    title: '记忆卡详情',
    backLabel: '共享记忆',
    render: () => {
      const c = (data?.cards || []).find((x) => x.id === cardId);
      if (!c) return el('p', 'sheet-muted', '该记忆卡已不存在或已移动。');
      return buildCardDetail(c, {
        patchCard: async (id, patch, msg) => {
          try {
            await h.api(`/api/memory/cards/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch });
            h.toast?.(msg);
            await loadMemory({ silent: true });
            h.refreshCenter?.();
          } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        },
        archiveCard: async (card) => {
          if (!(await h.confirm?.('归档这张记忆卡？', `「${card.title}」将从活跃共享记忆移出（内容仍保留在归档）。`, '归档', false))) return;
          try {
            await h.api(`/api/memory/cards/${encodeURIComponent(card.id)}`, { method: 'DELETE' });
            h.toast?.('已归档记忆卡');
            stack?.pop();
            await loadMemory({ silent: true });
            h.refreshCenter?.();
          } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        },
        hardDelete: async (card) => {
          if (!(await h.confirm?.('彻底删除记忆卡？', `将永久删除“${card.title}”及其文件，不可恢复。`, '删除', true))) return;
          try {
            await h.api(`/api/memory/cards/${encodeURIComponent(card.id)}?hard=1`, { method: 'DELETE' });
            h.toast?.('已彻底删除');
            stack?.pop();
            await loadMemory({ silent: true });
            h.refreshCenter?.();
          } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        },
        rollbackCard: async (id, version) => {
          try {
            await h.api(`/api/memory/cards/${encodeURIComponent(id)}/rollback`, { method: 'POST', body: { version } });
            h.toast?.(`已回滚至 v${version}`);
            await loadMemory({ silent: true });
          } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        },
        resolveConflict: async (id, mode) => {
          try {
            await h.api(`/api/memory/conflicts/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { mode } });
            h.toast?.('冲突已合并解决');
            stack?.pop();
            await loadMemory({ silent: true });
          } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
        },
        editCard: (card) => openCardEditor(card),
      });
    },
  });
}

function openCardEditor(card = null) {
  stack?.push({
    id: card ? `mem-edit:${card.id}` : 'mem-new',
    title: card ? '编辑记忆卡' : '新建记忆卡',
    backLabel: card ? '记忆卡详情' : '共享记忆',
    render: () => buildCardEditor(card, {
      onCancel: () => stack?.pop(),
      onSave: async (payload, isEdit) => {
        try {
          await h.api('/api/memory/cards', { method: 'POST', body: payload });
          h.toast?.(isEdit ? '记忆卡已更新并同步' : '已创建共享记忆卡');
          stack?.pop();
          await loadMemory({ silent: true });
          h.refreshCenter?.();
          return true;
        } catch (err) {
          if (err.status !== 401) h.toast?.(err.message);
          return false;
        }
      },
    }),
  });
}

/* ---------------- L2 Root View ---------------- */

function renderRoot() {
  const wrap = el('div', 'dd-view');
  const memCfg = getUiConfig().memory || {};
  const enabled = memCfg.enabled !== false;

  const top = el('div', 'mem-top');
  const tabs = el('div', 'seg mem-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [id, label] of [['cards', '记忆卡片'], ['distill', '定时蒸馏'], ['connect', '跨端接入']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(activeTab === id));
    b.addEventListener('click', () => { activeTab = id; stack?.rerender(); });
    tabs.append(b);
  }
  const statusPill = el('span', `mem-pill ${enabled ? 'on' : 'off'}`, enabled ? `${data?.stats?.active ?? 0} 张活跃` : '已暂停');
  top.append(tabs, statusPill);
  wrap.append(top);

  if (error) wrap.append(el('p', 'sheet-error', `读取失败：${error}`));
  if (loading && !data) {
    wrap.append(el('p', 'sheet-muted', '正在读取共享记忆中心…'));
    return wrap;
  }
  if (activeTab === 'cards') renderCardsTab(wrap);
  else if (activeTab === 'distill') renderDistillTab(wrap);
  else renderConnectTab(wrap);
  return wrap;
}

function renderCardsTab(body) {
  const bar = el('div', 'mem-bar');
  const search = el('input', 'mem-search');
  search.type = 'search';
  search.placeholder = '搜索标题、标签或正文…';
  search.value = searchText;
  const listHost = el('div', 'mem-list');
  search.addEventListener('input', () => { searchText = search.value; fillCardRows(listHost); });

  const newBtn = el('button', 'btn btn-primary btn-sm');
  newBtn.type = 'button';
  newBtn.append(icon('plus', 15), el('span', '', '新建'));
  newBtn.addEventListener('click', () => openCardEditor(null));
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
      else stack?.rerender();
    });
    chips.append(b);
  }
  body.append(chips);

  if (data?.injection) {
    const inj = data.injection;
    const warn = (inj.omittedPinned?.length || inj.truncatedCards?.length) ? ' · 有超限项' : '';
    const barBox = el('div', 'mem-budget-bar');
    barBox.append(el('span', '', `新对话注入：${inj.injectedCards.length} 张 · ${inj.charCount}/${inj.maxChars} 字（约 ${inj.estTokens} tok）${warn}`));
    body.append(barBox);
  }

  fillCardRows(listHost);
  body.append(listHost);
}

function fillCardRows(host) {
  host.replaceChildren();
  const q = searchText.trim().toLowerCase();
  const cards = (data?.cards || []).filter((c) => {
    if (filterKind === 'archived') { if (c.status !== 'archived') return false; }
    else { if (c.status === 'archived') return false; if (filterKind !== 'all' && c.kind !== filterKind) return false; }
    if (!q) return true;
    return `${c.id} ${c.title} ${(c.tags || []).join(' ')} ${c.body}`.toLowerCase().includes(q);
  });
  if (!cards.length) {
    const empty = el('div', 'mem-empty');
    empty.append(el('p', '', '没有符合条件的记忆卡片'), el('p', 'sheet-muted', '点击右上角「新建」或切到「定时蒸馏」从对话自动提炼。'));
    host.append(empty);
    return;
  }
  host.append(drillGroup('', cards.map((c) => {
    const isConflict = c.status === 'candidate' && (c.tags || []).includes('conflict');
    const badge = isConflict ? '冲突' : c.status === 'candidate' ? '待确认' : (KIND_META[c.kind]?.label || c.kind);
    const badgeTone = isConflict ? 'danger' : c.status === 'candidate' ? 'warn' : (c.pinned ? 'accent' : '');
    return drillRow({
      iconName: c.pinned ? 'pin' : 'layers',
      title: c.title,
      subtitle: oneLine(c.body),
      badge,
      badgeTone,
      onClick: () => openCardDetail(c.id),
    });
  })));
}

function renderDistillTab(body) {
  const mem = getUiConfig().memory || {};
  const st = data?.distill || {};
  const box = el('div', 'mem-panel');
  box.append(
    el('h4', 'mem-sec-h', '对话与用户问题定时蒸馏'),
    el('p', 'sheet-muted', '扫描近 14 天对话提炼高频偏好与工作脉络（自动脱敏，不改原对话）。'),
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

  const ls = st.lastStats;
  const meta = el('div', 'mem-stats-box');
  meta.append(
    el('div', '', `上次蒸馏：${fmtMemTime(st.lastRunIso)}（累计 ${st.totalRuns || 0} 次）`),
    el('div', 'sheet-muted', ls ? `扫描 ${ls.conversationsScanned} 对话 / ${ls.totalUserTurns} 条提问` : '尚未执行过蒸馏'),
  );
  box.append(meta);

  const acts = el('div', 'mem-act-row');
  const runBtn = el('button', 'btn btn-primary btn-sm');
  runBtn.type = 'button';
  runBtn.disabled = busyAction;
  runBtn.append(icon('refresh', 14), el('span', '', busyAction ? '蒸馏中…' : '立即蒸馏'));
  runBtn.addEventListener('click', async () => {
    busyAction = true; stack?.rerender();
    try {
      const res = await h.api('/api/memory/distill', { method: 'POST', body: { force: true } });
      h.toast?.(`蒸馏完成：更新 ${(res.written || []).length} 张卡片`);
      await loadMemory({ silent: true });
      h.refreshCenter?.();
    } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
    finally { busyAction = false; stack?.rerender(); }
  });
  const aiBtn = el('button', 'btn btn-ghost btn-sm');
  aiBtn.type = 'button';
  aiBtn.append(icon('sparkles', 14), el('span', '', 'AI 深度蒸馏'));
  aiBtn.addEventListener('click', () => {
    $('memory-dialog')?.close();
    h.askAi?.('请调用 memory_distill_status 和 memory_read("distilled-user-questions") 查看近期蒸馏摘要，结合现有记忆帮我精炼长期记忆卡。');
  });
  const impBtn = el('button', 'link-btn', '导入本机卡片');
  impBtn.type = 'button';
  impBtn.addEventListener('click', async () => {
    try {
      const res = await h.api('/api/memory/import-local', { method: 'POST', body: {} });
      h.toast?.(res.imported?.length ? `已导入 ${res.imported.length} 张` : '未发现可导入的本机记忆卡');
      await loadMemory({ silent: true });
    } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
  });
  acts.append(runBtn, aiBtn, impBtn);
  box.append(acts);
  body.append(box);
}

function renderConnectTab(body) {
  const ep = data?.endpoints || { mcp: `${location.origin}/api/memory/mcp`, sync: `${location.origin}/api/memory/sync`, bridge: `${location.origin}/api/memory/bridge.mjs` };
  const sampleTok = mintedToken?.token || '<你的接入令牌>';

  const intro = el('div', 'mem-panel');
  intro.append(
    el('h4', 'mem-sec-h', `跨端令牌（节点 ${data?.stats?.nodeId || 'local'}）`),
    el('p', 'sheet-muted', '为外部电脑或 CLI 签发可吊销令牌，仅同步“跨端共享”卡片。'),
  );

  const form = el('form', 'mem-token-form');
  const nameIn = el('input');
  nameIn.placeholder = '设备或 CLI 名称';
  nameIn.required = true;
  const vendorSel = el('select');
  for (const [v, t] of [['claude', 'Claude Code'], ['codex', 'Codex CLI'], ['gemini', 'Antigravity'], ['cursor', 'Cursor / IDE'], ['peer', '节点同步']]) {
    const o = el('option', '', t); o.value = v; vendorSel.append(o);
  }
  const rwSel = el('select');
  for (const [v, t] of [['rw', '可读写'], ['ro', '只读']]) {
    const o = el('option', '', t); o.value = v; rwSel.append(o);
  }
  const addBtn = el('button', 'btn btn-primary btn-sm', '生成令牌');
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
      h.toast?.('已生成令牌（仅显示这一次，请及时复制）');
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
    banner.append(el('strong', '', `新令牌（${mintedToken.record.name}）— 仅展示一次：`), el('code', '', mintedToken.token));
    const cp = el('button', 'btn btn-ghost btn-sm', '复制令牌');
    cp.type = 'button';
    cp.addEventListener('click', () => copyText(mintedToken.token, '令牌已复制'));
    banner.append(cp);
    intro.append(banner);
  }

  const toks = data?.tokens || [];
  if (toks.length) {
    const ul = el('div', 'mem-tok-list');
    for (const t of toks) {
      const row = el('div', 'mem-tok-row');
      const info = el('div', 'mem-tok-info');
      info.append(el('strong', '', `${t.name}（${t.vendor}）`), el('span', 'sheet-muted', `${t.prefix}… · 最近 ${fmtMemTime(t.lastUsedAt)}`));
      const rev = el('button', 'link-btn danger', '吊销');
      rev.type = 'button';
      rev.addEventListener('click', async () => {
        if (!(await h.confirm?.('吊销接入令牌？', `「${t.name}」将立即失去访问权限。`, '吊销', true))) return;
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
  body.append(intro, buildCliConnectBox(ep, sampleTok, copyText));
}
