// Cross-engine Extensions, MCP Server, Skills & Rules discovery + toggle registry:
// Inspects Claude Code (~/.claude), Codex (~/.codex), and Antigravity (~/.gemini / config)
// locally so the web UI surfaces every mounted MCP server, skill, and rule file transparently.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';

async function scanSkillsDir(dir, engine) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const skills = [];
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    const md = await readFile(join(dir, e.name, 'SKILL.md'), 'utf8').catch(() => '');
    if (!md) continue;
    const descMatch = md.match(/^description:\s*["']?(.+?)["']?$/m) || md.match(/^#\s+(.+)$/m);
    skills.push({
      id: `${engine}:${e.name}`,
      name: e.name,
      engine,
      description: (descMatch?.[1] || '').trim().slice(0, 160),
      path: join(dir, e.name, 'SKILL.md'),
    });
  }
  return skills;
}

/** Extracts `[mcp_servers.<name>]` blocks from Codex TOML without external parsers. */
function parseCodexMcpToml(text) {
  const out = [];
  const seen = new Set();
  for (const m of String(text || '').matchAll(/^\s*\[mcp_servers\.([A-Za-z0-9._-]+)\]/gm)) {
    const name = m[1];
    if (seen.has(name)) continue;
    seen.add(name);
    out.push({ id: `codex:${name}`, name, engine: 'codex', transport: 'toml' });
  }
  return out;
}

export class ExtensionRegistry {
  constructor(cfg) {
    this.cfg = cfg;
    this.statePath = join(cfg.dataDir, 'extensions.json');
    this.disabled = new Set();
  }

  async load() {
    const saved = await readJson(this.statePath, { disabled: [] });
    this.disabled = new Set(Array.isArray(saved?.disabled) ? saved.disabled : []);
  }

  async setEnabled(id, enabled) {
    const key = String(id || '').trim().slice(0, 120);
    if (!key) throw Object.assign(new Error('扩展标识不能为空'), { status: 400 });
    if (enabled) this.disabled.delete(key);
    else this.disabled.add(key);
    await ensurePrivateDir(this.cfg.dataDir);
    await writeJsonAtomic(this.statePath, { disabled: [...this.disabled] });
    return { id: key, enabled: !this.disabled.has(key) };
  }

  async discover() {
    const home = homedir();
    const claudeDir = join(home, '.claude');
    const codexDir = this.cfg.codexHome || join(home, '.codex');
    const agyDir = this.cfg.geminiHome || join(home, '.config', 'mambabot-antigravity');

    // 1. Discover MCP servers
    const mcpServers = [
      { id: 'mambabot:assistant-tasks', name: 'assistant-tasks', engine: 'builtin', transport: 'http', builtin: true, description: '定时任务、待办清单、日计划、界面定制与共享记忆 MCP' },
      { id: 'mambabot:assistant-media', name: 'assistant-media', engine: 'builtin', transport: 'http', builtin: true, description: '回复内联展示文件与图片附件 MCP' },
      ...(this.cfg.browserEnabled ? [{ id: 'mambabot:browseros-neo', name: 'browseros-neo', engine: 'builtin', transport: 'http', builtin: true, description: '云端交互式浏览器 MCP' }] : []),
    ];

    const claudeSettings = await readJson(join(claudeDir, 'settings.json'), null);
    for (const [name, conf] of Object.entries(claudeSettings?.mcpServers || {})) {
      mcpServers.push({
        id: `claude:${name}`, name, engine: 'claude',
        transport: conf?.url ? 'http' : 'stdio',
        command: conf?.command || conf?.url || '',
      });
    }
    const claudeJson = await readJson(join(home, '.claude.json'), null);
    for (const [name, conf] of Object.entries(claudeJson?.mcpServers || {})) {
      if (!mcpServers.some((s) => s.id === `claude:${name}`)) {
        mcpServers.push({ id: `claude:${name}`, name, engine: 'claude', transport: conf?.url ? 'http' : 'stdio', command: conf?.command || conf?.url || '' });
      }
    }

    const codexToml = await readFile(join(codexDir, 'config.toml'), 'utf8').catch(() => '');
    mcpServers.push(...parseCodexMcpToml(codexToml));

    // 2. Discover Skills across all 3 engines
    const [claudeSkills, codexSkills, agySkills] = await Promise.all([
      scanSkillsDir(join(claudeDir, 'skills'), 'claude'),
      scanSkillsDir(join(codexDir, 'skills'), 'codex'),
      scanSkillsDir(join(agyDir, 'config', 'skills'), 'antigravity'),
    ]);
    const skills = [...claudeSkills, ...codexSkills, ...agySkills];

    // 3. Discover Global Rules files
    const ruleCandidates = [
      { engine: 'claude', label: 'CLAUDE.md', path: join(claudeDir, 'CLAUDE.md') },
      { engine: 'codex', label: 'AGENTS.md', path: join(codexDir, 'AGENTS.md') },
      { engine: 'antigravity', label: 'GEMINI.md', path: join(home, '.gemini', 'GEMINI.md') },
    ];
    const rules = [];
    for (const r of ruleCandidates) {
      const content = await readFile(r.path, 'utf8').catch(() => null);
      if (content !== null) rules.push({ ...r, bytes: Buffer.byteLength(content, 'utf8'), lines: content.split('\n').length });
    }

    return {
      mcpServers: mcpServers.map((s) => ({ ...s, enabled: !this.disabled.has(s.id) })),
      skills: skills.map((s) => ({ ...s, enabled: !this.disabled.has(s.id) })),
      rules,
    };
  }
}
