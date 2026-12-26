import { HttpError } from './http.js';
import { catalogKey, idOfRuntime, isAgent, machineField, parseRuntime } from './runtimes.js';
import { resolveServiceTier } from './vendor-caps.js';

/** Never something else in its place: what was meant for one agent is nobody else's to have. */
export const AGENT_GONE = '这个外部智能体已移除，消息没有发出去。请先换一个 AI 服务';

/** Model selection is shared. Only starting an interactive turn can also choose a fallback. */
export function createChatSelection({ runtimeOf, resolveRuntime, serviceOf, defaultSel, catalog, remoteSvcs, failover, limits = null }) {
  function selection(body, conv) {
    const own = runtimeOf(conv);
    let rt = own;
    if (typeof body.runtime === 'string' && body.runtime) {
      rt = resolveRuntime(body.runtime);
      if (!rt && isAgent(parseRuntime(body.runtime))) throw new HttpError(409, AGENT_GONE);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    }
    if (!rt || !resolveRuntime(idOfRuntime(rt))) throw new HttpError(409, isAgent(rt) ? AGENT_GONE : '当前对话绑定的 AI 服务或账号已停用');
    const key = catalogKey(rt);
    const svc = serviceOf(key);
    const usable = svc?.availability.state === 'ready' || svc?.availability.waitable || (!rt.machine && svc?.availability.state === 'unknown');
    if (svc && !usable) throw new HttpError(409, svc.availability.message || 'AI 服务暂不可用', { unavailable: true });
    const same = rt.provider === own.provider && (rt.account || null) === (own.account || null) && (rt.machine || null) === (own.machine || null);
    const fallback = defaultSel(key);
    const explicit = typeof body.model === 'string' && body.model;
    let model = explicit || (same && conv.settings?.model) || fallback.model;
    if (!explicit && !catalog.find(model, key)) model = fallback.model;
    const explicitEffort = typeof body.effort === 'string' && body.effort ? body.effort : '';
    let m;
    try {
      m = catalog.validate(model, null, key);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    // A legacy flat variant ID (e.g. `gemini-4-carbon-high`) resolves to its base model + effort.
    model = m.value;
    // Without a word about it the chat goes on with its own, 默认 (null: the engine decides) included;
    // only one that has none yet starts from the preference. An explicit null asks for 默认.
    const kept = same && conv.settings?.effort !== undefined ? conv.settings.effort : fallback.effort;
    let effort = explicitEffort || m.inferredEffort || (body.effort === null ? '' : kept || '');
    if (effort && !m.efforts.includes(effort)) {
      if (explicitEffort) throw new HttpError(400, `${m.displayName} 不支持这个推理强度`);
      effort = '';
    }
    let serviceTier = null;
    if (body.serviceTier !== undefined) {
      const explicitTier = typeof body.serviceTier === 'string' && body.serviceTier ? body.serviceTier : '';
      if (explicitTier) {
        const tier = resolveServiceTier(m, explicitTier);
        if (!tier) throw new HttpError(400, `${m.displayName} 不支持这个速度档位`);
        serviceTier = tier.id;
      }
    } else {
      const inherited = (same && conv.settings?.serviceTier) || fallback.serviceTier || '';
      serviceTier = inherited ? (resolveServiceTier(m, inherited)?.id || null) : null;
    }
    // The chat's context limit was checked for this runtime and model; any other needs withLimit().
    const contextLimit = same && model === conv.settings?.model ? conv.settings.contextLimit || null : null;
    return { model, effort, ...(serviceTier ? { serviceTier } : {}), ...(contextLimit ? { contextLimit } : {}), provider: rt.provider, account: rt.account, ...machineField(rt) };
  }

  /** Gives a selection its context limit: the one asked for, or the chat's own if this model has it too. */
  async function withLimit(sel, asked, conv) {
    const own = conv?.settings?.contextLimit || null;
    const wanted = asked === undefined ? own : asked;
    if (!limits || (wanted || null) === (sel.contextLimit || null)) return sel;
    const { contextLimit, ...rest } = sel;
    const st = conv?.settings;
    const checked = wanted && wanted === own && sel.model === st.model && idOfRuntime(sel) === idOfRuntime(st);
    if (checked) return { ...rest, contextLimit: own };
    // The page sends the chat's limit along with every message: only a new one is refused aloud.
    const kept = await limits.check(wanted, sel, sel.model, { strict: Boolean(asked) && asked !== own })
      .catch((err) => { throw new HttpError(err.status, err.message); });
    return kept ? { ...rest, contextLimit: kept } : rest;
  }

  async function validateSettingsPatch(patch, rt, conv = null) {
    const key = catalogKey(rt);
    const model = String(patch.model || '') || defaultSel(key).model;
    const effort = patch.effort ? String(patch.effort) : null;
    const rawTier = patch.serviceTier ? String(patch.serviceTier) : null;
    let m;
    try { m = catalog.validate(model, effort, key, rawTier); } catch (err) { throw new HttpError(400, err.message); }
    const serviceTier = rawTier ? resolveServiceTier(m, rawTier)?.id || null : null;
    return withLimit({ provider: rt.provider, account: rt.account, ...machineField(rt), model: m.value, effort: effort || m.inferredEffort || null, ...(serviceTier ? { serviceTier } : {}) }, patch.contextLimit, conv);
  }

  // Chat, scheduled tasks and failover can all arrive before the first model probe finishes.
  async function ensureRemote(rt) {
    if (!rt) return;
    const key = catalogKey(rt);
    if (rt.machine) return remoteSvcs.ensure(key);
    const pending = rt.provider === 'claude' ? catalog.probing : serviceOf(key)?.probing;
    if (pending && !catalog.modelsFor(key).length) await pending.catch(() => {});
  }

  async function chatSelection(body, conv, allowMove) {
    const wanted = body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv);
    if (wanted?.provider === 'claude' && !wanted.machine && body.model && catalog.probing && !catalog.find(body.model, 'claude')) {
      await catalog.probing.catch(() => {});
    }
    try {
      return { sel: await withLimit(selection(body, conv), body.contextLimit, conv) };
    } catch (err) {
      if (!allowMove || err.status !== 409 || !failover) throw err;
      const from = body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv);
      const chosen = from && await failover.beforeChat(from, async (candidate) => {
        await ensureRemote(candidate.rt);
        // No effort in the chain: the one that goes with that service's default.
        return selection({ runtime: candidate.id, model: candidate.model, effort: candidate.effort || undefined }, conv);
      });
      if (!chosen) throw err;
      return chosen.sel ? { ...chosen, sel: await withLimit(chosen.sel, undefined, conv) } : chosen;
    }
  }

  return { selection, chatSelection, ensureRemote, validateSettingsPatch };
}
