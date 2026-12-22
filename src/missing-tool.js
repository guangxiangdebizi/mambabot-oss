// How a Codex reply says which service it lacks. Codex itself reports nothing of the kind (its
// protocol has only a free-text error, and a tool that is not there cannot be called), so the AI
// names the service and MambaBot decides: the entry to add it appears in the reply only when the
// workspace really does not have that service and one of the owner's own configurations has it in a
// form that can be taken over (tool-recovery.js). Without such a service the tool is not offered.
import { randomUUID } from 'node:crypto';
import { safeName } from './extension-catalog.js';
import { recoveryOptions } from './tool-recovery.js';

export const MISSING_TOOL = 'report_missing_service';
const MAX_SERVICES = 20;

export class MissingTools {
  constructor({ registry, runtimeList, projects, runs }) {
    Object.assign(this, { registry, runtimeList, projects, runs });
    this.offers = new Map(); // run id → promise of service names
  }

  /** The reply's own Codex and workspace, or null where nothing can be added. */
  targetOf(runId) {
    const run = [...this.runs.active.values()].find((r) => r.id === runId);
    if (!run || run.finished || run.remote || run.backend?.key !== 'codex') return null;
    const project = run.conv.projectId ? this.projects.get(run.conv.projectId) : null;
    const routes = this.runtimeList();
    const runtime = routes.find((r) => r.provider === 'codex' && !r.machine && (r.account ?? null) === (run.account ?? null));
    return project && !project.remote && runtime ? { run, routes, target: { project, runtime } } : null;
  }

  async look(at) {
    const names = new Set();
    for (const source of at.routes.filter((r) => r.provider === 'claude' && !r.machine)) {
      const { mcpServers } = await this.registry.discover({ runtime: source });
      for (const s of mcpServers) if (!s.builtin && safeName(s.name)) names.add(s.name);
    }
    const out = [];
    for (const name of [...names].slice(0, MAX_SERVICES)) {
      if ((await recoveryOptions(this.registry, at.routes, at.target, name)).state === 'review') out.push(name);
    }
    return out;
  }

  offered(runId) {
    if (!this.offers.has(runId)) {
      const at = this.targetOf(runId);
      this.offers.set(runId, at ? this.look(at).catch(() => []) : Promise.resolve([]));
    }
    return this.offers.get(runId);
  }

  async toolsFor(runId) {
    const names = await this.offered(runId);
    return names.length ? [{
      name: MISSING_TOOL,
      description: '当前任务必须用到下列服务之一、而你没有它的工具时调用，网页会在这条回复里给所有者一个核对后补齐的入口。已经能完成的任务、没有权限、断网、文件损坏或其他报错都不要用它，直接说明实际原因。它不会安装任何东西。',
      inputSchema: {
        type: 'object', required: ['service'], additionalProperties: false,
        properties: {
          service: { type: 'string', enum: names, description: '缺少的服务' },
          tool: { type: 'string', description: '可选：要用的工具名，知道确切名称时才填' },
        },
      },
    }] : [];
  }

  async call(runId, { service, tool } = {}) {
    const at = this.targetOf(runId);
    if (!at || !(await this.offered(runId)).includes(service)) throw new Error('这里没有这个服务可以补齐，请直接告诉所有者缺什么');
    const { state } = await recoveryOptions(this.registry, at.routes, at.target, service);
    if (state !== 'review') throw new Error(state === 'configured' ? '这个工作空间已经配置了它，不是缺少。请按实际报错说明原因' : '来源已经变化，暂时不能补齐');
    const { run, target } = at;
    if (!run.msg.parts.some((p) => p.extension?.missing && p.extension.name === service)) {
      run.translator.pushPart({
        type: 'tool', id: `missing-${randomUUID()}`, name: 'missingService', summary: service, state: 'error',
        extension: { name: service, projectId: target.project.id, runtime: target.runtime.id, result: 'error', missing: safeName(tool) ? tool : true },
      });
    }
    return { shown: true, next: '已显示补齐入口。先做完不依赖它的部分，说明还差什么，然后结束回复；补齐后所有者会回到这里继续。' };
  }

  forget(runId) { this.offers.delete(runId); }
}
