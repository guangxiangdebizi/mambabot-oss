// Governance, CJK-hybrid retrieval, injection budget transparency, rollback & 3-way conflict
// resolution helpers for MemoryHub (extracted to keep memory-hub.js strictly <= 600 lines).

/** Generates whitespace tokens + 2-char CJK bigrams so Chinese queries match without segmentation deps. */
export function memoryTokens(raw) {
  const clean = String(raw || '').trim().toLowerCase();
  if (!clean) return [];
  const words = clean.split(/\s+/).filter(Boolean);
  const out = new Set(words);
  const cjkRuns = clean.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    for (let i = 0; i < run.length - 1; i += 1) out.add(run.slice(i, i + 2));
  }
  return [...out].slice(0, 32);
}

export function scoreMemoryCard(c, rawQuery) {
  const q = String(rawQuery || '').trim().toLowerCase();
  const terms = memoryTokens(q);
  if (!terms.length) return 1;
  const idLow = c.id.toLowerCase();
  const titleLow = c.title.toLowerCase();
  const tagsLow = (c.tags || []).map((t) => t.toLowerCase());
  const hay = `${idLow} ${titleLow} ${tagsLow.join(' ')} ${c.body.toLowerCase()}`;
  let score = 0;
  if (hay.includes(q)) score += 8;
  for (const t of terms) {
    if (idLow.includes(t)) score += 6;
    if (titleLow.includes(t)) score += 5;
    if (tagsLow.some((tg) => tg.includes(t))) score += 4;
    if (hay.includes(t)) score += 2;
  }
  if (score > 0 && c.pinned) score += 1;
  return score;
}

/**
 * Builds the bounded core memory brief injected into Claude/Codex/Antigravity runs,
 * returning BOTH the prompt text AND full budget/truncation transparency metadata.
 */
export function buildHandoffBriefWithMeta(activeCards, { maxChars = 1700, projectId = null } = {}) {
  const scoped = activeCards.filter((c) => !c.projectId || c.projectId === projectId);
  if (!scoped.length) {
    return {
      text: '', injectedCards: [], omittedPinned: [], truncatedCards: [],
      charCount: 0, maxChars, estTokens: 0,
    };
  }
  const lines = [
    '共享协作记忆中心（跨设备 / Claude · Codex · Antigravity 共享，由所有者在 MambaBot 平台管理）：',
    '需要细节时先调用 assistant-tasks 的 memory_read / memory_search；所有者要求跨设备长期记住偏好、项目决策或经验教训时调用 memory_upsert（写入会自动同步给其他终端和模型）。',
  ];
  let budget = maxChars - lines.join('\n').length;
  const injectedCards = [];
  const omittedPinned = [];
  const truncatedCards = [];

  // Prioritize project-scoped pinned cards first, then global pinned cards.
  const pinned = scoped
    .filter((c) => c.pinned)
    .sort((a, b) => Number(Boolean(b.projectId)) - Number(Boolean(a.projectId)));

  for (let i = 0; i < pinned.length; i += 1) {
    const c = pinned[i];
    if (i >= 4) {
      omittedPinned.push({ id: c.id, title: c.title, reason: '置顶超过 4 张上限' });
      continue;
    }
    const flat = c.body.replace(/\s+/g, ' ').trim();
    const snippet = flat.slice(0, 220);
    if (flat.length > 220) truncatedCards.push({ id: c.id, title: c.title, keptChars: 220, totalChars: flat.length });
    const line = `- [置顶:${c.id}] ${c.title}：${snippet}`;
    if (line.length + 2 > budget) {
      omittedPinned.push({ id: c.id, title: c.title, reason: '超出注入字符预算' });
      continue;
    }
    lines.push(line);
    budget -= line.length + 1;
    injectedCards.push({ id: c.id, title: c.title, mode: 'pinned', projectId: c.projectId || null, chars: line.length });
  }

  const rest = scoped.filter((c) => !c.pinned).slice(0, 12);
  if (rest.length && budget > 120) {
    lines.push('可用记忆索引（按需 memory_read）：');
    for (const c of rest) {
      const tagText = c.tags?.length ? ` #${c.tags.slice(0, 3).join(' #')}` : '';
      const line = `- ${c.id}（${c.kind}${c.scope === 'private' ? '·仅本机' : ''}）：${c.title}${tagText}`;
      if (line.length + 2 > budget) break;
      lines.push(line);
      budget -= line.length + 1;
      injectedCards.push({ id: c.id, title: c.title, mode: 'index', projectId: c.projectId || null, chars: line.length });
    }
  }

  const text = lines.join('\n');
  return {
    text,
    injectedCards,
    omittedPinned,
    truncatedCards,
    charCount: text.length,
    maxChars,
    estTokens: Math.ceil(text.length / 2.6),
  };
}

/** Resolves a sync conflict candidate card (`mode`: 'keep_local' | 'accept_conflict' | 'merged'). */
export async function resolveConflictOp(hub, conflictId, { mode = 'keep_local', mergedBody = null, ctx = {} } = {}) {
  const conflict = hub.get(conflictId);
  if (!conflict) throw Object.assign(new Error('冲突记忆卡不存在'), { status: 404 });
  const targetId = (conflict.links || [])[0] || conflict.id.replace(/-conflict-[a-f0-9]{8}$/, '');
  const local = hub.get(targetId);

  if (mode === 'keep_local') {
    await hub.archive(conflict.id, { ...ctx, actor: ctx.actor || 'owner' });
    return { mode, target: local, archivedConflictId: conflict.id };
  }
  if (!local) {
    // Target was deleted; promote conflict card itself to active.
    const next = await hub.upsert({
      id: conflict.id,
      status: 'active',
      tags: (conflict.tags || []).filter((t) => t !== 'conflict'),
      ...(mode === 'merged' && mergedBody ? { body: mergedBody } : {}),
    }, ctx);
    return { mode, target: next.card, archivedConflictId: null };
  }
  const finalBody = mode === 'merged' ? String(mergedBody || '').trim() : conflict.body;
  if (!finalBody) throw Object.assign(new Error('合并后的内容不能为空'), { status: 400 });
  const updated = await hub.upsert({
    id: local.id,
    title: local.title,
    kind: local.kind,
    scope: local.scope,
    status: 'active',
    pinned: local.pinned,
    tags: local.tags,
    links: local.links,
    projectId: local.projectId || null,
    body: finalBody,
  }, ctx);
  await hub.archive(conflict.id, { ...ctx, actor: ctx.actor || 'owner' });
  return { mode, target: updated.card, archivedConflictId: conflict.id };
}
