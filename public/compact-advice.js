import { el } from './dom.js';
import { getContextMeter, openContextPopover, setCompactionHistory } from './context-meter.js';
import { currentSel, runtimeIdOf } from './model-picker.js';
import { loadCompact } from './cli-settings.js';

// SSE can replay the same index, or fill in the token count after completion.
export function recordBoundary(conv, msg) {
  const parts = msg.parts.filter((p) => p?.type === 'compact' && p.state === 'done' && p.trigger === 'auto');
  if (!parts.length || msg.inherited) return;
  const stats = conv.autoCompactions ||= { count: 0, peak: 0 };
  const previous = stats.last?.id === msg.id ? stats.last.count : 0;
  stats.count += parts.length - previous;
  stats.peak = Math.max(stats.peak, parts.length);
  stats.last = { id: msg.id, count: parts.length, preTokens: parts.at(-1).preTokens, requested: msg.requested };
}

async function suggestion(sel, stats, meter, limits) {
  const asked = stats.last?.requested;
  if (!asked || !sel.rt || asked.machine || sel.rt.machine || runtimeIdOf(asked) !== sel.runtime || asked.model !== sel.model
    || (asked.contextLimit || null) !== (sel.contextLimit || null)) return null;
  if (await limits.larger(sel)) return '调大上下文额度';
  if (asked.provider !== 'claude' || !meter?.maxTokens) return null;
  const cfg = (await loadCompact()).claude;
  if (!cfg?.supported || cfg.off) return null;
  const max = meter.maxTokens;
  const canDelay = cfg.value ? cfg.value < 100 && max > 100000
    : max === 1000000 && stats.last.preTokens > 0 && stats.last.preTokens < max - (meter.autocompactBufferTokens || 33000);
  return canDelay ? '推迟自动压缩' : null;
}

export function compactAdvice(conv, h) {
  const node = document.getElementById('compact-advice');
  const stats = conv?.autoCompactions || { count: 0 };
  setCompactionHistory(stats);
  if (!stats.count || !conv?.id) {
    node.hidden = true;
    node.dataset.key = '';
    return;
  }
  const sel = currentSel();
  const meter = getContextMeter();
  const frequent = !conv.compactHintClosed && !stats.dismissed && (stats.peak >= 2 || stats.count >= 3);
  const key = [conv.id, stats.count, frequent, sel.runtime, sel.model, sel.contextLimit, meter?.maxTokens].join('|');
  if (node.dataset.key === key) return;
  node.dataset.key = key;
  node.hidden = false;
  const open = (anchor) => openContextPopover(anchor, {
    onCompact: () => h.sendCommand('/compact'), onOpenStatus: h.openStatus, isLive: h.isLive,
  });
  const count = el('button', 'link-btn', '自动压缩 ' + stats.count + ' 次');
  count.type = 'button';
  count.onclick = () => open(count);
  node.replaceChildren(count);
  if (!frequent) return;
  suggestion(sel, stats, meter, h.contextLimit).catch(() => null).then((action) => {
    if (node.dataset.key !== key) return;
    const note = el('div', 'chat-advice-note');
    note.append(count, document.createTextNode(action ? ' · 窗口越大，可能越费额度' : ' · 可交接到新对话'));
    const go = el('button', 'btn btn-ghost btn-sm', action || '交接');
    go.type = 'button';
    go.onclick = () => action ? open(go) : h.openHandoffDialog();
    const dismiss = el('button', 'icon-btn', '×');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', '本对话不再提示压缩建议');
    dismiss.onclick = async () => {
      try {
        await h.api('/api/conversations/' + conv.id, { method: 'PATCH', body: { compactHintClosed: true } });
        conv.compactHintClosed = true;
        if (node.dataset.key === key) node.replaceChildren(count);
      } catch (e) { h.toast(e.message); }
    };
    node.replaceChildren(note, go, dismiss);
  });
}
