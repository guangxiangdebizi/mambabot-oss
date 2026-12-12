// Runtime, model & reasoning-effort picker controller extracted from public/app.js.
// Keeps per-conversation model switches strictly scoped to that conversation (never silently
// mutating the global default for new chats unless on a blank draft or explicitly requested).
import { icon } from './icons.js';
import { el } from './dom.js';
import { isConnectionError, reportLost, whenOnline } from './live.js';
import { setLifecycle, setServerFeatures, setUiConfig } from './ui-prefs.js';
import { setVersionState } from './version.js';
import { renderAccountTrigger } from './sidebar-footer.js';
import { getCachedUsageGlance, onUsageCacheChange, prefetchGlances } from './usage.js';
import { PERM_LABEL, PERM_SHORT, setWidgetState } from './widget-registry.js';
import { setContextMeter } from './context-meter.js';

const $ = (id) => document.getElementById(id);

// Levels a CLI adds later show under their own id with the CLI's description (`effortInfo`).
export const EFFORT_LABEL = { low: '低', medium: '中', high: '高', xhigh: '超高', max: '最高', ultra: 'Ultra', persistent: '持续' };
const EFFORT_RANK = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
const EFFORT_HINT = {
  low: '最快，适合简单问题', medium: '速度与质量平衡', high: '更深入的推理', xhigh: '更长时间思考',
  max: '最充分的推理，最慢', ultra: '更高推理预算，可能自动委派子任务', persistent: '适合长时间持续推进的任务',
};
// Claude Code's aliases (`default`, `opus`, a family added later…) lead; full ids go under 更多.
const isAlias = (m) => /^[a-z]+$/.test(m.value);
export { PERM_LABEL };

let h = null;
let prefsBound = false;

export function initModelPicker(hooks) {
  h = hooks;
  onUsageCacheChange(() => { if (!h.ui.modelPop.hidden) renderModelPop(); });
  if (!prefsBound) {
    prefsBound = true;
    window.addEventListener('mambabot:prefs', (e) => {
      if (e.detail && h?.state) {
        h.state.prefs = { ...(h.state.prefs || {}), ...e.detail };
        updatePermChip();
      }
    });
  }
}

export function nearestEffort(effort, supported) {
  if (!effort || !supported?.length) return null;
  if (supported.includes(effort)) return effort;
  const idx = EFFORT_RANK.indexOf(effort);
  if (idx < 0) return null;
  for (let i = idx - 1; i >= 0; i -= 1) if (supported.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  for (let i = idx + 1; i < EFFORT_RANK.length; i += 1) if (supported.includes(EFFORT_RANK[i])) return EFFORT_RANK[i];
  return null;
}

export const runtimeIdOf = (st) => {
  if (!st?.provider) return null;
  if (st.machine) return `${st.provider}@${st.machine}`;
  return (st.provider === 'claude' || st.provider === 'gemini') && st.account ? `${st.provider}:${st.account}` : st.provider;
};
export const machineOf = (rt) => (rt?.machine ? { machine: rt.machine } : {});
export const runtimeInfo = (id) => h.state.runtimes.find((r) => r.id === id) || null;

export function currentRuntime() {
  const { state } = h;
  const id = state.conv ? runtimeIdOf(state.conv.settings) : state.draftSel?.runtime;
  return runtimeInfo(id) ? id : (runtimeInfo(state.defaultRuntime) ? state.defaultRuntime : state.runtimes[0]?.id || null);
}

export const modelsOf = (id = currentRuntime()) => runtimeInfo(id)?.models || h.state.models;

export function runtimeShort(id) {
  const r = runtimeInfo(id);
  if (!r) return '';
  if (r.short) return r.short;
  if (r.provider !== 'claude') return r.name.split('·')[0].trim();
  return h.state.runtimes.filter((x) => x.provider === 'claude' && !x.machine).length > 1
    ? r.name.replace(/^Claude\s*·\s*/, '')
    : 'Claude';
}

function matchModelIn(list, value) {
  if (!value || !Array.isArray(list)) return null;
  const direct = list.find((m) => m.value === value);
  if (direct) return direct;
  for (const m of list) {
    if (!m.variants) continue;
    for (const [eff, vid] of Object.entries(m.variants)) {
      if (vid === value) return { ...m, inferredEffort: eff };
    }
  }
  return null;
}

export const findModel = (value, rt = currentRuntime()) => matchModelIn(modelsOf(rt), value)
  || matchModelIn(h.state.runtimes.flatMap((r) => r.models), value) || null;

export const modelByResolved = (id) => {
  const all = [...modelsOf(), ...h.state.runtimes.flatMap((r) => r.models)];
  return all.find((m) => m.resolvedModel === id && !isAlias(m))
    || all.find((m) => m.resolvedModel === id)
    || matchModelIn(all, id)
    || null;
};

export function currentSel() {
  const { state } = h;
  const runtime = currentRuntime();
  const rt = runtimeInfo(runtime);
  const list = modelsOf(runtime);
  const own = (m) => (m && list.some((x) => x.value === m.value) ? m : null);
  const base = state.conv?.settings?.model
    ? state.conv.settings
    : (state.draftSel || (runtime === state.defaultRuntime ? state.prefs : rt?.defaultModel) || {});
  const m = own(findModel(base.model, runtime))
    || own(findModel(rt?.defaultModel?.model, runtime))
    || own(findModel('default', runtime))
    || list[0]
    || null;
  let effort = base.effort || m?.inferredEffort || null;
  if (m && effort && !m.efforts.includes(effort)) effort = null;
  return { runtime, model: m?.value || null, effort, info: m, rt };
}

export function effortText(sel) {
  if (!sel.info?.efforts?.length) return '';
  if (sel.effort) return EFFORT_LABEL[sel.effort] || sel.effort;
  return sel.info.defaultEffort ? `默认（${EFFORT_LABEL[sel.info.defaultEffort] || sel.info.defaultEffort}）` : '默认强度';
}

export function applyModels(data) {
  const { state } = h;
  state.models = data.models || [];
  state.prefs = data.prefs || state.prefs;
  state.runtimes = data.runtimes || [];
  state.defaultRuntime = data.defaultRuntime || state.runtimes[0]?.id || null;
  if (data.serverFeatures) { state.serverFeatures = data.serverFeatures; setServerFeatures(data.serverFeatures); }
  if (data.lifecycle) setLifecycle(data.lifecycle);
  if (data.uiConfig) setUiConfig(data.uiConfig, { source: 'boot', quiet: true, lifecycle: data.lifecycle || null, meta: data.uiMeta || null });
  if (data.version) setVersionState(data.version);
  renderAccountTrigger();
}

export async function loadModels() {
  try {
    applyModels(await h.api('/api/models'));
  } catch (err) {
    if (isConnectionError(err)) {
      reportLost();
      whenOnline().then(loadModels);
    } else if (err.status !== 401) h.showBanner(`无法读取模型列表：${err.message}`, 'error');
  }
  updateModelChrome();
}

export function updatePermChip() {
  const mode = h.state.prefs?.permissionMode || 'auto';
  setWidgetState('perm', {
    badge: PERM_LABEL[mode] || mode,
    shortBadge: PERM_SHORT[mode] || mode,
    badgeTone: mode === 'bypassPermissions' ? 'danger' : '',
    dot: mode === 'bypassPermissions' ? 'danger' : 'none',
    tip: `权限模式：${PERM_LABEL[mode] || mode}（点击到设置里修改）`,
  });
}

export function updateModelChrome() {
  const { state, ui } = h;
  const sel = currentSel();
  const model = sel.info ? (sel.info.value === 'default' ? `默认 · ${sel.info.description.split('·')[0].trim()}` : sel.info.displayName) : '模型不可用';
  const name = state.runtimes.length > 1 && sel.runtime ? `${runtimeShort(sel.runtime)} · ${model}` : model;
  ui.modelBtnName.textContent = name;
  ui.modelBtnEffort.textContent = sel.effort ? EFFORT_LABEL[sel.effort] : '';
  ui.modelBtn.setAttribute('aria-label', `模型：${name}${sel.effort ? `，推理强度 ${EFFORT_LABEL[sel.effort]}` : ''}。点击更换`);
  const shortModel = sel.info ? (sel.info.value === 'default' ? '默认' : sel.info.displayName) : '模型';
  setWidgetState('model', {
    badge: sel.info ? `${name}${effortText(sel) ? ` · ${effortText(sel)}` : ''}` : '模型不可用',
    shortBadge: shortModel,
    tip: `切换模型：${name}`,
  });
  if (!ui.modelPop.hidden) renderModelPop();
  updatePermChip();
}

async function saveAsGlobalDefault(sel) {
  const { state } = h;
  const prev = { prefs: state.prefs, def: state.defaultRuntime };
  state.prefs = { ...state.prefs, model: sel.model, effort: sel.effort || null };
  state.defaultRuntime = sel.runtime;
  try {
    await h.api('/api/prefs', { method: 'PUT', body: { runtime: sel.runtime, model: sel.model, effort: sel.effort || null } });
    h.toast('已设为后续新对话的默认服务与模型');
    renderAccountTrigger();
    renderModelPop();
  } catch (err) {
    state.prefs = prev.prefs;
    state.defaultRuntime = prev.def;
    if (err.status !== 401) h.toast(`保存默认失败：${err.message}`);
  }
}

export function renderModelPop() {
  const { state, ui } = h;
  const sel = currentSel();
  const focused = ui.modelPop.contains(document.activeElement) ? document.activeElement.dataset : null;
  const option = (m) => {
    const b = el('button', 'model-opt');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(m.value === sel.model));
    b.dataset.model = m.value;
    const text = el('span', 'model-opt-text');
    const name = el('span', 'model-opt-name', m.value === 'default' ? `默认（${m.description.split('·')[0].trim()}）` : m.displayName);
    if (m.fresh) name.append(el('span', 'model-opt-new', '新'));
    text.append(name);
    text.append(el('span', 'model-opt-desc', m.value === 'default' ? '跟随 Claude Code 推荐的模型' : m.description));
    const check = el('span', 'model-opt-check');
    check.append(icon('check', 18));
    b.append(text, check);
    return b;
  };
  ui.runtimeBox.hidden = state.runtimes.length < 2;
  if (!ui.runtimeBox.hidden) prefetchGlances(state.runtimes.filter((r) => r.available).map((r) => r.id));
  ui.runtimeList.replaceChildren(...state.runtimes.map((r) => {
    const b = el('button', 'model-opt');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(r.id === sel.runtime));
    b.dataset.runtime = r.id;
    b.disabled = !r.available && r.id !== sel.runtime;
    const text = el('span', 'model-opt-text');
    text.append(el('span', 'model-opt-name', r.name));
    const desc = !r.available ? r.message : r.detail;
    // How much of the plan is left, where the owner picks a service (read lazily, see usage.js).
    const glance = r.available ? getCachedUsageGlance(r.id) : null;
    if (desc || glance) {
      const d = el('span', 'model-opt-desc', desc || '');
      if (glance) d.append(el('span', `model-opt-quota${glance.level === 'ok' ? '' : ` is-${glance.level}`}`, `${desc ? ' · ' : ''}额度${glance.label}`));
      text.append(d);
    }
    const check = el('span', 'model-opt-check');
    check.append(icon('check', 18));
    b.append(text, check);
    return b;
  }));

  ui.runtimeNote.replaceChildren();
  if (state.conv) {
    ui.runtimeNote.append(document.createTextNode('只改这个对话（下一条回复起生效），不会改动其他对话或新对话默认。'));
    const differsFromDef = sel.runtime !== state.defaultRuntime
      || sel.model !== state.prefs?.model
      || (sel.effort || null) !== (state.prefs?.effort || null);
    if (differsFromDef && sel.model) {
      const btn = el('button', 'link-btn', '设为新对话默认');
      btn.type = 'button';
      btn.style.marginLeft = '6px';
      btn.addEventListener('click', (e) => { e.stopPropagation(); saveAsGlobalDefault(sel); });
      ui.runtimeNote.append(btn);
    }
  } else {
    ui.runtimeNote.textContent = '新对话用这里选的服务和模型；已有对话和定时任务各自保持原来的设置。';
  }

  const models = modelsOf(sel.runtime);
  const hasAliases = models.some((m) => m.value === 'default');
  ui.modelList.replaceChildren(...models.filter((m) => !hasAliases || isAlias(m)).map(option));
  const more = hasAliases ? models.filter((m) => !isAlias(m)) : [];
  ui.modelListMore.replaceChildren(...more.map(option));
  ui.modelMore.hidden = !more.length;
  if (more.some((m) => m.value === sel.model)) {
    ui.modelListMore.hidden = false;
    ui.modelMore.setAttribute('aria-expanded', 'true');
  }
  if (!models.length) ui.modelList.replaceChildren(el('p', 'conv-empty', '还没有拿到模型列表，点“刷新列表”重试。'));

  const efforts = sel.info?.efforts || [];
  ui.effortSeg.replaceChildren();
  const opts = efforts.length
    ? [['', '默认'], ...efforts.map((e) => [e, EFFORT_LABEL[e] || e])]
    : [['', '固定档位']];
  for (const [value, label] of opts) {
    const b = el('button', '', label);
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.dataset.effort = value;
    b.setAttribute('aria-checked', String((sel.effort || '') === value));
    b.disabled = !efforts.length || Boolean(value && !efforts.includes(value));
    ui.effortSeg.append(b);
  }
  ui.effortHint.textContent = !efforts.length
    ? '此模型不支持调节推理强度'
    : (sel.effort ? (EFFORT_HINT[sel.effort] || sel.info?.effortInfo?.[sel.effort] || '') : (sel.info?.defaultEffort ? `默认使用「${EFFORT_LABEL[sel.info.defaultEffort] || sel.info.defaultEffort}」强度` : '由当前 AI 服务决定'));
  const live = h.isLive();
  ui.modelTiming.hidden = !live;
  ui.modelTiming.textContent = live ? '当前回复仍在进行，所做更改从下一条回复开始生效。' : '';
  const again = focused?.runtime ? `[data-runtime="${CSS.escape(focused.runtime)}"]`
    : focused?.model ? `[data-model="${CSS.escape(focused.model)}"]` : null;
  if (again && !ui.modelPop.contains(document.activeElement)) ui.modelPop.querySelector(again)?.focus();
}

/**
 * Updates the active chat's runtime/model/effort without mutating global defaults.
 * Only when on a blank new draft (`!state.conv`) does the selection update global `/api/prefs`.
 */
export async function setSelection(model, effort, runtime = currentRuntime()) {
  const { state } = h;
  const m = findModel(model, runtime);
  if (!m || !modelsOf(runtime).some((x) => x.value === m.value)) return;
  model = m.value;
  effort = nearestEffort(effort, m.efforts);
  const rt = runtimeInfo(runtime);
  const prev = { conv: state.conv?.settings, draft: state.draftSel, prefs: state.prefs, def: state.defaultRuntime };
  const moved = runtime !== currentRuntime();
  const sel = { runtime, model, effort: effort || null };

  if (state.conv) {
    state.conv.settings = { provider: rt?.provider, account: rt?.account ?? null, ...machineOf(rt), model, effort: sel.effort };
  } else {
    state.draftSel = sel;
    state.prefs = { ...state.prefs, model, effort: sel.effort };
    state.defaultRuntime = runtime;
  }
  updateModelChrome();
  try {
    if (state.conv) {
      const res = await h.api(`/api/conversations/${state.conv.id}`, { method: 'PATCH', body: { settings: sel } });
      if (res?.contextMeter !== undefined) {
        state.conv.contextMeter = res.contextMeter;
        setContextMeter(res.contextMeter);
      }
    } else {
      await h.api('/api/prefs', { method: 'PUT', body: sel });
      renderAccountTrigger();
    }
    const name = m.value === 'default' ? '默认模型' : m.displayName;
    h.announce(`已选择 ${moved ? `${rt?.name} · ` : ''}${name}${sel.effort ? `，${EFFORT_LABEL[sel.effort]}强度` : ''}`);
    if (moved && state.conv) h.toast(`这个对话改用 ${rt?.name}，从下一条回复开始；其他对话与默认设置不变`);
    else if (h.isLive()) h.toast(`${name}将用于下一条回复`);
  } catch (err) {
    if (state.conv) state.conv.settings = prev.conv;
    else {
      state.draftSel = prev.draft;
      state.prefs = prev.prefs;
      state.defaultRuntime = prev.def;
    }
    updateModelChrome();
    if (err.status !== 401) h.toast(`保存失败：${err.message}`);
  }
}

export function setRuntime(id) {
  const rt = runtimeInfo(id);
  if (!rt || id === currentRuntime()) return;
  const pick = (id === h.state.defaultRuntime ? h.state.prefs : null) || rt.defaultModel || {};
  const m = rt.models.find((x) => x.value === pick.model) || rt.models.find((x) => x.value === rt.defaultModel?.model) || rt.models[0];
  if (!m) { h.toast(`${rt.name} 还没有可用的模型列表`); return; }
  setSelection(m.value, pick.effort || null, id);
}
