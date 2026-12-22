import { readdir, lstat } from 'node:fs/promises';
import { parseRuntime, runtimeId } from './runtimes.js';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import {
  ProjectSkills, claudeSources, digest, fail, mapServer, readMetadata, roots, safeName, verifySkill,
} from './extension-catalog.js';

const CODEX = { id: 'codex', provider: 'codex' };
const BUILTIN = [
  ['assistant-tasks', '管理定时任务、待办、日计划、界面定制和共享记忆'],
  ['assistant-media', '展示文件、图片和附件'],
  ['browseros-neo', '浏览网页、查找资料和操作浏览器'],
];
const scopeFor = (cfg, runtime, project) => {
  const dirs = roots(cfg, runtime);
  return digest([runtime.machine || 'local', runtime.id, dirs[runtime.provider], project?.id || null]);
};

async function scanSkills(dir, source) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(err => {
    if (err.code === 'ENOENT') return [];
    fail('无法读取技能目录', 422);
  });
  const rows = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, 'SKILL.md');
    const meta = await lstat(file).catch(() => null);
    if (meta?.isFile()) rows.push({ name: entry.name, source });
  }
  return rows;
}

// This is a list of declarations, not a TOML evaluator. Other forms stay outside our
// controls; a launch with an override must also pass the CLI's own config/read check.
export function codexEntries(text) {
  const rows = [];
  let current;
  for (const line of (text || '').split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      const name = line.match(/^\s*\[\s*mcp_servers\s*\.\s*(?:([\w-]+)|"([\w.-]+)"|'([\w.-]+)')\s*\]\s*(?:#.*)?$/)?.slice(1).find(Boolean);
      current = name ? { name, source: 'config.toml', transport: 'toml', configured: true } : null;
      if (current) rows.push(current);
    }
    if (current && /^\s*enabled\s*=\s*false\s*(?:#.*)?$/.test(line)) current.configured = false;
  }
  return rows;
}

async function scanLocal(cfg, runtime, project, { serversOnly = false } = {}) {
  const engine = runtime.provider;
  const dirs = roots(cfg, runtime);
  const root = dirs[engine];
  const rules = [], skills = [], mcpServers = [];
  if (!root) return { mcpServers, skills, rules, unsupported: true };
  if (engine === 'codex') {
    mcpServers.push(...codexEntries(await readMetadata(join(root, 'config.toml'))));
    if (project?.dir) {
      const dir = join(project.dir, '.codex');
      const stat = await lstat(dir).catch(err => {
        if (err.code !== 'ENOENT') fail('无法检查工作空间 Codex 配置');
      });
      if (stat && !stat.isDirectory()) fail('工作空间 Codex 配置目录为链接或文件，无法隔离');
      if (stat) {
        const config = await readMetadata(join(dir, 'config.toml'));
        for (const row of codexEntries(config)) mcpServers.push({ ...row, source: '工作空间 · config.toml' });
      }
    }
  } else if (engine === 'claude') {
    for (const { name, source, transport } of await claudeSources(dirs)) mcpServers.push({ name, source, transport });
  }
  if (serversOnly) return { mcpServers };
  const rule = { claude: 'CLAUDE.md', codex: 'AGENTS.md', gemini: 'GEMINI.md' }[engine];
  const locations = [[engine === 'gemini' ? join(root, 'config') : root, '账号', 'skills']];
  if (project?.dir) locations.push([project.dir, '工作空间', engine === 'codex' ? '.agents/skills' : '.' + engine + '/skills']);
  for (const [dir, source, path] of locations) {
    const meta = await lstat(join(dir, rule)).catch(() => null);
    if (meta?.isFile()) rules.push({ name: rule, source, bytes: meta.size });
    const parts = path.split('/');
    let base = dir, safe = true;
    for (const part of parts) {
      base = join(base, part);
      if (!(await lstat(base).catch(() => null))?.isDirectory()) { safe = false; break; }
    }
    if (safe) skills.push(...await scanSkills(base, source));
  }
  return { mcpServers, skills, rules };
}

export class ExtensionRegistry extends ProjectSkills {
  constructor(cfg) {
    super();
    this.cfg = cfg;
    this.statePath = join(cfg.dataDir, 'extensions.json');
    this.state = { disabled: [], imports: [] };
    this.checks = new Map();
    this.history = new Map();
    this.pending = Promise.resolve();
  }

  async load() {
    const saved = await readJson(this.statePath, this.state);
    if (saved && !saved.schema && saved.disabled === undefined) saved.disabled = [];
    if (!Array.isArray(saved?.disabled) || (saved.schema === 2 && !Array.isArray(saved.imports))) fail('扩展状态文件无效');
    // v1 keys named both skills and servers. Never silently interpret those preferences
    // as permission to change a user's running CLI.
    this.state = saved.schema === 2 ? saved : { schema: 2, disabled: [], imports: [], legacy: saved.disabled };
  }

  edit(mutator) {
    const pending = this.pending.then(async () => {
      const next = structuredClone(this.state);
      const result = await mutator(next);
      await writeJsonAtomic(this.statePath, next).catch(() => fail('无法保存扩展设置，未应用变更', 500));
      this.state = next;
      this.checks.clear();
      return result;
    });
    this.pending = pending.catch(() => {});
    return pending;
  }

  installed(scope) { return this.state.imports.filter(row => row.scope === scope); }

  recordCall({ runtime, projectId, name, result }) {
    const rt = parseRuntime(runtime);
    if (result === 'running' || rt?.provider !== 'codex' || !/^[\w.-]{1,100}$/.test(name)) return;
    const target = { id: runtime, ...rt };
    const scope = scopeFor(this.cfg, target, { id: projectId });
    const calls = this.history.get(scope) || new Map();
    calls.set(name, { result, at: new Date().toISOString() });
    if (calls.size > 100) calls.delete(calls.keys().next().value);
    this.history.set(scope, calls);
    if (this.history.size > 200) this.history.delete(this.history.keys().next().value);
  }

  async discover({ runtime = CODEX, project = null } = {}) {
    const scope = scopeFor(this.cfg, runtime, project);
    const engine = runtime.provider;
    const checkedAt = new Date().toISOString();
    const result = { mcpServers: [], skills: [], rules: [], checkedAt, scope, legacyCount: this.state.legacy?.length || 0 };
    const calls = this.history.get(scope) || new Map();
    const appendEvents = () => {
      for (const [name, lastCall] of calls) {
        const match = result.mcpServers.find(item => item.name === name);
        if (match) match.lastCall = lastCall;
        else result.mcpServers.push({ id: digest([scope, name]), kind: 'mcp', name, engine, source: '调用记录', lastCall });
      }
    };
    if (runtime.machine) {
      appendEvents();
      return { ...result, remote: true, offline: !runtime.available };
    }
    const local = await scanLocal(this.cfg, runtime, project);
    if (local.unsupported) return { ...result, unsupported: true };
    const observed = this.checks.get(scope);
    const row = (kind, item) => {
      const id = digest([scope, engine, kind, item.source, item.name]);
      const controllable = engine === 'codex' && kind === 'mcp' && safeName(item.name) && item.configured !== false &&
        item.source === 'config.toml' && local.mcpServers.filter(r => r.name === item.name).length === 1;
      const disabled = this.state.disabled.some(entry => entry.id === id);
      const verified = observed?.get(item.name);
      return { ...item, id, kind, engine, controllable, desired: controllable ? !disabled : null,
        observed: controllable && verified ? verified : null };
    };
    result.mcpServers = BUILTIN.filter(([name]) => name !== 'browseros-neo' || this.cfg.browserEnabled)
      .map(([name, description]) => ({ id: 'mambabot:' + name, name, description, source: 'MambaBot', builtin: true, engine: 'builtin', kind: 'mcp' }));
    result.mcpServers.push(...local.mcpServers.map(s => row('mcp', s)));
    result.skills = local.skills.map(s => row('skill', s));
    result.rules = local.rules.map(s => row('rule', s));
    for (const entry of this.installed(scope)) {
      const { name, kind, id, version, previous } = entry;
      const skill = kind === 'skill';
      const item = { name, kind, id, version, engine, imported: true, revision: digest(entry), source: skill ? '工作空间 · 纯文本' : '工作空间 · Claude',
        canRollback: Boolean(previous), observed: !skill ? observed?.get(name) : null };
      (skill ? result.skills : result.mcpServers).push(item);
    }
    appendEvents();
    return result;
  }

  async setEnabled(id, enabled, target) {
    if (typeof enabled !== 'boolean') fail('启用状态无效');
    return this.edit(async state => {
      const { scope, mcpServers } = await this.discover(target);
      const item = mcpServers.find(row => row.id === id);
      if (!item?.controllable) fail('此项无法控制或作用域已变化，请刷新', 409);
      state.disabled = state.disabled.filter(entry => entry.id !== id);
      state.restore = (state.restore || []).filter(entry => entry.id !== id);
      (enabled ? state.restore : state.disabled).push({ id, scope, name: item.name });
      return { id, desired: enabled, observed: null };
    });
  }

  async preview({ runtime, project, source }, candidate) {
    if (runtime.provider !== 'codex' || runtime.machine || !project || project.remote) fail('仅支持服务器上的 Codex 工作空间');
    const scope = scopeFor(this.cfg, runtime, project);
    const local = await scanLocal(this.cfg, runtime, project, { serversOnly: !candidate.bundle });
    let entry, spec, problem;
    if (candidate.bundle) {
      const bundle = verifySkill(candidate.bundle);
      entry = { scope, name: bundle.skill.name, version: bundle.skill.version, kind: 'skill', bundle };
      if (local.skills.some(row => row.name === entry.name)) problem = '与已有技能同名';
    } else {
      if (source?.provider !== 'claude' || source.machine) fail('请选择服务器上的 Claude 来源账号');
      const sources = await claudeSources(roots(this.cfg, source));
      const def = sources.find(row => row.name === candidate.name && row.source === candidate.source);
      if (!def || !safeName(def.name)) fail('来源无效或名称受保护');
      if (sources.filter(row => row.name === def.name).length > 1) fail('来源账号内存在同名定义');
      ({ spec, problem } = mapServer(def.def));
      if (local.mcpServers.some(row => row.name === def.name)) problem = '与 Codex 已有配置同名';
      entry = { scope, name: def.name, kind: 'mcp', version: digest(def.def),
        sourceKey: scopeFor(this.cfg, source, null), source: def.source };
    }
    entry.id = digest([scope, entry.kind, entry.name]);
    const prior = this.installed(scope).find(row => row.id === entry.id);
    const revision = digest([entry, prior || null]);
    return { entry, spec, problem, revision, action: prior ? digest({ ...prior, previous: undefined }) === digest(entry) ? 'same' : 'update' : 'add' };
  }

  async apply(target, candidate) {
    return this.edit(async state => {
      const { entry, problem, revision, action } = await this.preview(target, candidate);
      if (problem) fail(problem);
      if (candidate.revision !== revision || candidate.confirm !== true) fail('来源或目标已变化，请重新预览', 409);
      const prior = state.imports.find(row => row.id === entry.id);
      if (action !== 'same') {
        if (prior) { delete prior.previous; entry.previous = prior; }
        state.imports = state.imports.filter(row => row.id !== entry.id);
        if (state.imports.length >= 100) fail('请先移除不用的扩展');
        state.imports.push(entry);
      }
      return { id: entry.id, action };
    });
  }

  async uninstall({ runtime, project }, { id, version, revision, rollback, confirm }) {
    return this.edit(async state => {
      const scope = scopeFor(this.cfg, runtime, project);
      const item = state.imports.find(row => row.scope === scope && row.id === id);
      if (!item || item.version !== version || digest(item) !== revision || confirm !== true) fail('请刷新后重新确认', 409);
      if (rollback && !item.previous) fail('没有上个版本');
      if (rollback && item.kind === 'mcp') await this.serverSpec(item.previous, project, runtime);
      state.imports = state.imports.filter(row => row.id !== id);
      if (rollback) state.imports.push(item.previous);
      return { id, rollback: !!rollback };
    });
  }

  async serverSpec(row, project, runtime) {
    const sources = (this.cfg.claudeAccounts?.length ? this.cfg.claudeAccounts : [{ id: null }])
      .map(a => ({ provider: 'claude', id: a.id ? 'claude:' + a.id : 'claude', account: a.id }));
    const source = sources.find(rt => scopeFor(this.cfg, rt, null) === row.sourceKey);
    if (!source) fail('工作空间扩展来源已变更，请重新预览');
    const check = await this.preview({ runtime, project, source }, row);
    if (check.problem || check.entry.version !== row.version) fail('工作空间扩展已变化，请在设置中重新预览或移除');
    return check.spec;
  }

  async codexPlan(project, runId, account = null) {
    const runtime = { id: runtimeId('codex', account), provider: 'codex', account };
    const scope = scopeFor(this.cfg, runtime, project);
    const current = this.state;
    const names = items => (items || []).filter(item => item.scope === scope).map(item => item.name);
    const wanted = names(current.disabled), restored = names(current.restore);
    const entries = wanted.length || restored.length ? (await scanLocal(this.cfg, runtime, project, { serversOnly: true })).mcpServers : [];
    const known = entries.filter(row => row.source === 'config.toml').map(row => row.name);
    const disabled = wanted.filter(name => known.includes(name));
    if (disabled.some(name => entries.filter(row => row.name === name).length > 1)) {
      fail('Codex 扩展与工作空间配置重名，请先解决冲突');
    }
    const additions = {};
    const servers = this.installed(scope).filter(row => row.kind === 'mcp');
    for (const row of servers) additions[row.name] = await this.serverSpec(row, project, runtime);
    if (this.state !== current) fail('扩展设置已变更，请重试');
    if (runId) this.bindRun(runId, scope);
    return { scope, disabled, additions, restored: restored.filter(name => known.includes(name)), current };
  }

  async verify(client, cwd, plan) {
    const names = [...plan.disabled, ...Object.keys(plan.additions), ...plan.restored];
    if (!names.length) return;
    const result = await client.request('config/read', { cwd }, 8000).catch(() => null);
    const config = result?.config?.mcp_servers;
    if (!config || plan.disabled.some(name => config[name]?.enabled !== false) ||
      Object.keys(plan.additions).some(name => !config[name] || config[name].enabled === false)) {
      fail('Codex 未确认工作空间扩展设置，已停止本轮。请在扩展页检查配置');
    }
    const observed = new Map();
    for (const name of names) {
      if (config[name]) observed.set(name, { enabled: config[name].enabled !== false, at: new Date().toISOString() });
    }
    if (this.state === plan.current) this.checks.set(plan.scope, observed);
  }
}
