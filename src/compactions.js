// Old forks re-keyed every message without marking the copied prefix.
export function automatic(conv, message) {
  if (message.role !== 'assistant' || message.inherited || (conv.forkedFrom && message.createdAt < conv.createdAt)) return [];
  return (message.parts || []).filter((p) => p?.type === 'compact' && p.state === 'done' && p.trigger === 'auto');
}

export function compactionHistory(conv) {
  let count = 0, peak = 0, last = null;
  const seen = new Set();
  for (const m of conv.messages) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const parts = automatic(conv, m);
    if (!parts.length) continue;
    count += parts.length;
    peak = Math.max(peak, parts.length);
    last = { id: m.id, count: parts.length, preTokens: parts.at(-1).preTokens, requested: m.requested };
  }
  return { count, peak, last, dismissed: Boolean(conv.compactHintClosed) };
}

export function compactionBreakdown(runs, titleOf) {
  const chats = new Map(), models = new Map(), seen = new Set();
  let count = 0;
  const add = (map, id, label, n) => {
    if (!map.has(id)) map.set(id, { id, label, count: 0 });
    map.get(id).count += n;
  };
  for (const r of runs) {
    if (!r.autoCompactions || seen.has(r.msgId)) continue;
    seen.add(r.msgId);
    count += r.autoCompactions;
    add(chats, r.convId, titleOf(r.convId) || '新对话', r.autoCompactions);
    add(models, r.provider + ':' + r.model, r.provider + ' · ' + r.model, r.autoCompactions);
  }
  const sorted = (rows) => [...rows.values()].sort((a, b) => b.count - a.count);
  return { count, chats: sorted(chats), models: sorted(models) };
}
