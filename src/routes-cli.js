// HTTP routes for each AI CLI's own settings (cli-settings.js) and one-tap install of the CLIs
// that are missing here or on a connected computer (cli-install.js), and the context sizes a model
// can be given (context-limits.js). Also hands the settings to the replies (runner, Codex threads)
// and to the AI's assistant-tasks tools.
import { CliInstaller } from './cli-install.js';
import { CliSettings } from './cli-settings.js';
import { HttpError, readBody, sendJson } from './http.js';
import { catalogKey, idOfRuntime } from './runtimes.js';

export const CLI_PATH = /^\/api\/cli(\/|$)/;

const TOOL_RE = /^\/api\/cli\/settings\/(claude|codex|agy)$/;

export async function createCliRoutes({ cfg, log, rt, clis, catalog, runs, taskMcp, limits, events = null }) {
  // Codex's reasoning levels are per model: the picker's list is the choice.
  const codexEfforts = () => {
    const e = [...new Set(catalog.modelsFor('codex').flatMap((m) => m.efforts || []))];
    return e.length ? { type: 'enum', enum: e } : {};
  };
  const agyEfforts = () => {
    const e = [...new Set(catalog.modelsFor('gemini').flatMap((m) => m.efforts || []))];
    return e.length ? { type: 'enum', enum: e } : {};
  };
  const settings = await new CliSettings({
    cfg, log,
    hints: {
      'codex:model_reasoning_effort': codexEfforts, 'agy:@defaultEffort': agyEfforts,
      'claude:language': () => ({ description: '用什么语言回复请在「AI 服务与记忆 › 回复语言」里设置，对所有 AI 都生效。这一项是 Claude Code 自己的，两处不一致时说明会互相矛盾。' }),
    },
  }).load();
  catalog.agyDefaultEffort = () => settings.agyDefaultEffort();
  settings.onChange = (tool) => { if (tool === 'agy') events?.emit('models', { tool }); };
  const installer = new CliInstaller({ cfg, log, clis, rt });
  runs.cliSettings = settings;
  taskMcp.cliSettings = settings;
  limits.cliSettings = settings;
  const fail = (err) => { throw err instanceof HttpError ? err : new HttpError(err.status || 502, err.message); };

  async function api(req, res, url, method) {
    const path = url.pathname;
    if (path === '/api/cli/recovery' && method === 'GET') return sendJson(res, 200, { items: clis.recoveryOptions() });
    if (path === '/api/cli/recovery' && method === 'POST') {
      const body = await readBody(req);
      try { return sendJson(res, 200, { items: await clis.recover(body) }); } catch (err) { return fail(err); }
    }
    if (path === '/api/cli/settings' && method === 'GET') {
      // For the context ring and the service rows: which CLIs have settings, and 「压缩时机」.
      return sendJson(res, 200, { compact: await settings.compactSummary() });
    }
    if (path === '/api/cli/context-limits' && method === 'GET') {
      const id = url.searchParams.get('runtime');
      const on = id ? rt.resolveRuntime(id) : rt.defaultRuntime();
      const model = on && catalog.find(url.searchParams.get('model') || '', catalogKey(on))?.value;
      if (!model) throw new HttpError(400, '没有这个 AI 服务或模型');
      try {
        return sendJson(res, 200, { runtime: idOfRuntime(on), model, ...await limits.of(on, model), autoCompactOff: limits.autoCompactOff(on) });
      } catch (err) { return fail(err); }
    }
    const m = path.match(TOOL_RE);
    if (m && method === 'GET') {
      try { return sendJson(res, 200, await settings.view(m[1], { search: url.searchParams.get('q') || '' })); } catch (err) { return fail(err); }
    }
    if (m && method === 'PUT') {
      const body = await readBody(req);
      if (typeof body.key !== 'string' || !body.key) throw new HttpError(400, '缺少设置名');
      try {
        const changed = await settings.set(m[1], body.key, body.value ?? null);
        return sendJson(res, 200, { changed, view: await settings.view(m[1]) });
      } catch (err) { return fail(err); }
    }
    if (path === '/api/cli/install' && method === 'GET') return sendJson(res, 200, { items: await installer.list() });
    if (path === '/api/cli/install' && method === 'POST') {
      const body = await readBody(req);
      try { return sendJson(res, 200, { item: installer.start(body.id) }); } catch (err) { return fail(err); }
    }
    throw new HttpError(404, '接口不存在');
  }

  return { api, settings, installer };
}
