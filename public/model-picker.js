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
import { openGeminiLogin } from './gemini-login.js';
import { openCodexLogin } from './codex-login.js';
import { keepPlace } from './keep-place.js';
import { writeAhead } from './optimistic.js';
import { aliasRow, isEditingAlias, stopEditingAlias } from './runtime-alias.js';
import { isAgentId, runtimeIdOf } from './runtime-id.js';
import { agentRow, openAgents } from './agents-settings.js';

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
let saves = 0; // selections sent: only the newest answer counts

export function initModelPicker(hooks) {
  h = hooks;
  onUsageCacheChange(() => { if (!h.ui.modelPop.hidden) renderModelPop(); });
  if (!prefsBound) {
    prefsBound = true;
    window.addEventListener('mambabot:prefs', (e) => {
      if (e.detail && h?.state?.prefs) { // before they have been read, there is nothing to bring up to date
        h.state.prefs = { ...h.state.prefs, ...e.detail };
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

export { runtimeIdOf };
export const machineOf = (rt) => (rt?.machine ? { machine: rt.machine } : {});
export const runtimeInfo = (id) => h.state.runtimes.find((r) => r.id === id) || null;

export function currentRuntime() {
  const { state } = h;
  // A chat that is being created has no settings yet: it is what was picked for it, default or not.
  const id = state.conv && !state.conv.pending ? runtimeIdOf(state.conv.settings) : state.draftSel?.runtime;
  // A removed workspace or agent must never send the next turn to the default account.
  if (isAgentId(id) || (state.conv && id?.startsWith('codex:'))) return id;
  return runtimeInfo(id) ? id : (runtimeInfo(state.defaultRuntime) ? state.defaultRuntime : state.runtimes[0]?.id || null);
}

export const modelsOf = (id = currentRuntime()) => runtimeInfo(id)?.models || (isAgentId(id) ? [] : h.state.models);

export function runtimeShort(id) {
  const r = runtimeInfo(id);
  if (!r) return '';
  if (r.short) return r.short;
  if (r.provider !== 'claude') return r.name.split('·')[0].trim();
  return h.state.runtimes.filter((x) => x.provider === 'claude' && !x.machine).length > 1
    ? r.name.replace(/^Claude\s*·\s*/, '')
    : 'Claude';
}

// Account names that only repeat what the model name already says.
const PLAIN_ACCOUNTS = new Set(['', '默认', 'ChatGPT', 'Google AI']);

/** The part of a runtime's identity a model name leaves out: a machine, a named account, an outside agent. */
export function runtimeTag(id) {
  const r = runtimeInfo(id);
  if (!r) return '';
  if (r.alias) return r.alias;
  if (r.machine) return r.machineName || r.name;
  if (r.agent) return [r.agent.platform, r.agent.org].filter(Boolean).join(' · ');
  if (!['claude', 'codex', 'gemini'].includes(r.provider)) return r.name;
  const account = r.name.split('·').slice(1).join('·').trim();
  return PLAIN_ACCOUNTS.has(account) ? '' : account;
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

/** "claude-opus-5-6" → "Opus 5.6" for ids the model list no longer (or not yet) names. */
export const readableModelId = (id) => String(id || '').replace(
  /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/,
  (_, family, major, minor) => `${family[0].toUpperCase()}${family.slice(1)} ${major}${minor ? `.${minor}` : ''}`,
);

export const findModel = (value, rt = currentRuntime()) => matchModelIn(modelsOf(rt), value)
  || matchModelIn(h.state.runtimes.flatMap((r) => r.models), value) || null;

export const modelByResolved = (id) => {
  const all = [...modelsOf(), ...h.state.runtimes.flatMap((r) => r.models)];
  return all.find((m) => m.resolvedModel === id && !isAlias(m))
    || all.find((m) => m.resolvedModel === id)
    || matchModelIn(all, id)
    || null;
};

export function resolveTierFor(modelInfo, rawTier) {
  const want = String(rawTier || '').trim();
  if (!want || !modelInfo?.serviceTiers?.length) return null;
  const direct = modelInfo.serviceTiers.find((t) => t.id === want);
  if (direct) return direct;
  const low = want.toLowerCase();
  if (low === 'fast' || low === 'priority') {
    return modelInfo.serviceTiers.find((t) => t.id.toLowerCase() === 'fast'
      || t.id.toLowerCase() === 'priority'
      || t.name.toLowerCase() === 'fast') || null;
  }
  return modelInfo.serviceTiers.find((t) => t.name.toLowerCase() === low) || null;
}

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
  const tierInfo = m && base.serviceTier ? resolveTierFor(m, base.serviceTier) : null;
  // Chosen for this model only (context-limit.js); another one has its own sizes.
  const contextLimit = (m && base.model === m.value && base.contextLimit) || null;
  return { runtime, model: m?.value || null, effort, serviceTier: tierInfo?.id || null, contextLimit, tierInfo, info: m, rt };
}

/** What a reply ran on, for the line below it. */
export function modelBadge(msg) {
  if (msg.delivery) return el('span', 'model-badge', msg.delivery.to); // an agent on another platform: its model is not ours to know
  const used = msg.modelUsed;
  const reqRt = msg.requested ? runtimeIdOf(msg.requested) : currentRuntime();
  const want = msg.requested?.model ? findModel(msg.requested.model, reqRt) : null;
  const usedInfo = used ? modelByResolved(used) : null;
  const name = usedInfo?.displayName || readableModelId(used) || (want ? (want.value === 'default' ? '默认模型' : want.displayName) : '');
  if (!name) return null;
  const effVal = msg.requested?.effort || want?.inferredEffort || usedInfo?.inferredEffort || '';
  const effort = effVal ? ` · ${EFFORT_LABEL[effVal] || effVal}` : '';
  const tierVal = msg.requested?.serviceTier ? (resolveTierFor(want, msg.requested.serviceTier)?.name || msg.requested.serviceTier) : '';
  const tier = tierVal ? ` · ⚡ ${tierVal}` : '';
  const stripEff = (s) => String(s || '').replace(/-(low|medium|high|xhigh|max)$/, '');
  const sameGemini = (msg.provider === 'gemini' || msg.requested?.provider === 'gemini')
    && want && (want.value.includes('orchestrator') || stripEff(want.resolvedModel) === stripEff(used));
  const mismatch = Boolean(used && want && want.resolvedModel !== used && !sameGemini);
  const b = el('span', `model-badge${mismatch ? ' mismatch' : ''}`, `${name}${effort}${tier}${mismatch ? '（与所选不同）' : ''}`);
  b.title = used ? `运行时报告的模型：${used}` : '等待运行时确认模型';
  return b;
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
  const followsDefault = sel.info?.value === 'default';
  const model = sel.info
    ? ((followsDefault ? sel.info.description.split('·')[0].trim() : sel.info.displayName) || sel.info.displayName)
    : isAgentId(sel.runtime) ? '智能体已移除' : '模型不可用';
  const tag = state.runtimes.length > 1 && sel.runtime ? runtimeTag(sel.runtime) : '';
  const name = sel.rt?.agent ? sel.rt.name : state.runtimes.length > 1 && sel.rt ? `${runtimeShort(sel.runtime)} · ${model}` : model;
  ui.modelBtnName.textContent = model;
  ui.modelBtnTag.textContent = tag;
  ui.modelBtnEffort.textContent = sel.effort ? (EFFORT_LABEL[sel.effort] || sel.effort) : '';
  if (ui.modelBtnTier) {
    ui.modelBtnTier.textContent = sel.tierInfo ? `⚡ ${sel.tierInfo.name}` : '';
    ui.modelBtnTier.hidden = !sel.tierInfo;
  }
  ui.modelBtn.setAttribute('aria-label', `${isAgentId(sel.runtime) ? '外部智能体' : '模型'}：${name}${followsDefault ? '（跟随默认）' : ''}${sel.effort ? `，推理强度 ${EFFORT_LABEL[sel.effort] || sel.effort}` : ''}${sel.tierInfo ? `，${sel.tierInfo.name} 模式` : ''}。点击更换`);
  const shortModel = sel.info ? model : '模型';
  setWidgetState('model', {
    badge: sel.info ? `${name}${effortText(sel) ? ` · ${effortText(sel)}` : ''}${sel.tierInfo ? ` · ⚡ ${sel.tierInfo.name}` : ''}` : model,
    shortBadge: sel.tierInfo ? `${shortModel} ⚡` : shortModel,
    tip: `切换模型：${name}${sel.tierInfo ? ` · ⚡ ${sel.tierInfo.name}` : ''}`,
  });
  if (!ui.modelPop.hidden) renderModelPop();
  updatePermChip();
}

async function saveAsGlobalDefault(sel) {
  const { state } = h;
  const prev = { prefs: state.prefs, def: state.defaultRuntime };
  state.prefs = { ...state.prefs, model: sel.model, effort: sel.effort || null, serviceTier: sel.serviceTier || null };
  state.defaultRuntime = sel.runtime;
  try {
    await h.api('/api/prefs', { method: 'PUT', body: { runtime: sel.runtime, model: sel.model, effort: sel.effort || null, serviceTier: sel.serviceTier || null } });
    h.toast('已设为后续新对话的默认服务与模型');
    renderAccountTrigger();
    renderModelPop();
  } catch (err) {
    state.prefs = prev.prefs;
    state.defaultRuntime = prev.def;
    if (err.status !== 401) h.toast(`保存默认失败：${err.message}`);
  }
}

function renderRuntimes(sel, { canAddGemini, canAddCodex }) {
  const { state, ui } = h;
  ui.runtimeList.replaceChildren(...state.runtimes.map((r) => {
    const b = el('button', 'model-opt');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    b.setAttribute('aria-checked', String(r.id === sel.runtime));
    b.dataset.runtime = r.id;
    b.disabled = !r.available && r.id !== sel.runtime;
    const text = el('span', 'model-opt-text');
    text.append(el('span', 'model-opt-name', r.name));
    const from = r.alias ? [r.baseName] : [];
    const desc = !r.available ? [...from, (r.provider === 'gemini' || r.provider === 'codex') && r.detail, r.message].filter(Boolean).join(' · ') : [...from, r.detail].filter(Boolean).join(' · ');
    // How much of the plan is left, where the owner picks a service (read lazily, see usage.js).
    const glance = r.features?.quota === false ? { level: 'ok', label: '：未知' } : r.available ? getCachedUsageGlance(r.id) : null;
    if (desc || glance) {
      const d = el('span', 'model-opt-desc', desc || '');
      if (glance) d.append(el('span', `model-opt-quota${glance.level === 'ok' ? '' : ` is-${glance.level}`}`, `${desc ? ' · ' : ''}额度${glance.label}`));
      text.append(d);
    }
    const check = el('span', 'model-opt-check');
    check.append(icon('check', 18));
    b.append(text, check);
    if (r.agent) return agentRow(r, b, () => closePopsRef?.());
    return aliasRow(r, b, { api: h.api, reload: loadModels, toast: h.toast, rerender: renderModelPop });
  }));
  // Another Google account is added right here (gemini-login.js), no config or restart.
  if (canAddGemini) {
    const add = el('button', 'model-opt model-opt-add');
    add.type = 'button';
    add.append(icon('plus', 18), el('span', 'model-opt-name', '添加 Antigravity 账号'));
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopsRef?.();
      openGeminiLogin({ api: h.api, reloadModels: loadModels });
    });
    ui.runtimeList.append(add);
  }
  if (canAddCodex) {
    const add = el('button', 'model-opt model-opt-add');
    add.type = 'button';
    add.append(icon('plus', 18), el('span', 'model-opt-name', '添加 Codex 空间 / 账号'));
    add.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopsRef?.();
      openCodexLogin({ api: h.api, reloadModels: loadModels });
    });
    ui.runtimeList.append(add);
  }
  const outside = el('button', 'model-opt model-opt-add');
  outside.type = 'button';
  outside.append(icon('plus', 18), el('span', 'model-opt-name', '添加外部智能体'));
  outside.addEventListener('click', (e) => { e.stopPropagation(); closePopsRef?.(); openAgents(); });
  ui.runtimeList.append(outside);
}

/** Finds a control of the menu again after it was rebuilt. An empty value is the 「默认」 choice. */
const selectorOf = (d) => (d.runtime ? `[data-runtime="${CSS.escape(d.runtime)}"]`
  : d.model ? `[data-model="${CSS.escape(d.model)}"]`
  : d.effort !== undefined ? `#effort-seg [data-effort="${CSS.escape(d.effort)}"]`
  : d.tier !== undefined ? `#tier-seg [data-tier="${CSS.escape(d.tier)}"]`
  : d.aliasEdit ? `[data-alias-edit="${CSS.escape(d.aliasEdit)}"]` : null);
const refocus = (dataset) => h.ui.modelPop.querySelector(selectorOf(dataset))?.focus({ preventScroll: true });

export function renderModelPop() {
  const { state, ui } = h;
  const sel = currentSel();
  if (ui.modelPop.hidden) stopEditingAlias();
  const restore = keepPlace(ui.modelPop, selectorOf);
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
  const canAddGemini = Boolean(state.serverFeatures?.geminiLogin && state.runtimes.some((r) => r.provider === 'gemini' && !r.machine));
  const canAddCodex = Boolean(state.serverFeatures?.codexLogin && state.runtimes.some((r) => r.provider === 'codex' && !r.machine));
  // An agent on another platform is one choice in itself: no model, no effort, never the default. One
  // that was removed leaves nothing else to choose from than the services.
  const agent = isAgentId(sel.runtime);
  ui.runtimeBox.hidden = state.runtimes.length < 2 && !canAddGemini && !canAddCodex && !agent;
  if (!ui.runtimeBox.hidden) prefetchGlances(state.runtimes.filter((r) => r.available && r.features?.quota !== false).map((r) => r.id));
  // A name being typed is not swept away by a quota figure arriving.
  if (!isEditingAlias()) renderRuntimes(sel, { canAddGemini, canAddCodex });

  ui.modelPop.classList.toggle('is-agent', agent); // agents.css leaves the services
  ui.runtimeNote.replaceChildren();
  if (agent) {
    ui.runtimeNote.textContent = !sel.rt ? '这个外部智能体已移除，消息不会改发给别的服务。请选一个 AI 服务再继续。'
      : `每次只把这一条消息的文字发给它，没有模型可选。只用于${state.conv ? '这个对话' : '这个新对话，不会成为默认'}。`;
  } else if (state.conv) {
    ui.runtimeNote.append(document.createTextNode(!runtimeInfo(sel.runtime)
      ? '原空间已不可用，请重新选择服务。'
      : canAddCodex && sel.rt?.provider === 'codex'
        ? '只改当前对话。切换后，下一条消息会将当前分支的文字和部分附件发给新空间。'
        : '只改这个对话（下一条回复起生效），不会改动其他对话或新对话默认。'));
    const differsFromDef = sel.runtime !== state.defaultRuntime
      || sel.model !== state.prefs?.model
      || (sel.effort || null) !== (state.prefs?.effort || null)
      || (sel.serviceTier || null) !== (state.prefs?.serviceTier || null);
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

  const tiers = sel.info?.serviceTiers || [];
  if (ui.tierBox && ui.tierSeg) {
    ui.tierBox.hidden = !tiers.length;
    if (tiers.length) {
      ui.tierSeg.replaceChildren();
      for (const [value, label] of [['', '标准'], ...tiers.map((t) => [t.id, `⚡ ${t.name}`])]) {
        const b = el('button', '', label);
        b.type = 'button';
        b.setAttribute('role', 'radio');
        b.dataset.tier = value;
        b.setAttribute('aria-checked', String((sel.serviceTier || '') === value));
        ui.tierSeg.append(b);
      }
      if (ui.tierHint) {
        ui.tierHint.textContent = sel.tierInfo ? (sel.tierInfo.description || '快速输出模式') : '标准速度与额度消耗';
      }
    }
  }

  const live = h.isLive();
  ui.modelTiming.hidden = !live;
  ui.modelTiming.textContent = live ? '当前回复仍在进行，所做更改从下一条回复开始生效。' : '';
  restore();
}

/**
 * Updates the active chat's runtime/model/effort/serviceTier/contextLimit without mutating global defaults.
 * Only when on a blank new draft (`!state.conv`) does the selection update global `/api/prefs`.
 * Without a `contextLimit` the chat keeps its own where the model has it too. True once saved.
 */
export async function setSelection(model, effort, runtime = currentRuntime(), serviceTier = undefined, contextLimit = undefined) {
  const { state } = h;
  // Not read (yet): what it runs on is unknown, and all of it would be replaced by a guess.
  if (state.conv?.id && !state.conv.settings) {
    h.toast(state.conv.failed ? '对话还没打开，请先重试' : '对话还在加载，稍后再选');
    return false;
  }
  const m = findModel(model, runtime);
  if (!m || !modelsOf(runtime).some((x) => x.value === m.value)) return false;
  model = m.value;
  effort = nearestEffort(effort, m.efforts);
  const was = currentSel();
  const rawTier = serviceTier === undefined ? was.serviceTier : serviceTier;
  const tierInfo = rawTier ? resolveTierFor(m, rawTier) : null;
  const rt = runtimeInfo(runtime);
  const standard = rt?.features?.standard !== false; // may become what new chats start with
  const moved = runtime !== currentRuntime();
  const sel = { runtime, model, effort: effort || null, serviceTier: tierInfo?.id || null };
  // Another model may have other sizes: the server checks a chat's limit, a draft asks itself.
  const recheck = contextLimit === undefined && was.contextLimit && (moved || was.model !== model);
  const limit = recheck ? null : contextLimit === undefined ? was.contextLimit : contextLimit;

  // The change is this chat's (or the new-chat page's), and stays so when another one is open by the time it is answered.
  const chat = state.conv;
  const shown = () => (chat ? state.conv?.id === chat.id : !state.conv);
  const changes = chat ? [
    writeAhead(chat, 'settings', { provider: rt?.provider, account: rt?.account ?? null, ...machineOf(rt), model, effort: sel.effort, serviceTier: sel.serviceTier, contextLimit: limit }),
  ] : [
    writeAhead(state, 'draftSel', { ...sel, contextLimit: limit }),
    ...(standard ? [
      writeAhead(state, 'prefs', { ...state.prefs, model, effort: sel.effort, serviceTier: sel.serviceTier }),
      writeAhead(state, 'defaultRuntime', runtime),
    ] : []),
  ];
  updateModelChrome();
  let gone = false;
  try {
    if (chat) {
      saves += 1;
      const mine = saves;
      const res = await h.api(`/api/conversations/${chat.id}`, { method: 'PATCH', body: { settings: { ...sel, contextLimit } } });
      const saved = res?.conversation?.settings;
      changes[0].taken(saved);
      // The chat may have been loaded again meanwhile, from before this was saved.
      if (saved && mine === saves && shown()) state.conv.settings = saved;
      gone = recheck && !saved?.contextLimit;
      if (res?.contextMeter !== undefined && shown()) {
        state.conv.contextMeter = res.contextMeter;
        setContextMeter(res.contextMeter);
      }
    } else {
      if (contextLimit === undefined && standard) await h.api('/api/prefs', { method: 'PUT', body: sel });
      for (const c of changes) c.taken();
      if (contextLimit === undefined) renderAccountTrigger();
      if (recheck) {
        const kept = await h.keepLimit(was.contextLimit, sel);
        gone = !kept;
        if (kept && state.draftSel?.model === model && state.draftSel.runtime === runtime) state.draftSel.contextLimit = kept;
      }
    }
    if (!shown()) return true;
    const name = m.value === 'default' ? '默认模型' : m.displayName;
    h.announce(`已选择 ${moved ? `${rt?.name} · ` : ''}${name}${sel.effort ? `，${EFFORT_LABEL[sel.effort] || sel.effort}强度` : ''}${tierInfo ? `，${tierInfo.name} 模式` : ''}`);
    if (gone) h.toast(`${m.displayName} 没有刚才那一档上下文额度，已恢复模型默认`);
    else if (moved && chat) h.toast(`这个对话改用 ${rt?.name}，从下一条回复开始；其他对话与默认设置不变`);
    else if (h.isLive()) h.toast(`${name}${tierInfo ? ` ⚡ ${tierInfo.name}` : ''}将用于下一条回复`);
    return true;
  } catch (err) {
    const undone = changes.filter((c) => c.undo()).length > 0;
    updateModelChrome();
    if (err.status === 401) return false;
    if (!shown()) h.toast(`${chat ? `「${chat.title || '刚才的对话'}」` : '新对话'}的模型选择没有保存：${err.message}`);
    else if (undone) h.toast(`保存失败：${err.message}`); // else a newer choice, or a message sent with this one, has taken its place
    return false;
  }
}

export function setRuntime(id) {
  const rt = runtimeInfo(id);
  if (!rt || id === currentRuntime()) return;
  const pick = (id === h.state.defaultRuntime ? h.state.prefs : null) || rt.defaultModel || {};
  const m = rt.models.find((x) => x.value === pick.model) || rt.models.find((x) => x.value === rt.defaultModel?.model) || rt.models[0];
  if (!m) { h.toast(`${rt.name} 还没有可用的模型列表`); return; }
  setSelection(m.value, pick.effort || null, id, pick.serviceTier || null);
}

/** Handles `/fast [on|off|status]` natively against the active model's declared serviceTiers. */
export async function toggleFastMode(arg = '') {
  const sel = currentSel();
  const fastTier = resolveTierFor(sel.info, 'fast') || sel.info?.serviceTiers?.[0] || null;
  if (!fastTier) {
    h.toast(`${sel.info?.displayName || '当前模型'} 不支持 Fast 快速模式`);
    return false;
  }
  const cmd = String(arg || '').trim().toLowerCase();
  if (cmd === 'status') {
    h.toast(sel.tierInfo ? `当前速度档位：⚡ ${sel.tierInfo.name}` : '当前速度档位：标准');
    return true;
  }
  let target;
  if (!cmd) target = sel.serviceTier ? null : fastTier.id;
  else if (['on', '1', 'true', 'fast', 'priority'].includes(cmd)) target = fastTier.id;
  else if (['off', '0', 'false', 'standard', 'default', 'normal'].includes(cmd)) target = null;
  else {
    const matched = resolveTierFor(sel.info, cmd);
    if (!matched) {
      h.toast(`用法：/fast [on|off|status]`);
      return false;
    }
    target = matched.id;
  }
  await setSelection(sel.model, sel.effort, sel.runtime, target);
  if (!h.isLive()) h.toast(target ? `已开启 ⚡ ${fastTier.name} 模式` : '已切回标准速度');
  return true;
}

export function handleFastCommand(text) {
  const m = String(text || '').trim().match(/^\/fast(?:\s+([\s\S]*))?$/i);
  if (!m) return false;
  toggleFastMode(m[1] || '');
  return true;
}

let closePopsRef = null;
export function bindModelPickerEvents({ openModelPop, closePops, positionPop, narrow, onModelsRefreshed }) {
  closePopsRef = closePops;
  const { ui } = h;
  ui.modelBtn.addEventListener('click', () => (ui.modelPop.hidden ? openModelPop() : closePops()));
  ui.modelPop.addEventListener('click', (e) => {
    const rtOpt = e.target.closest('[data-runtime]');
    if (rtOpt) {
      if (!rtOpt.disabled) setRuntime(rtOpt.dataset.runtime);
      renderModelPop();
      refocus(rtOpt.dataset);
      return;
    }
    const opt = e.target.closest('.model-opt');
    if (opt) {
      const sel = currentSel();
      setSelection(opt.dataset.model, sel.effort);
      renderModelPop();
      refocus(opt.dataset);
      return;
    }
    const eff = e.target.closest('#effort-seg button');
    if (eff && !eff.disabled) {
      setSelection(currentSel().model, eff.dataset.effort || null);
      renderModelPop();
      refocus(eff.dataset);
      return;
    }
    const tier = e.target.closest('#tier-seg button');
    if (tier && !tier.disabled) {
      const sel = currentSel();
      setSelection(sel.model, sel.effort, sel.runtime, tier.dataset.tier || null);
      renderModelPop();
      refocus(tier.dataset);
    }
  });
  ui.modelPop.addEventListener('keydown', (e) => {
    if (!['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    const group = e.target.closest('[role="radiogroup"]');
    if (!group) return;
    const items = [...group.querySelectorAll('button:not(:disabled):not(.model-opt-edit)')];
    const i = items.indexOf(e.target);
    if (i < 0) return;
    e.preventDefault();
    const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : -1;
    items[(i + step + items.length) % items.length].focus();
  });
  ui.modelMore.addEventListener('click', () => {
    const open = ui.modelListMore.hidden;
    ui.modelListMore.hidden = !open;
    ui.modelMore.setAttribute('aria-expanded', String(open));
    if (!narrow.matches) positionPop(ui.modelPop, ui.modelBtn);
  });
  ui.modelRefresh.addEventListener('click', async () => {
    ui.modelRefresh.disabled = true;
    ui.modelRefresh.textContent = '刷新中…';
    try {
      const data = await h.api('/api/models/refresh', { method: 'POST', body: { runtime: currentRuntime() || undefined } });
      applyModels(data);
      updateModelChrome();
      onModelsRefreshed?.();
      h.toast('模型列表已更新');
    } catch (err) {
      if (err.status !== 401) h.toast(err.message);
    } finally {
      ui.modelRefresh.disabled = false;
      ui.modelRefresh.textContent = '刷新列表';
    }
  });
}
