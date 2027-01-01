import { createHash } from 'node:crypto';
import { catalogKey, idOfRuntime } from './runtimes.js';

// A profile path can be reused after signing in to another ChatGPT workspace.
// Pin both the profile and the workspace; the binding is private to the scheduler.
export const poolIdentity = (who) => typeof who === 'string' && who.trim()
  ? createHash('sha256').update(who).digest('hex') : null;
export const publicTask = ({ poolIdentities, ...task }) => task;
export const canPoolService = (svc) => Boolean(svc?.authState === 'ready' && !svc.custom && !svc.remote
  && typeof svc.chatgptAccountId === 'string' && svc.chatgptAccountId.trim()
  && typeof svc.who === 'string' && svc.who.trim());

const localCodex = (rt) => rt?.provider === 'codex' && !rt.machine;

function resolveMember(id, task, scheduler) {
  if (!localCodex(task) || task.fallback) throw new Error('账号池只适用于服务器上的 Codex，不能同时设置后备服务');
  if (!task.model || typeof task.model !== 'string') throw new Error('使用账号池时请明确选择模型');
  const rt = typeof id === 'string' && scheduler.resolveRuntime?.(id);
  if (!localCodex(rt) || idOfRuntime(rt) !== id) throw new Error('账号池只接受服务器上已配置的 Codex 账号，请重新选择');
  const key = catalogKey(rt);
  const svc = scheduler.serviceOf?.(key);
  if (!canPoolService(svc) || (svc.accountId ?? null) !== (rt.account ?? null)) {
    throw new Error('账号池需要已登录且能识别工作空间的 ChatGPT 订阅账号');
  }
  const model = scheduler.validateModel?.(task.model, task.effort, key);
  if (model?.value !== task.model || !Array.isArray(model.efforts)) throw new Error('账号池中的账号必须支持所选模型');
  if (model.efforts.length ? !model.efforts.includes(task.effort) : task.effort != null) {
    throw new Error('请明确选择账号池内所有账号都支持的推理强度');
  }
  return { rt, identity: poolIdentity(svc.who) };
}

/** Recheck before each dispatch, including handoffs. Never redirect a stale member. */
export function poolMember(id, task, scheduler) {
  if (!Array.isArray(task?.accountPool) || !task.accountPool.includes(id)) return null;
  try {
    const { rt, identity } = resolveMember(id, task, scheduler);
    return identity && task.poolIdentities?.[id] === identity ? rt : null;
  } catch { return null; }
}

/** Resolve the post-edit configuration, preserving all existing bindings on partial edits. */
export function checkAccountPool(input, change, existing, scheduler) {
  if (input.accountPool === null) {
    change.accountPool = null;
    change.poolIdentities = null;
    return;
  }
  if (input.accountPool === undefined) {
    if (existing?.accountPool == null) return;
    // An unavailable profile must not prevent pausing, renaming or editing the prompt.
    if (!change.enabled && !['provider', 'model', 'effort', 'fallback'].some((k) => k in change)) return;
  }
  const ids = input.accountPool === undefined ? existing.accountPool : input.accountPool;
  if (!Array.isArray(ids) || !ids.length) throw new Error('账号池至少要选择一个账号；关闭请传 null');
  if ([input.model, input.effort].some(v => v != null && typeof v !== 'string')) throw new Error('模型和推理强度的格式不正确');
  const task = { ...existing, ...change };
  if (input.runtime != null && input.runtime !== idOfRuntime(task)) throw new Error('请选择有效的任务服务');
  const accountPool = [...new Set(ids)];
  const identities = {};
  const seen = new Set();
  for (const id of accountPool) {
    const { identity } = resolveMember(id, task, scheduler);
    if (Array.isArray(existing?.accountPool) && existing.accountPool.includes(id) && existing.poolIdentities?.[id] !== identity) {
      throw new Error('已选账号的登录身份已变化，请先移出账号池并保存，再重新选择');
    }
    if (seen.has(identity)) throw new Error('同一 ChatGPT 账号和工作空间不能重复加入账号池');
    seen.add(identity);
    identities[id] = identity;
  }
  Object.assign(change, { accountPool, poolIdentities: identities });
}
