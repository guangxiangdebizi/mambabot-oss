// 「上下文额度」 in the context ring's popover and in 上下文与花费: how large a context this chat may
// use. The sizes are the ones the engine names for the chosen model (server: src/context-limits.js),
// the choice belongs to the chat like its model, and the limit shown as confirmed is what the
// engine last reported.
import { el } from './dom.js';
import { seg } from './cli-settings.js';
import { addContextPopSection, fmtTok } from './context-meter.js';
import { currentSel, runtimeInfo, setSelection } from './model-picker.js';
import { repositionPop } from './popover-ui.js';

const ENGINE = { claude: 'Claude Code', codex: 'Codex' };
const known = new Map(); // runtime|model → the server's answer, so the row opens complete
const asking = new Map(); // the same, while it is on its way: 上下文与花费 is redrawn as it loads

const usualOf = (stops) => stops.find((s) => s.default) || null;
const stopOf = (stops, limit) => (limit ? stops.find((s) => s.tokens === limit) : usualOf(stops)) || null;

/** The line under the choice: what the engine confirmed, or from when the new limit applies. */
export function limitNote({ stops, limit, model, meter, reply, live = false }) {
  const stop = stopOf(stops, limit);
  if (!stop) return `选过的 ${fmtTok(limit)} 已不在可用档位里`;
  const max = meter?.maxTokens;
  const part = stop.usable === stop.tokens ? '' : `（${fmtTok(stop.tokens)} 档里可用的部分）`;
  if (max && max === stop.usable) return `引擎确认上限 ${fmtTok(max)}${part}`;
  const asked = reply?.requested;
  const sent = Boolean(asked) && asked.model === model && (asked.contextLimit || null) === (limit || null);
  if (!max) return sent ? '引擎还没有报上限' : limit ? '从下一条消息起生效' : '发出一条消息后显示引擎确认的上限';
  if (sent && !live) return `引擎实际给的上限是 ${fmtTok(max)}`;
  return `${live ? '当前' : '上一条'}回复是 ${fmtTok(max)}，下一条消息起改为 ${fmtTok(stop.usable)}`;
}

/** What going below the tokens already used means, or '' when they fit. */
export function overWarning({ used, stop, engine, autoCompactOff = false }) {
  if (!used || used <= stop.usable) return '';
  const fact = `这个对话已用 ${fmtTok(used)}，超过 ${fmtTok(stop.usable)}。`;
  return autoCompactOff
    ? `${fact}自动压缩关着，下一条消息会因为太长而失败。请先压缩上下文，或打开自动压缩。`
    : `${fact}发下一条消息时，${engine} 会先把前面的对话压缩成摘要再回答，一些细节会丢。`;
}

/** @param h  { api, toast, confirm(title, text, ok), isLive(), lastReply() } */
export function initContextLimit(h) {
  const load = (sel) => {
    const key = `${sel.runtime}|${sel.model}`;
    if (!asking.has(key)) {
      asking.set(key, h.api(`/api/cli/context-limits?${new URLSearchParams({ runtime: sel.runtime, model: sel.model })}`)
        .then((data) => { known.set(key, data); return data; })
        .finally(() => asking.delete(key)));
    }
    return asking.get(key);
  };

  const limitRow = (meter) => {
    const sel = currentSel();
    if (!sel.runtime || !sel.model) return null;
    const row = el('div', 'ctx-pop-cli ctx-pop-limit');
    const note = (text) => el('p', 'ctx-pop-meta', text);
    const draw = (data) => {
      const { contextLimit: limit } = currentSel();
      const head = el('div', 'ctx-pop-cli-head');
      head.append(el('span', 'ctx-pop-cli-label', '上下文额度'));
      const choice = data.stops.length > 1;
      if (limit) {
        const reset = el('button', 'link-btn cli-link', '恢复模型默认');
        reset.type = 'button';
        reset.addEventListener('click', () => pick(data, null));
        head.append(reset);
      }
      const [only] = data.stops;
      row.replaceChildren(head, ...(choice ? [
        seg(data.stops.map((s) => [String(s.tokens), `${s.default ? '默认 ' : ''}${fmtTok(s.tokens)}`]),
          String(stopOf(data.stops, limit)?.tokens || ''), '上下文额度', (v) => pick(data, data.stops.find((s) => String(s.tokens) === v))),
        note(limitNote({ stops: data.stops, limit, model: sel.model, meter, reply: h.lastReply(), live: h.isLive() })),
      ] : [note(data.reason || `这个模型只有 ${fmtTok(only?.tokens)} 一档，不能调`)]));
      repositionPop();
    };
    const pick = async (data, picked) => {
      const stop = picked || usualOf(data.stops);
      const engine = ENGINE[runtimeInfo(sel.runtime)?.provider] || 'AI';
      const warning = stop ? overWarning({ used: meter?.usedTokens, stop, engine, autoCompactOff: data.autoCompactOff }) : '';
      if (warning && !(await h.confirm(`改为 ${fmtTok(stop.tokens)}？`, warning, '仍然改'))) return;
      const next = stop && !stop.default ? stop.tokens : null;
      if (await setSelection(sel.model, sel.effort, sel.runtime, sel.serviceTier, next)) {
        h.toast(next ? `从下一条消息起，这个对话的上下文上限是 ${fmtTok(next)}` : '已恢复模型默认，从下一条消息起生效');
      }
      draw(data);
    };
    const had = known.get(`${sel.runtime}|${sel.model}`);
    if (had) draw(had);
    else row.replaceChildren(el('span', 'ctx-pop-cli-label', '上下文额度'), note('正在核实可用的档位…'));
    // Asked again each time: the server keeps the answer, and the CLI or its settings may have changed.
    load(sel).then((data) => { if (JSON.stringify(data) !== JSON.stringify(had)) draw(data); }, (err) => {
      if (!had && err.status !== 401) row.replaceChildren(el('span', 'ctx-pop-cli-label', '上下文额度'), note(err.message));
    });
    return row;
  };
  addContextPopSection(limitRow, { first: true });

  return {
    row: limitRow,
    async larger(sel) {
      const data = await load(sel);
      const current = stopOf(data.stops, sel.contextLimit);
      return !data.autoCompactOff && current && data.stops.some((s) => s.usable > current.usable);
    },
    /** A limit chosen before the first message, checked for another model; null when it lacks it. */
    keep: async (limit, sel) => {
      const data = await load(sel).catch(() => null);
      const stop = data && stopOf(data.stops, limit);
      return stop && !stop.default ? limit : null;
    },
  };
}
