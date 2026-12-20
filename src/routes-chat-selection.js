import { HttpError } from './http.js';
import { catalogKey, idOfRuntime, machineField } from './runtimes.js';
import { resolveServiceTier } from './vendor-caps.js';

/** Model selection is shared. Only starting an interactive turn can also choose a fallback. */
export function createChatSelection({ runtimeOf, resolveRuntime, serviceOf, defaultSel, catalog, remoteSvcs, failover }) {
  function selection(body, conv) {
    const own = runtimeOf(conv);
    let rt = own;
    if (typeof body.runtime === 'string' && body.runtime) {
      rt = resolveRuntime(body.runtime);
      if (!rt) throw new HttpError(400, '没有这个 AI 服务或账号');
    }
    if (!rt || !resolveRuntime(idOfRuntime(rt))) throw new HttpError(409, '当前对话绑定的 AI 服务或账号已停用');
    const key = catalogKey(rt);
    const svc = serviceOf(key);
    const usable = svc?.availability.state === 'ready' || (!rt.machine && svc?.availability.state === 'unknown');
    if (svc && !usable) throw new HttpError(409, svc.availability.message || 'AI 服务暂不可用');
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
    let effort = explicitEffort || m.inferredEffort || ((same && conv.settings?.effort) || fallback.effort || '');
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
    return { model, effort, ...(serviceTier ? { serviceTier } : {}), provider: rt.provider, account: rt.account, ...machineField(rt) };
  }

  function validateSettingsPatch(patch, rt) {
    const key = catalogKey(rt);
    const model = String(patch.model || '') || defaultSel(key).model;
    const effort = patch.effort ? String(patch.effort) : null;
    const rawTier = patch.serviceTier ? String(patch.serviceTier) : null;
    let m;
    try { m = catalog.validate(model, effort, key, rawTier); } catch (err) { throw new HttpError(400, err.message); }
    const serviceTier = rawTier ? resolveServiceTier(m, rawTier)?.id || null : null;
    return { provider: rt.provider, account: rt.account, ...machineField(rt), model: m.value, effort: effort || m.inferredEffort || null, ...(serviceTier ? { serviceTier } : {}) };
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
      return { sel: selection(body, conv) };
    } catch (err) {
      if (!allowMove || err.status !== 409 || !failover) throw err;
      const from = body.runtime ? resolveRuntime(body.runtime) : runtimeOf(conv);
      const chosen = from && await failover.beforeChat(from, async (candidate) => {
        await ensureRemote(candidate.rt);
        return selection({ runtime: candidate.id, model: candidate.model, effort: candidate.effort }, conv);
      });
      if (!chosen) throw err;
      return chosen;
    }
  }

  return { selection, chatSelection, ensureRemote, validateSettingsPatch };
}
