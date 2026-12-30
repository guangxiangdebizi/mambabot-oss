import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson } from './fsutil.js';
import { MEDIA_SERVER } from './media.js';
import { FILE, TUNNEL } from './run-link.js';
import { TASK_SERVER } from './schedule.js';
import { SAFE_UI_MCP_TOOLS } from './ui-mcp.js';
import { SAFE_SNIPPET_TOOLS } from './snippets.js';
import { SAFE_RUN_TOOLS } from './task-tool-policy.js';
import { BROWSER_SERVER } from './project-browser.js';

const READONLY_TASK_TOOLS = [
  'list_scheduled_tasks', 'list_task_runs', 'list_todos', 'list_projects', 'list_workspaces',
  'get_behavior_insights', 'memory_list', 'memory_read', 'memory_search', 'memory_lint', 'memory_distill_status',
  'system_kernel_get', 'read_conversation',
];

/**
 * The MCP servers of this app that a reply's CLI may use (tasks, media, the browser), and the
 * bearer tokens that let it: handed out when the reply starts, taken back when it ends. The
 * file the CLI was given stays until then, so a reply that outlives a restart keeps its access.
 */
export class RunTools {
  constructor({ dataDir, taskMcp, mediaMcp, browser = null, projectBrowsers = null }) {
    Object.assign(this, { taskMcp, mediaMcp, browser, projectBrowsers, dir: join(dataDir, 'run-mcp') });
  }

  file(runId) {
    return this.browser ? this.browser.mcpFile(runId) : join(this.dir, `mcp-${runId}.json`);
  }

  /** @param chosen  the project's browser for this reply (project-browser.js), if it has one */
  async issue(runId, convId, chosen = null) {
    const servers = { [TASK_SERVER]: this.taskMcp.serverFor(runId), [MEDIA_SERVER]: this.mediaMcp.serverFor(runId) };
    if (chosen) servers[BROWSER_SERVER] = chosen.server;
    if (this.browser) return this.browser.mcpConfigFor(runId, convId, servers, chosen?.label);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.file(runId), JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    return this.file(runId);
  }

  /**
   * A reply on one of the owner's other computers: tasks and media, reached through the run's
   * tunnel (run-host.cjs) and taken back when it ends like any other. Claude gets a config file
   * written there (no token on a command line), Codex and Antigravity a server list.
   */
  async forRemote(runId, provider, chosen = null) {
    const via = (s) => ({ ...s, url: s.url.replace(/^http:\/\/[^/]+/, `http://${TUNNEL}`) });
    const servers = { [TASK_SERVER]: via(this.taskMcp.serverFor(runId)), [MEDIA_SERVER]: via(this.mediaMcp.serverFor(runId)) };
    if (chosen) servers[BROWSER_SERVER] = chosen.direct ? chosen.server : via(chosen.server);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(join(this.dir, `mcp-${runId}.json`), JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    if (provider === 'claude') {
      return { extraArgs: ['--mcp-config', `${FILE}${JSON.stringify({ mcpServers: servers })}`, '--allowedTools', this.allowedToolsArg()] };
    }
    return {
      mcpServers: Object.entries(servers).map(([name, s]) => ({
        name, type: 'http', url: s.url, headers: Object.entries(s.headers).map(([header, value]) => ({ name: header, value })),
      })),
    };
  }

  async restore(runId, convId) {
    const read = (file) => readJson(file, null).catch(() => null);
    const { mcpServers = {} } = (await read(this.file(runId))) || (await read(join(this.dir, `mcp-${runId}.json`))) || {};
    const token = (name) => /^Bearer (\S+)$/.exec(mcpServers[name]?.headers?.Authorization || '')?.[1];
    if (token(TASK_SERVER)) this.taskMcp.adopt(runId, token(TASK_SERVER));
    if (token(MEDIA_SERVER)) this.mediaMcp.adopt(runId, token(MEDIA_SERVER));
    if (token('browseros-neo')) this.browser?.adopt(runId, convId, token('browseros-neo'));
    await this.projectBrowsers?.restore(runId);
  }

  /** Comma-separated Claude CLI --allowedTools list for read-only & reversible safe UI MCP tools. */
  allowedToolsArg() {
    const taskTools = [...READONLY_TASK_TOOLS, ...SAFE_UI_MCP_TOOLS, ...SAFE_SNIPPET_TOOLS, ...SAFE_RUN_TOOLS].map((t) => `mcp__${TASK_SERVER}__${t}`);
    return [...taskTools, `mcp__${MEDIA_SERVER}__show_file`].join(',');
  }

  async revoke(runId, convId) {
    this.taskMcp.runEnded(runId);
    this.mediaMcp.runEnded(runId);
    await rm(join(this.dir, `mcp-${runId}.json`), { force: true });
    await this.projectBrowsers?.revoke(runId);
    await this.browser?.runEnded(runId, convId);
  }
}
