// Which account, model and effort one short extra call uses (src/one-shot.js): three selects, each
// following the one before. 发送前翻译 (translate.js) and 会话标题 (auto-title.js) ask for them alike.
import { el } from './dom.js';
import { EFFORT_LABEL } from './model-picker.js';

const PROVIDERS = new Set(['claude', 'codex', 'gemini']); // those this server can call without tools

/** The accounts such a call can be made on: this server's own. */
export const callAccounts = (runtimes) => runtimes.filter((r) => !r.machine && PROVIDERS.has(r.provider));

export const option = (value, text) => Object.assign(el('option', '', text), { value });

export function field(label, control, id) {
  const wrap = el('div', 'field');
  const l = el('label', 'field-label', label);
  l.htmlFor = control.id = id;
  wrap.append(l, control);
  return wrap;
}

/**
 * The selects 套餐 / 账号, 模型 and 推理强度 (`fields`, with ids `${id}-runtime`…) for `accounts`.
 * @param suggest   (account) => { model, effort } offered for an account nothing was chosen for yet
 * @param keepGone  a saved choice that is no longer there is shown as that, not as another one
 * @param onChange  (value) after a change by hand
 */
export function modelChoice({ accounts, id, suggest = (r) => ({ model: r.defaultModel?.model }), keepGone = false, onChange = () => {} }) {
  const runtime = el('select');
  const model = el('select');
  const effort = el('select');
  const account = () => accounts.find((r) => r.id === runtime.value);

  /** Offers `options` with `saved` selected, or else the first of `others` there is. True: `saved` is gone. */
  const fill = (select, options, saved, others, name = saved) => {
    const has = (v) => options.some(([x]) => x === v);
    const gone = Boolean(saved && !has(saved) && keepGone);
    select.replaceChildren(...(gone ? [[saved, `${name}（已不可用）`]] : []).concat(options).map(([v, text]) => option(v, text)));
    select.value = gone || has(saved) ? saved : others.find(has) ?? options[0]?.[0] ?? '';
    return gone;
  };
  const fillEffort = (saved, ...others) => {
    const levels = account()?.models.find((m) => m.value === model.value)?.efforts || [];
    effort.disabled = !levels.length;
    return fill(effort, levels.length ? levels.map((e) => [e, EFFORT_LABEL[e] || e]) : [['', '模型默认']], levels.length ? saved : null, [...others, 'low'], EFFORT_LABEL[saved]);
  };
  const fillModels = (saved = null, savedEffort = null) => {
    const models = account()?.models || [];
    const offer = account() ? suggest(account()) || {} : {};
    const gone = fill(model, models.map((m) => [m.value, m.displayName]), saved, [offer.model]);
    return fillEffort(savedEffort, saved ? null : offer.effort) || gone;
  };
  const value = () => ({ runtime: runtime.value, model: model.value, effort: effort.value || null });

  let missing = false;
  /** Shows a saved choice; without one, `first` or else an account that can be used. */
  const show = (saved, first = null) => {
    const gone = fill(runtime, accounts.map((r) => [r.id, r.available ? r.name : `${r.name}（不可用）`]), saved?.runtime,
      [first, accounts.find((r) => r.available)?.id], '原来选的账号');
    missing = fillModels(saved?.runtime === runtime.value ? saved.model : null, saved?.effort) || gone;
  };

  const picked = () => { missing = false; onChange(value()); };
  runtime.addEventListener('change', () => { fillModels(); picked(); });
  model.addEventListener('change', () => { fillEffort(null, effort.value); picked(); });
  effort.addEventListener('change', picked);
  return {
    fields: [field('套餐 / 账号', runtime, `${id}-runtime`), field('模型', model, `${id}-model`), field('推理强度', effort, `${id}-effort`)],
    /** `missing`: something in the saved choice that is shown is no longer there. */
    show, value, account, missing: () => missing,
  };
}
