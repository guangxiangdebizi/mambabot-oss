// Collaborative Wiki Memory Hub, L0 System Kernel & Periodic Distillation UI sheet (#memory-dialog).
// Uses L2 scannable drillRows + L3 Card Detail / Kernel Editor / Wiki Lint stack (via drilldown.js).
import { icon } from './icons.js';
import { el } from './dom.js';
import { closeDialogStack } from './dialog-nav.js';
import { createDrillStack, drillGroup, drillRow } from './drilldown.js';
import { getUiConfig, onUiConfigChange, saveUiPatch } from './ui-prefs.js';
import {
  KIND_META, buildCardDetail, buildCardEditor, buildConnectTab, buildDistillTab,
} from './memory-detail.js';
import { buildKernelEditor, buildKernelTab } from './memory-kernel.js';
import { buildWikiLinksSection, buildWikiLintView } from './memory-wiki.js';
import { buildAutomation } from './memory-automation.js';

const $ = (id) => document.getElementById(id);
const KIND_KEYS = ['all', 'profile', 'project', 'lesson', 'distilled', 'shared', 'archived'];
const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const isEditFrame = (id) => Boolean(id && (id.startsWith('mem-edit:') || id === 'mem-new' || id.startsWith('kernel-edit:') || id === 'kernel-new'));

let h = {};
let stack = null;
let data = null;
let lintReport = null;
let remoteSearchHits = null;
let loading = false;
let error = '';
let activeTab = 'cards';
let filterKind = 'all';
let searchText = '';
let searchTimer = null;
let mintedToken = null;
let busyAction = false;
let uiUnsub = null;
let lastMemCfgJson = '';

function copyText(text, okMsg = '已复制到剪贴板') {
  if (!navigator.clipboard?.writeText) { h.toast?.('当前浏览器不支持自动复制，请手动选择复制'); return; }
  navigator.clipboard.writeText(text).then(() => h.toast?.(okMsg)).catch(() => h.toast?.('复制失败，请手动选择'));
}

function safeRerender() {
  const topId = stack?.top()?.id;
  if (isEditFrame(topId)) return;
  const active = document.activeElement;
  if (topId === 'mem-root' && active?.classList?.contains('mem-search')) return;
  if (topId === 'mem-root' && active?.closest?.('.mem-automation[data-dirty]')) return;
  stack?.rerender();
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
  dlg.addEventListener('close', () => {
    clearTimeout(searchTimer);
    stack?.reset(null);
  });
  uiUnsub?.();
  lastMemCfgJson = JSON.stringify(getUiConfig().memory || {});
  uiUnsub = onUiConfigChange((cfg) => {
    const nextJson = JSON.stringify(cfg?.memory || {});
    if (nextJson === lastMemCfgJson) return;
    lastMemCfgJson = nextJson;
    if ($('memory-dialog')?.open && !isEditFrame(stack?.top()?.id)) loadMemory({ silent: true });
  });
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
  if ($('memory-dialog')?.open && !isEditFrame(stack?.top()?.id)) loadMemory({ silent: true });
}

async function loadMemory({ silent = false } = {}) {
  if (!silent) { loading = true; error = ''; safeRerender(); }
  try {
    const qs = filterKind === 'archived' ? '?archived=1' : '';
    const [m, inj] = await Promise.all([h.api(`/api/memory${qs}`), h.api('/api/memory/injection-preview').catch(() => null)]);
    data = { ...m, injection: inj?.injection || null, kernelPreview: inj?.kernel || m.kernelPreview || null };
    error = '';
    if (searchText.trim()) runRemoteSearch(searchText.trim(), null);
  } catch (err) {
    if (err.status !== 401) error = err.message;
  } finally {
    loading = false;
    safeRerender();
  }
}

async function runRemoteSearch(query, listHost) {
  try {
    const res = await h.api(`/api/memory?q=${encodeURIComponent(query)}`);
    if (searchText.trim() !== query) return;
    remoteSearchHits = res.cards || [];
    if (listHost && listHost.isConnected) fillCardRows(listHost);
  } catch { /* fallback to instant client filter */ }
}

function rootFrame() {
  return {
    id: 'mem-root',
    title: '记忆与思维内核',
    render: () => renderRoot(),
  };
}

function openCardDetail(cardId) {
  const frameId = `mem-card:${cardId}`;
  // Prevent A -> B -> A cycles by popping back to existing frame if already on stack
  if (stack?.popTo?.(frameId)) return;
  const curTop = stack?.top();
  const prevTitle = curTop?.id?.startsWith('mem-card:') ? (curTop.shortTitle || '上一张') : 'Wiki';
  const cObj = (data?.cards || []).find((x) => x.id === cardId);
  const frame = {
    id: frameId,
    title: '记忆卡详情',
    shortTitle: (cObj?.title || cardId).slice(0, 8),
    backLabel: prevTitle,
    render: () => {
      const allCards = data?.cards || [];
      const c = allCards.find((x) => x.id === cardId);
      if (!c) return el('p', 'sheet-muted', '该记忆卡已不存在或已移动。');
      const byId = new Map(allCards.map((x) => [x.id, x]));
      const wikiLinksNode = buildWikiLinksSection(c, byId, {
        onOpenCard: (slug) => openCardDetail(slug),
        onCreateSlug: (slug) => openCardEditor(null, slug),
      });
      return buildCardDetail(c, {
        wikiLinksNode,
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
  };
  if ((stack?.depth() || 0) >= 4) stack?.replace?.(frame);
  else stack?.push(frame);
}

function openCardEditor(card = null, prefillSlug = '') {
  stack?.push({
    id: card ? `mem-edit:${card.id}` : 'mem-new',
    title: card ? '编辑记忆卡' : '新建记忆卡',
    backLabel: card ? '记忆卡详情' : 'Wiki 知识库',
    render: () => buildCardEditor(card, {
      prefillSlug,
      onCancel: () => stack?.pop(),
      onSave: async (payload, isEdit) => {
        try {
          await h.api('/api/memory/cards', { method: 'POST', body: payload });
          h.toast?.(isEdit ? '记忆卡已更新并同步' : '已创建 Wiki 记忆卡');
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

function openKernelEditor(block = null) {
  stack?.push({
    id: block ? `kernel-edit:${block.id}` : 'kernel-new',
    title: block ? '编辑思维模块' : '新增思维模块',
    backLabel: '思维内核',
    render: () => buildKernelEditor(block, data?.kernelMeta, {
      onCancel: () => stack?.pop(),
      onSave: async (payload, isEdit) => {
        try {
          const url = isEdit ? `/api/memory/kernel/blocks/${encodeURIComponent(block.id)}` : '/api/memory/kernel/blocks';
          await h.api(url, { method: isEdit ? 'PATCH' : 'POST', body: payload });
          h.toast?.(isEdit ? '思维模块已更新，下一轮对话生效' : '已新增常驻思维模块');
          stack?.pop();
          await loadMemory({ silent: true });
          h.refreshCenter?.();
          return true;
        } catch (err) {
          if (err.status !== 401) h.toast?.(err.message);
          return false;
        }
      },
      onDelete: async (b) => {
        if (!(await h.confirm?.('删除思维模块？', `将从常驻思维内核中移除「${b.title}」。`, '删除', true))) return;
        try {
          await h.api(`/api/memory/kernel/blocks/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
          h.toast?.('已删除思维模块');
          stack?.pop();
          await loadMemory({ silent: true });
          h.refreshCenter?.();
        } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      },
    }),
  });
}

async function openWikiLint() {
  let refreshing = false;
  const fetchLint = async () => {
    refreshing = true;
    safeRerender();
    try {
      const res = await h.api('/api/memory/lint');
      lintReport = res.lint || null;
    } catch (err) {
      if (err.status !== 401) h.toast?.(err.message);
    } finally {
      refreshing = false;
      safeRerender();
    }
  };
  stack?.push({
    id: 'mem-lint',
    title: 'Wiki 结构体检',
    backLabel: 'Wiki 知识库',
    render: () => buildWikiLintView(lintReport, {
      refreshing,
      onRefresh: () => fetchLint(),
      onOpenCard: (id) => openCardDetail(id),
      onAskAi: () => {
        closeDialogStack($('memory-dialog'));
        h.askAi?.('请调用 memory_lint 检查共享 Wiki 记忆库中的断链、重复、冲突与超长卡片，给出清理合并方案并在我确认后执行。');
      },
    }),
  });
  await fetchLint();
}

/* ---------------- L2 Root View ---------------- */

function renderRoot() {
  const wrap = el('div', 'dd-view');
  const top = el('div', 'mem-top');
  const tabs = el('div', 'mem-tabs');
  tabs.setAttribute('role', 'tablist');
  for (const [id, label] of [['cards', 'Wiki 知识库'], ['kernel', '思维内核'], ['distill', '蒸馏与编译'], ['connect', '跨端接入']]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'tab');
    b.setAttribute('aria-selected', String(activeTab === id));
    b.addEventListener('click', () => { activeTab = id; stack?.rerender(); });
    tabs.append(b);
  }
  top.append(tabs);
  wrap.append(top);

  if (error) wrap.append(el('p', 'sheet-error', `读取失败：${error}`));
  if (loading && !data) {
    wrap.append(el('p', 'sheet-muted', '正在读取记忆与思维内核…'));
    return wrap;
  }
  if (activeTab === 'cards') renderCardsTab(wrap);
  else if (activeTab === 'kernel') renderKernelTab(wrap);
  else if (activeTab === 'distill') renderDistillTab(wrap);
  else renderConnectTab(wrap);
  return wrap;
}

function renderKernelTab(body) {
  body.append(buildKernelTab(
    { kernel: data?.kernel, preview: data?.kernelPreview, meta: data?.kernelMeta },
    {
      rerender: () => stack?.rerender(),
      openEditor: (b) => openKernelEditor(b),
      toggleGlobal: async (enabled) => {
        try {
          const res = await h.api('/api/memory/kernel', { method: 'PUT', body: { enabled } });
          data = { ...data, kernel: res.kernel, kernelPreview: res.preview };
          h.toast?.(enabled ? '已开启常驻思维内核' : '已暂停常驻思维内核');
          h.refreshCenter?.();
          stack?.rerender();
          return true;
        } catch (err) { if (err.status !== 401) h.toast?.(err.message); return false; }
      },
      toggleBlock: async (id, enabled) => {
        try {
          const res = await h.api(`/api/memory/kernel/blocks/${encodeURIComponent(id)}`, { method: 'PATCH', body: { enabled } });
          data = { ...data, kernel: res.kernel, kernelPreview: res.preview };
          h.refreshCenter?.();
          stack?.rerender();
          return true;
        } catch (err) { if (err.status !== 401) h.toast?.(err.message); return false; }
      },
      applyTemplates: async () => {
        try {
          const res = await h.api('/api/memory/kernel/apply-templates', { method: 'POST', body: {} });
          data = { ...data, kernel: res.kernel, kernelPreview: res.preview };
          h.toast?.(res.added?.length ? `已载入 ${res.added.length} 个推荐思维模块` : '推荐模块均已存在');
          h.refreshCenter?.();
          stack?.rerender();
        } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      },
    },
  ));
}

function renderCardsTab(body) {
  const memCfg = getUiConfig().memory || {};
  const listHost = el('div', 'mem-list');

  const bar = el('div', 'mem-bar');
  const search = el('input', 'mem-search');
  search.type = 'search';
  search.placeholder = 'Wiki 混合检索：标题、标签、正文或双链…';
  search.value = searchText;
  search.addEventListener('input', () => {
    searchText = search.value;
    remoteSearchHits = null;
    clearTimeout(searchTimer);
    fillCardRows(listHost);
    const q = searchText.trim();
    if (q) searchTimer = setTimeout(() => runRemoteSearch(q, listHost), 160);
  });

  const newBtn = el('button', 'btn btn-primary btn-sm');
  newBtn.type = 'button';
  newBtn.append(icon('plus', 15), el('span', '', '新建'));
  newBtn.addEventListener('click', () => openCardEditor(null));
  bar.append(search, newBtn);
  body.append(bar);

  // Compact single-row dynamic feature pills + Wiki Lint + L0 Kernel quick jump
  const strip = el('div', 'mem-toggle-strip');
  const mkPill = (label, on, onClick) => {
    const b = el('button', `mem-pill-toggle${on ? ' on' : ''}`, label);
    b.type = 'button';
    b.setAttribute('aria-pressed', String(Boolean(on)));
    b.addEventListener('click', onClick);
    return b;
  };
  const autoInjOn = memCfg.enabled !== false && memCfg.autoInject !== false;
  const graphOn = memCfg.wikiGraph !== false;
  strip.append(
    mkPill(`自动注入 ${autoInjOn ? '开' : '关'}`, autoInjOn, async () => {
      await saveUiPatch({ memory: { autoInject: !autoInjOn, ...(autoInjOn ? {} : { enabled: true }) } }, { silent: true });
      h.toast?.(!autoInjOn ? '已开启对话自动注入记忆索引' : '已关闭记忆索引注入');
      h.refreshCenter?.();
      await loadMemory({ silent: true });
    }),
    mkPill(`双链 1-hop ${graphOn ? '开' : '关'}`, graphOn, async () => {
      await saveUiPatch({ memory: { wikiGraph: !graphOn } }, { silent: true });
      h.toast?.(!graphOn ? '已开启 [[wikilink]] 1-hop 图谱召回' : '已关闭双链图谱扩展');
      await loadMemory({ silent: true });
    }),
  );
  const lintWarn = (data?.lintSummary?.errors || 0) + (data?.lintSummary?.warnings || 0);
  const lintBtn = el('button', `mem-pill-toggle${lintWarn ? ' warn' : ''}`);
  lintBtn.type = 'button';
  lintBtn.append(icon('activity', 12), el('span', '', lintWarn ? `体检 ${lintWarn}` : '体检'));
  lintBtn.addEventListener('click', () => openWikiLint());
  strip.append(lintBtn);

  const kp = data?.kernelPreview;
  const kOn = data?.kernel?.enabled !== false && (kp?.activeCount || 0) > 0;
  const kJump = el('button', `mem-pill-toggle${kOn ? ' on' : ''}`);
  kJump.type = 'button';
  kJump.append(icon('sparkles', 12), el('span', '', kOn ? `内核 ${kp.activeCount} 块` : '配置内核'));
  kJump.addEventListener('click', () => { activeTab = 'kernel'; stack?.rerender(); });
  strip.append(kJump);
  body.append(strip);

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
    const txt = inj.text
      ? `记忆注入：${inj.injectedCards.length} 张 · ${inj.charCount}/${inj.maxChars} 字（约 ${inj.estTokens} tok）${warn}`
      : autoInjOn ? '自动注入已开，还没有可注入的记忆' : '记忆注入已关闭（仅按需检索）';
    barBox.append(el('span', '', txt));
    body.append(barBox);
  }

  fillCardRows(listHost);
  body.append(listHost);
}

function fillCardRows(host) {
  host.replaceChildren();
  const q = searchText.trim().toLowerCase();
  const source = (q && remoteSearchHits && filterKind !== 'archived') ? remoteSearchHits : (data?.cards || []);
  const cards = source.filter((c) => {
    if (filterKind === 'archived') { if (c.status !== 'archived') return false; }
    else { if (c.status === 'archived') return false; if (filterKind !== 'all' && c.kind !== filterKind) return false; }
    if (!q || (remoteSearchHits && filterKind !== 'archived')) return true;
    return `${c.id} ${c.title} ${(c.tags || []).join(' ')} ${c.body}`.toLowerCase().includes(q);
  });
  if (!cards.length) {
    const empty = el('div', 'mem-empty');
    empty.append(el('p', '', '没有符合条件的记忆卡片'), el('p', 'sheet-muted', '点击右上角「新建」或在正文中使用 [[slug]] 构建 Wiki 关联。'));
    host.append(empty);
    return;
  }
  host.append(drillGroup('', cards.map((c) => {
    const isConflict = c.status === 'candidate' && (c.tags || []).includes('conflict');
    const isHop = c.matchType === 'graph-1hop';
    const linkCount = (c.outlinks?.length || 0) + (c.backlinks?.length || 0);
    const hitType = { semantic: '语义', hybrid: '混合' }[c.matchType];
    const badge = hitType || (isConflict ? '冲突' : isHop ? '1-hop' : c.status === 'candidate' ? '待确认' : (KIND_META[c.kind]?.label || c.kind));
    const badgeTone = isConflict ? 'danger' : (isHop || c.pinned) ? 'accent' : c.status === 'candidate' ? 'warn' : '';
    const prefix = isHop && c.via?.length ? `经 [[${c.via[0]}]] 关联 · ` : linkCount ? `${linkCount} 条双链 · ` : '';
    return drillRow({
      iconName: c.pinned ? 'pin' : 'layers',
      title: c.title,
      subtitle: `${prefix}${oneLine(c.excerpt || c.body)}`,
      badge,
      badgeTone,
      onClick: () => openCardDetail(c.id),
    });
  })));
}

function renderDistillTab(body) {
  body.append(buildAutomation(h));
  body.append(buildDistillTab({ mem: getUiConfig().memory || {}, distill: data?.distill, busyAction }, {
    setCadence: async (days) => {
      await saveUiPatch({ memory: { distillDays: days, autoDistill: days > 0 } }, { silent: true });
      h.toast?.(days > 0 ? `已设为每 ${days} 天自动蒸馏` : '已改为仅手动蒸馏');
      h.refreshCenter?.();
      await loadMemory({ silent: true });
    },
    runDistill: async () => {
      busyAction = true; stack?.rerender();
      try {
        const res = await h.api('/api/memory/distill', { method: 'POST', body: { force: true } });
        h.toast?.(`蒸馏完成：更新 ${(res.written || []).length} 张卡片`);
        await loadMemory({ silent: true });
        h.refreshCenter?.();
      } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
      finally { busyAction = false; stack?.rerender(); }
    },
    askAiDistill: () => {
      closeDialogStack($('memory-dialog'));
      h.askAi?.('请调用 memory_distill_status 和 memory_read("distilled-user-questions") 查看近期蒸馏摘要，结合现有记忆帮我精炼长期记忆卡。');
    },
    importLocal: async () => {
      try {
        const res = await h.api('/api/memory/import-local', { method: 'POST', body: {} });
        h.toast?.(res.imported?.length ? `已导入 ${res.imported.length} 张` : '未发现可导入的本机记忆卡');
        await loadMemory({ silent: true });
      } catch (err) { if (err.status !== 401) h.toast?.(err.message); }
    },
  }));
}

function renderConnectTab(body) {
  body.append(buildConnectTab({ data, mintedToken, copyText }, {
    createToken: async ({ name, vendor, write }) => {
      try {
        const res = await h.api('/api/memory/tokens', { method: 'POST', body: { name, device: name, vendor, write } });
        mintedToken = { token: res.token, record: res.record };
        h.toast?.('已生成令牌（仅显示这一次，请及时复制）');
        await loadMemory({ silent: true });
        return true;
      } catch (err) { if (err.status !== 401) h.toast?.(err.message); return false; }
    },
    revokeToken: async (t) => {
      if (!(await h.confirm?.('吊销接入令牌？', `「${t.name}」将立即失去访问权限。`, '吊销', true))) return;
      await h.api(`/api/memory/tokens/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
      if (mintedToken?.record?.id === t.id) mintedToken = null;
      h.toast?.('已吊销令牌');
      await loadMemory({ silent: true });
    },
  }));
}
