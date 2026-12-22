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

const PINNED_SNIPPET = 160;

/** Whether a card states something an AI should follow: not a chat digest or an unresolved sync conflict. */
// Notes Claude Code wrote itself stay searchable, but are mostly project diaries: Claude lists them in
// its own MEMORY.md, and the preferences among them reach the others through live-rules.js.
export function isRuleCard(c, projectId = null) {
  if (c.provenance?.source === 'native') return false;
  return c.kind !== 'distilled' && !(c.tags || []).includes('conflict') && (!c.projectId || c.projectId === projectId);
}

/**
 * Builds the memory catalogue every Claude/Codex/Antigravity conversation starts with: each card by
 * title, pinned ones with their opening words. Titles rather than a few whole cards, because a rule
 * the AI does not know exists is one the owner has to repeat. Candidates count: corrections wait
 * there up to a week for the weekly merge. Returns the text and what did not fit.
 */
export function buildHandoffBriefWithMeta(cards, { maxChars = 9000, projectId = null } = {}) {
  const scoped = cards.filter((c) => isRuleCard(c, projectId));
  const meta = { text: '', injectedCards: [], omittedPinned: [], truncatedCards: [], omittedCount: 0, charCount: 0, maxChars, estTokens: 0 };
  if (!scoped.length) return meta;
  const lines = [
    '共享协作记忆中心（跨设备 / Claude · Codex · Antigravity 共享，由所有者在 MambaBot 平台管理）：',
    '- 用法：动手前先对照下面的目录，标题沾边的先 memory_read 读全文再做，不要等所有者提醒“看最新的规矩”。目录没有的用 memory_search。',
    '- 沉淀：所有者在任何对话里立规矩、改规矩或纠正你时（不必说“记住”），当轮就用 memory_upsert 写进对应卡片：先 memory_search，有就改原卡，没有才新建；回复里用一句话说明记了什么。一次性的要求不记。',
    '- 冲突时：所有者这次说的 > 更新时间晚的 > 早的。其他对话里的新改动会随下一条消息自动带到。',
  ];
  let budget = maxChars - lines.join('\n').length;
  const pinned = scoped.filter((c) => c.pinned)
    .sort((a, b) => Number(Boolean(b.projectId)) - Number(Boolean(a.projectId)));
  const rest = scoped.filter((c) => !c.pinned);
  const add = (c, mode, line) => {
    if (line.length + 1 > budget) return false;
    lines.push(line);
    budget -= line.length + 1;
    meta.injectedCards.push({ id: c.id, title: c.title, mode, projectId: c.projectId || null, chars: line.length });
    return true;
  };
  for (const c of pinned) {
    const flat = c.body.replace(/\s+/g, ' ').trim();
    const cut = flat.length > PINNED_SNIPPET;
    if (!add(c, 'pinned', `- [置顶:${c.id}] ${c.title}：${flat.slice(0, PINNED_SNIPPET)}${cut ? '…' : ''}`)) {
      meta.omittedPinned.push({ id: c.id, title: c.title, reason: '超出注入字符预算' });
    } else if (cut) meta.truncatedCards.push({ id: c.id, title: c.title, keptChars: PINNED_SNIPPET, totalChars: flat.length });
  }
  if (rest.length && budget > 120) {
    lines.push('其余规矩与经验（只列标题，新的在前）：');
    budget -= 20;
    for (const c of rest) if (!add(c, 'index', `- ${c.id}${c.scope === 'private' ? '（仅本机）' : ''}：${c.title}`)) meta.omittedCount += 1;
  }
  if (meta.omittedCount) lines.push(`（另有 ${meta.omittedCount} 张较早的卡没列出，用 memory_list 查看）`);
  meta.text = lines.join('\n');
  meta.charCount = meta.text.length;
  meta.estTokens = Math.ceil(meta.charCount / 2.6);
  return meta;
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
