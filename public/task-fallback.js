// The task form's backup fields: who takes a task over when its own service runs out.
// The server does the switch at the moment a reply fails (src/task-fallback.js).
import { el } from './dom.js';
import { isAgentId } from './runtime-id.js';

function field(label, control, id) {
  const wrap = el('div', 'field');
  const l = el('label', 'field-label', label);
  l.htmlFor = control.id = id;
  wrap.append(l, control);
  return wrap;
}

const option = (value, text) => Object.assign(el('option', '', text), { value });

/** @param own  the form's runtime <select>: a task cannot back itself up */
export function fallbackControls(t, h, own, effortLabel) {
  const saved = t?.fallback || null;
  const wrap = el('div', 'flow-fields');
  const runtime = el('select');
  const model = el('select');
  const effort = el('select');
  const modelField = field('后备模型', model, 'task-fallback-model');
  const effortField = field('后备推理强度', effort, 'task-fallback-effort');
  let changed = false;
  const show = (pooled = false) => {
    wrap.hidden = pooled || isAgentId(own.value) || (h.runtimes().length < 2 && !saved);
  };

  const chosen = () => h.runtimes().find((r) => r.id === runtime.value) || null;
  const fillEffort = (keep) => {
    const levels = chosen()?.models.find((m) => m.value === model.value)?.efforts || [];
    effort.replaceChildren(option('', '模型默认'), ...levels.map((e) => option(e, effortLabel[e] || e)));
    effort.value = levels.includes(keep) ? keep : '';
    effort.disabled = !levels.length;
  };
  const fillModels = (keepModel, keepEffort) => {
    const list = chosen()?.models || [];
    model.replaceChildren(option('', '该服务的默认模型'), ...list.map((m) => option(m.value, m.displayName)));
    // A computer that is off lists no models: keep what was saved.
    if (keepModel && !list.some((m) => m.value === keepModel)) model.add(new Option(keepModel, keepModel));
    model.value = keepModel || '';
    fillEffort(keepEffort);
    if (!list.length && keepEffort) {
      effort.add(new Option(effortLabel[keepEffort] || keepEffort, keepEffort));
      effort.value = keepEffort;
    }
    modelField.hidden = effortField.hidden = !runtime.value || isAgentId(runtime.value);
  };
  const fillRuntimes = (keep) => {
    // What goes to an agent on another platform is for that one only (the server refuses a backup too).
    show();
    runtime.replaceChildren(option('', '不指定（按全局换用设置）'));
    for (const r of h.runtimes()) {
      if (r.id !== own.value) runtime.add(new Option(r.available ? r.name : `${r.name}（不可用）`, r.id));
    }
    if (keep && keep !== own.value && ![...runtime.options].some((o) => o.value === keep)) runtime.add(new Option(`${keep}（未接入）`, keep));
    runtime.value = keep || '';
    if (runtime.selectedIndex < 0) runtime.selectedIndex = 0;
  };

  fillRuntimes(saved?.runtime);
  fillModels(saved?.model, saved?.effort);
  own.addEventListener('change', () => {
    const before = runtime.value;
    fillRuntimes(before);
    if (runtime.value !== before) { changed = true; fillModels(); }
  });
  runtime.addEventListener('change', () => { changed = true; fillModels(); });
  model.addEventListener('change', () => { changed = true; fillEffort(effort.value); });
  effort.addEventListener('change', () => { changed = true; });

  wrap.append(field('额度用完时改用', runtime, 'task-fallback'), modelField, effortField,
    el('p', 'sheet-muted', '任务账号额度用完、余额不足、登录失效或电脑离线时，当场换后备在同一对话接着做，完成后仍按任务的接力条件处理。'));
  return {
    wrap, show, runtime,
    fields: () => (wrap.hidden && isAgentId(own.value) ? { fallback: null } : changed ? { fallback: runtime.value ? { runtime: runtime.value, model: model.value || null, effort: (model.value && effort.value) || null } : null } : {}),
  };
}
