import { fail, textSkill } from './extension-catalog.js';
import { recoveryOptions, verifyTool } from './tool-recovery.js';

export async function extensionAction({ extensions, runtimeList, projects }, path, method, body) {
  const routes = runtimeList().filter(r => !r.agent);
  const runtime = body.runtime ? routes.find(r => r.id === body.runtime) : routes[0];
  const project = body.projectId ? projects.get(body.projectId) : null;
  const source = body.sourceRuntime ? routes.find(r => r.id === body.sourceRuntime) : null;
  if (!runtime || (body.projectId && !project)) fail('目标账号或工作空间不可用，请刷新', 404);
  const target = { runtime, project, source };
  switch (method + ' ' + path) {
    case 'POST /api/extensions/recover': return recoveryOptions(extensions, routes, target, body.name);
    case 'POST /api/extensions/verify-tool': return verifyTool(extensions, target, body);
    case 'GET /api/extensions':
    case 'POST /api/extensions/inspect':
      return extensions.discover(target);
    case 'PUT /api/extensions/toggle':
      return extensions.setEnabled(body.id, body.enabled, target);
    case 'POST /api/extensions/package':
      return textSkill(body.skill);
    case 'POST /api/extensions/preview': {
      const { entry, action, revision, problem, spec } = await extensions.preview(target, body);
      return { action, revision, problem, name: entry.name, version: entry.version, kind: entry.kind,
        changes: entry.kind === 'skill' ? '仅添加工作空间只读查询，不运行脚本'
          : spec?.command ? '下次启动 Codex 将运行 ' + spec.command + '（无参数），可访问本机文件'
            : '下次启动 Codex 将连接来源中的 HTTPS 服务，可能发送工具调用数据' };
    }
    case 'POST /api/extensions/apply': return extensions.apply(target, body);
    case 'POST /api/extensions/remove': return extensions.uninstall(target, body);
    default: fail('扩展接口不存在', 404);
  }
}
