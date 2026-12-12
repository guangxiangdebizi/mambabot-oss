import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readJson } from './fsutil.js';
import { MEDIA_SERVER } from './media.js';
import { TASK_SERVER } from './schedule.js';
import { SAFE_UI_MCP_TOOLS } from './ui-mcp.js';

const READONLY_TASK_TOOLS = [
  'list_scheduled_tasks', 'list_task_runs', 'list_todos',
  'get_behavior_insights', 'memory_list', 'memory_read', 'memory_search', 'memory_distill_status',
];

/**
 * The MCP servers of this app that a reply's CLI may use (tasks, media, the browser), and the
 * bearer tokens that let it: handed out when the reply starts, taken back when it ends. The
 * file the CLI was given stays until then, so a reply that outlives a restart keeps its access.
 */
export class RunTools {
  constructor({ dataDir, taskMcp, mediaMcp, browser = null }) {
    Object.assign(this, { taskMcp, mediaMcp, browser, dir: join(dataDir, 'run-mcp') });
  }

  file(runId) {
    return this.browser ? this.browser.mcpFile(runId) : join(this.dir, `mcp-${runId}.json`);
  }

  async issue(runId, convId) {
    const servers = { [TASK_SERVER]: this.taskMcp.serverFor(runId), [MEDIA_SERVER]: this.mediaMcp.serverFor(runId) };
    if (this.browser) return this.browser.mcpConfigFor(runId, convId, servers);
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(this.file(runId), JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
    return this.file(runId);
  }

  async restore(runId, convId) {
    const { mcpServers = {} } = await readJson(this.file(runId), {}).catch(() => ({}));
    const token = (name) => /^Bearer (\S+)$/.exec(mcpServers[name]?.headers?.Authorization || '')?.[1];
    if (token(TASK_SERVER)) this.taskMcp.adopt(runId, token(TASK_SERVER));
    if (token(MEDIA_SERVER)) this.mediaMcp.adopt(runId, token(MEDIA_SERVER));
    if (token('browseros-neo')) this.browser?.adopt(runId, convId, token('browseros-neo'));
  }

  /** Comma-separated Claude CLI --allowedTools list for read-only & reversible safe UI MCP tools. */
  allowedToolsArg() {
    const taskTools = [...READONLY_TASK_TOOLS, ...SAFE_UI_MCP_TOOLS].map((t) => `mcp__${TASK_SERVER}__${t}`);
    return [...taskTools, `mcp__${MEDIA_SERVER}__show_file`].join(',');
  }

  async revoke(runId, convId) {
    this.taskMcp.runEnded(runId);
    this.mediaMcp.runEnded(runId);
    await rm(join(this.dir, `mcp-${runId}.json`), { force: true });
    await this.browser?.runEnded(runId, convId);
  }
}
