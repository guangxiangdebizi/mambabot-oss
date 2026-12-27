import { createHash } from 'node:crypto';
import { idOfRuntime, isAgent } from './runtimes.js';

const tool = {
  name: 'dispatch_project_chat',
  description: '仅在所有者要求并在项目设置授权后使用。在本项目新建普通对话并派活，每项单独调用。用同一 requestId 重试同一项，勿重复开窗。用 read_conversation 读进度和成果。向自己创建的对话追加时传 id 和新的 requestId。排队时先结束当前回复让出名额。',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['requestId'],
    properties: {
      requestId: { type: 'string', description: '本次派活唯一标识，原样重试保持不变，修改任务或模型请换新标识' },
      title: { type: 'string', description: '新对话标题，1–80 字' },
      message: { type: 'string', description: '首条消息或追加任务；仅开窗时可省略' },
      id: { type: 'string', description: '追加任务的原对话 ID，新建时不填' },
      runtime: { type: 'string', description: 'AI 服务及账号 ID，默认沿用项目或当前对话' },
      model: { type: 'string' }, effort: { type: 'string' },
    },
  },
};

const digest = (values) => createHash('sha256').update(JSON.stringify(values)).digest('hex');

export function projectDispatch({ store, runs, projects, projectConfig, runtimeOf, resolveRuntime, queue, create, send }) {
  const pending = new Map();
  const caller = (runId) => [...runs.active.values()].find((r) => r.id === runId);
  const eligible = (r) => r?.msg?.projectId && !r.msg.delegatedBy && !r.msg.scheduledTaskId && !r.scheduledTaskId;
  function allowed(conv, sourceId, projectId) {
    const project = projects.get(projectId);
    const source = store.get(sourceId);
    return project && !project.archived && source && !source.archived && source.projectId === projectId
      && projectConfig.canDispatch(projectId)
      && (!conv || (conv.projectId === projectId && conv.cwd === project.dir && !conv.archived
        && conv.dispatchedBy === sourceId && conv.id !== sourceId));
  }
  function state(conv) {
    const leaf = conv.messages.find((m) => m.id === conv.leafId);
    const job = conv.pendingSend;
    const status = job ? (job.error ? 'failed' : 'queued') : runs.isRunning(conv.id) ? 'running'
      : !leaf ? 'created' : leaf.status === 'done' ? 'completed' : 'failed';
    return { id: conv.id, link: '/#' + conv.id, title: conv.title, status,
      ...(status === 'failed' ? { error: job?.error || leaf?.error || leaf?.status } : {}) };
  }
  async function call(args, runId) {
    const run = caller(runId);
    const sourceId = run?.conv.id;
    const projectId = run?.msg.projectId;
    if (!eligible(run)) throw new Error('请从项目内的普通对话派活');
    await projectConfig.get(projectId);
    if (caller(runId) !== run || !allowed(null, sourceId, projectId)) throw new Error('需要所有者在当前项目设置中开启「允许 AI 在本项目新建对话并派活」');
    const { requestId, id, title, message, runtime, model, effort } = args;
    if (typeof requestId !== 'string' || !requestId.trim() || Object.keys(args).some((k) => !Object.hasOwn(tool.inputSchema.properties, k) || typeof args[k] !== 'string')) throw new Error('需要 requestId 和有效的派活参数');
    const name = title?.replace(/\s+/g, ' ').trim();
    if (id ? (!message?.trim() || title) : (!name || name.length > 80)) throw new Error('新对话需要 1–80 字标题，追加任务需要原对话 ID 和消息');
    // Keep the lookup key stable across upgrades. Compare the caller's input, never today's
    // project defaults, the title the owner may have edited, or the runtime that finally ran.
    const key = digest([projectId, sourceId, id || '', requestId]);
    const text = message?.trim() || '';
    const dispatchDigest = digest([name || '', text, runtime || '', model || '', effort || '']);
    const conflict = (targetId) => new Error(`requestId 冲突：已用于不同的派活参数${targetId ? '（/#' + targetId + '）' : ''}。请核对原任务，新任务请换用新的 requestId`);
    const guard = (c) => {
      if (!c || !allowed(c, sourceId, projectId)) throw new Error('只能跟进当前项目中由本对话派出的任务');
      return c;
    };
    const execute = async () => {
      const existing = store.list().find((c) => c.dispatchedBy === sourceId &&
        (c.dispatchKey === key || c.pendingSend?.clientId === key || c.messages.some((m) => m.clientId === key)));
      if (existing) {
        const prior = guard(store.get(existing.id));
        const job = prior.pendingSend;
        const queued = job?.clientId === key;
        const saved = queued ? job.body : prior.messages.find((m) => m.clientId === key);
        const original = prior.dispatchKey === key ? prior.dispatchDigest : saved?.dispatchDigest;
        if (!original) {
          // Pre-upgrade entries still deduplicate. Their resolved settings cannot prove the
          // original options, so never restart a failed job on the strength of its ID alone.
          const oldText = queued ? saved?.text : saved?.parts?.find((p) => p.type === 'text')?.text;
          if (oldText !== undefined && oldText !== text) throw conflict(prior.id);
          if (queued && job.error) throw new Error(`旧版派活缺少原始参数，未重新排队。请先核对原任务 /#${prior.id}`);
          return { id: prior.id, warning: '旧版派活无法核对全部原始参数，仅返回原对话状态，未再次派活' };
        }
        if (original !== dispatchDigest) throw conflict(prior.id);
        if (queued && job.error && job.sourceId === sourceId && job.leafId === prior.leafId) {
          await queue.put(prior, { ...job, error: null, at: new Date().toISOString() });
        }
        return { id: prior.id };
      }
      const target = id ? guard(store.get(id)) : null;
      const defaults = await projectConfig.get(projectId);
      const base = target || run.conv;
      const service = runtime || (!target && defaults.defaultRuntime) || idOfRuntime(runtimeOf(base));
      const rt = resolveRuntime(service);
      if (!rt || isAgent(rt)) throw new Error('请选择可用的内置 AI 服务或账号');
      const match = service === idOfRuntime(runtimeOf(base));
      const selection = { runtime: service, model: model || (!target && defaults.defaultModel) || (match ? base.settings?.model : undefined),
        effort: effort || (!target && defaults.defaultEffort) || (match && !model ? base.settings?.effort : undefined), enqueue: true };
      if (caller(runId) !== run || !allowed(target, sourceId, projectId)) throw new Error('项目或授权已变更');
      if (target) {
        await send(target, { ...selection, dispatchDigest, text: message, parentId: target.leafId }, key, sourceId);
        return { id: target.id };
      }
      const result = await create({ ...selection, projectId, message: message ? { text: message } : null }, key, { title: name, sourceId, dispatchDigest });
      return { id: result.conversation.id };
    };
    let active = pending.get(key);
    if (active) {
      if (active.dispatchDigest !== dispatchDigest) throw conflict();
    } else {
      active = { dispatchDigest, result: execute().finally(() => pending.delete(key)) };
      pending.set(key, active);
    }
    const { id: childId, warning } = await active.result;
    const result = state(guard(store.get(childId)));
    if (warning) result.warning = warning;
    return result;
  }
  return { name: tool.name, call, allowed, toolsFor: (runId) => eligible(caller(runId)) ? [tool] : [] };
}
