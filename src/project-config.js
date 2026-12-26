// Per-project cross-engine configuration stored cleanly under `<dataDir>/project-configs/<id>.json`
// (never polluting the user's own project repository with extra dotfiles):
// - Custom Instructions injected into Claude / Codex / Antigravity system handoffs
// - Pinned Reference Files whose bounded excerpts are automatically supplied to any engine
// - Project default runtime, model, effort, and permissionMode override
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { PERMISSION_MODES } from './runtimes.js';
import { cleanBrowser } from './browser-scan.js';

const MAX_INSTRUCTIONS = 8000;
const MAX_PINNED_FILES = 8;
const MAX_PINNED_EXCERPT = 2400;

export class ProjectConfigStore {
  constructor(dataDir) {
    this.dir = join(dataDir, 'project-configs');
    this.cache = new Map();
    this.ctxCache = new Map();
  }

  async init() {
    await ensurePrivateDir(this.dir);
  }

  fileFor(projectId) {
    return join(this.dir, `${projectId}.json`);
  }

  defaultConfig() {
    return {
      instructions: '',
      pinnedFiles: [],
      defaultRuntime: null,
      defaultModel: null,
      defaultEffort: null,
      defaultPermissionMode: 'inherit',
      allowChatDispatch: false,
      browser: null, // { host, port, name }: the browser its chats use (project-browser.js)
      updatedAt: null,
    };
  }

  async get(projectId) {
    if (!projectId) return this.defaultConfig();
    if (this.cache.has(projectId)) return { ...this.cache.get(projectId) };
    const saved = await readJson(this.fileFor(projectId), null);
    const merged = { ...this.defaultConfig(), ...(saved || {}) };
    this.cache.set(projectId, merged);
    return { ...merged };
  }

  canDispatch(projectId) { return this.cache.get(projectId)?.allowChatDispatch === true; }

  async update(projectId, patch = {}) {
    await ensurePrivateDir(this.dir);
    const cur = await this.get(projectId);
    const next = { ...cur };
    if (patch.instructions !== undefined) {
      next.instructions = String(patch.instructions || '').replace(/\r\n/g, '\n').trim().slice(0, MAX_INSTRUCTIONS);
    }
    if (patch.pinnedFiles !== undefined) {
      const list = Array.isArray(patch.pinnedFiles) ? patch.pinnedFiles : [];
      next.pinnedFiles = [...new Set(
        list.map((s) => String(s || '').trim().replace(/^\/+/, '').replace(/\\/g, '/'))
          .filter((s) => s && !s.includes('..') && s.length <= 240),
      )].slice(0, MAX_PINNED_FILES);
    }
    if (patch.defaultRuntime !== undefined) next.defaultRuntime = patch.defaultRuntime ? String(patch.defaultRuntime).trim().slice(0, 80) : null;
    if (patch.defaultModel !== undefined) next.defaultModel = patch.defaultModel ? String(patch.defaultModel).trim().slice(0, 80) : null;
    if (patch.defaultEffort !== undefined) next.defaultEffort = patch.defaultEffort ? String(patch.defaultEffort).trim().slice(0, 24) : null;
    if (patch.defaultPermissionMode !== undefined) {
      const pm = String(patch.defaultPermissionMode || 'inherit');
      next.defaultPermissionMode = pm === 'inherit' || PERMISSION_MODES.includes(pm) ? pm : 'inherit';
    }
    if (patch.browser !== undefined) next.browser = cleanBrowser(patch.browser);
    if (patch.allowChatDispatch !== undefined) next.allowChatDispatch = patch.allowChatDispatch === true;
    next.updatedAt = new Date().toISOString();
    await writeJsonAtomic(this.fileFor(projectId), next);
    this.cache.set(projectId, next);
    return { ...next };
  }

  async remove(projectId) {
    this.cache.delete(projectId);
    this.ctxCache.delete(projectId);
    await rm(this.fileFor(projectId), { force: true }).catch(() => {});
  }

  getCachedContext(projectId) {
    return (projectId && this.ctxCache.get(projectId)) || '';
  }

  async preloadContext(project, projects) {
    if (!project?.id) return '';
    const text = await this.buildHandoffContext(project, projects);
    this.ctxCache.set(project.id, text);
    return text;
  }

  /**
   * Builds bounded cross-engine project context (Custom Instructions + Pinned File excerpts)
   * safely reading pinned files through `projects.locate()` so secrets/symlinks remain blocked.
   */
  async buildHandoffContext(project, projects) {
    if (!project?.id) return '';
    const cfg = await this.get(project.id);
    const parts = [];
    if (cfg.instructions) {
      parts.push(`项目专属指令（项目「${project.name}」，跨引擎统一生效）：\n${cfg.instructions}`);
    }
    if (cfg.pinnedFiles.length && projects) {
      const snippets = [];
      for (const rel of cfg.pinnedFiles) {
        try {
          const loc = await projects.locate(project.id, rel);
          const raw = await readFile(loc.real, 'utf8');
          if (raw.includes('\0')) continue;
          const clipped = raw.length > MAX_PINNED_EXCERPT ? `${raw.slice(0, MAX_PINNED_EXCERPT)}\n…（已截断，完整内容请用工具读取）` : raw;
          snippets.push(`### ${loc.rel}\n\`\`\`\n${clipped.trim()}\n\`\`\``);
        } catch { /* file moved, deleted, or refused by secret filter */ }
      }
      if (snippets.length) {
        parts.push(`项目固定参考文件：\n${snippets.join('\n\n')}`);
      }
    }
    return parts.join('\n\n');
  }
}
