import { CodexClient } from './codex.js';
import { safeName, fail, roots } from './extension-catalog.js';

export async function recoveryOptions(registry, routes, target, name) {
  if (!safeName(name) || target.runtime.provider !== 'codex' || target.runtime.machine || !target.runtime.available ||
      !target.project || target.project.remote) return { state: 'unsupported' };
  const local = await registry.discover(target);
  if (local.mcpServers.some(s => s.name === name && s.source !== '调用记录')) return { state: 'configured' };
  const options = [];
  for (const source of routes.filter(rt => rt.provider === 'claude' && !rt.machine)) {
    const catalog = await registry.discover({ runtime: source });
    for (const server of catalog.mcpServers.filter(s => !s.builtin && s.name === name)) {
      const candidate = { sourceRuntime: source.id, name, source: server.source };
      const { action, entry, revision, problem, spec } = await registry.preview({ ...target, source }, candidate);
      if (!problem && action === 'add') options.push({ ...candidate, revision, version: entry.version,
        label: source.name, access: spec.command ? '运行 ' + spec.command + '，可访问本机文件，无法强制只读或限制目录'
          : '连接 ' + new URL(spec.url).origin + '，工具调用数据可能发往该服务' });
    }
  }
  return { state: options.length ? 'review' : 'none', project: target.project.name, options };
}

export async function verifyTool(registry, { runtime, project }, body) {
  if (runtime.provider !== 'codex' || runtime.machine || !runtime.available || !project?.dir || project.remote || !safeName(body.name)
      || (body.tool && !safeName(body.tool)) || body.confirm !== true) fail('请核对本机 Codex、工具与工作空间');
  const plan = await registry.codexPlan(project, undefined, runtime.account ?? null);
  if (!Object.hasOwn(plan.additions, body.name)) fail('工作空间已变化，请重新检查', 409);
  const client = new CodexClient(registry.cfg, { cwd: project.dir, codexHome: roots(registry.cfg, runtime).codex, extensionPlan: plan });
  try {
    await client.open();
    await registry.verify(client, project.dir, plan);
    const { data } = await client.request('mcpServerStatus/list', {}, 10000);
    const server = data?.find(s => s.name === body.name);
    const tools = Object.keys(server?.tools || {});
    return { verified: registry.state === plan.current && (body.tool ? tools.includes(body.tool) : tools.length > 0) };
  } finally { await client.close(); }
}
