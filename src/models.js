import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { claudeEnv } from './claude-accounts.js';
import { applyGeminiDefaultEffort } from './gemini-protocol.js';
import { AGENT_PROVIDER } from './runtimes.js';
import { resolveServiceTier } from './vendor-caps.js';

const MODELS_SCHEMA_VERSION = 2;

// The model list comes from the Claude CLI itself: its `initialize` control response lists
// exactly the models this account and runtime accept, with their supported effort levels.
// Nothing here is hard-coded, so the picker never offers a model the CLI would refuse.

const PROBE_TIMEOUT_MS = 20000;
const REFRESH_MS = 6 * 60 * 60 * 1000;
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
// Any level the CLI names is kept (a newer CLI may add one); only malformed ids are dropped.
const EFFORT_ID = /^[a-z][a-z0-9_-]{0,23}$/;

export function normalizeModels(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m.value === 'string' && m.value)
    .map((m) => {
      const serviceTiers = m.supportsFastMode
        ? [{ id: 'fast', name: 'Fast', description: '快速输出模式（更高额度消耗）' }]
        : [];
      return {
        value: m.value,
        resolvedModel: String(m.resolvedModel || m.value),
        displayName: String(m.displayName || m.value),
        description: String(m.description || ''),
        efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels)
          ? m.supportedEffortLevels.filter((e) => typeof e === 'string' && EFFORT_ID.test(e)) : [],
        ...(serviceTiers.length ? { serviceTiers } : {}),
      };
    });
}

export class ModelCatalog {
  constructor({ cfg, log = console, spawnImpl = spawn }) {
    Object.assign(this, { cfg, log, spawnImpl });
    // Config directory of the Claude account to run as (see claude-accounts.js); set by the server.
    this.claudeDir = () => undefined;
    this.provider = () => 'claude';
    this.gemini = null;
    this.geminiOf = null;
    this.agyDefaultEffort = () => null;
    this.codex = null;
    this.codexOf = null;
    this.agentOf = null; // agents on other platforms (webhook-agents.js), by id
    // Model lists of the services on the owner's other computers (RemoteServices), by `service@host`.
    this.remote = null;
    this.path = join(cfg.dataDir, 'models.json');
    this.models = [];
    this.contextWindows = {};
    this.fetchedAt = null;
    this.probing = null;
  }

  async load() {
    const saved = await readJson(this.path, null);
    if (saved?.models?.length) {
      this.models = saved.models;
      this.fetchedAt = saved.fetchedAt;
    }
    if (saved?.contextWindows && typeof saved.contextWindows === 'object') this.contextWindows = saved.contextWindows;
    const staleSchema = (saved?.schemaVersion || 1) < MODELS_SCHEMA_VERSION;
    if (!this.models.length || staleSchema || Date.now() - Date.parse(this.fetchedAt || 0) > REFRESH_MS) {
      this.refresh().catch((err) => this.log.warn('读取模型列表失败', err.message));
    }
  }

  noteContextWindow(resolvedModel, contextWindow) {
    const win = Number(contextWindow);
    if (!resolvedModel || !Number.isFinite(win) || win <= 0) return;
    if (this.contextWindows[resolvedModel] === win) return;
    this.contextWindows[resolvedModel] = Math.round(win);
    writeJsonAtomic(this.path, { schemaVersion: MODELS_SCHEMA_VERSION, models: this.models, contextWindows: this.contextWindows, fetchedAt: this.fetchedAt }).catch(() => {});
  }

  contextWindowOf(model, provider = 'claude') {
    if (!model) return null;
    if (this.contextWindows[model]) return this.contextWindows[model];
    const found = this.find(model, provider);
    if (found?.resolvedModel && this.contextWindows[found.resolvedModel]) return this.contextWindows[found.resolvedModel];
    return null;
  }

  /** Called with every run's initialize response, so the list stays current for free. */
  update(rawModels) {
    const models = normalizeModels(rawModels);
    if (!models.length) return;
    const changed = JSON.stringify(models) !== JSON.stringify(this.models);
    this.models = models;
    this.fetchedAt = new Date().toISOString();
    if (changed || !this.savedRecently) {
      this.savedRecently = true;
      setTimeout(() => { this.savedRecently = false; }, 60000).unref?.();
      writeJsonAtomic(this.path, { schemaVersion: MODELS_SCHEMA_VERSION, models, contextWindows: this.contextWindows, fetchedAt: this.fetchedAt }).catch(() => {});
    }
  }

  /** `provider` defaults to the one new chats use; every chat and task names its own. */
  find(value, provider = this.provider()) {
    if (!value) return null;
    const list = this.modelsFor(provider);
    const direct = list.find((m) => m.value === value);
    if (direct) return direct;
    // Legacy flat variant IDs (e.g. `gemini-4-carbon-high` -> base `gemini-4-carbon` + effort `high`).
    for (const m of list) {
      if (!m.variants) continue;
      for (const [eff, vid] of Object.entries(m.variants)) {
        if (vid === value) return { ...m, inferredEffort: eff };
      }
    }
    return null;
  }

  serviceFor(provider = this.provider()) {
    const key = String(provider || '');
    if (key === 'gemini' || key.startsWith('gemini:')) {
      return this.geminiOf?.(key.startsWith('gemini:') ? key.slice(7) : null) || this.gemini;
    }
    if (key === 'codex' || key.startsWith('codex:')) {
      return this.codexOf ? this.codexOf(key.startsWith('codex:') ? key.slice(6) : null) : this.codex;
    }
    if (key.startsWith(`${AGENT_PROVIDER}:`)) return this.agentOf?.(key.slice(AGENT_PROVIDER.length + 1)) || null;
    return this.external?.get(key) || null;
  }

  /** `provider` is a service, `gemini:<dir>`, `webhook:<id>`, or `service@host` for one on the owner's other computers. */
  modelsFor(provider = this.provider()) {
    const key = String(provider || '');
    const raw = /^[^:]+@/.test(key) ? (this.remote?.modelsFor(key) || []) : (key !== 'claude' ? this.serviceFor(key)?.models || [] : this.models);
    if (/^gemini(?:[:@]|$)/.test(key)) {
      const pref = this.agyDefaultEffort?.();
      if (pref) return applyGeminiDefaultEffort(raw, pref);
    }
    return raw;
  }

  currentModels() { return this.modelsFor(); }

  /** Throws a user-facing message when the selection cannot be honoured. */
  validate(model, effort, provider = this.provider(), serviceTier = null) {
    if (!this.modelsFor(provider).length) throw new Error('模型列表尚未加载，请稍后重试');
    const m = this.find(model, provider);
    if (!m) throw new Error('所选模型当前不可用，请重新选择');
    const effective = effort || m.inferredEffort || '';
    if (effective && !m.efforts.includes(effective)) throw new Error(`${m.displayName} 不支持这个推理强度`);
    if (serviceTier && !resolveServiceTier(m, serviceTier)) throw new Error(`${m.displayName} 不支持这个速度档位`);
    return m;
  }

  /** The configured service whose list has this model (Claude first), or null. */
  providerOf(model) {
    if (!model) return null;
    return ['claude', 'codex', 'gemini', ...(this.external?.keys() || [])].find((p) => Boolean(this.find(model, p))) || null;
  }

  publicList(provider = this.provider()) {
    if (/^[^:]+@/.test(provider)) return { models: this.modelsFor(provider), fetchedAt: this.remote?.fetchedAt(provider) || null };
    return { models: this.modelsFor(provider), fetchedAt: provider !== 'claude' ? this.serviceFor(provider)?.fetchedAt : this.fetchedAt };
  }

  /** Starts a CLI just long enough to answer `initialize`; no model call is made. */
  refresh(provider = this.provider()) {
    if (/^[^:]+@/.test(provider)) return this.remote.refresh(provider, { force: true, manual: true }).then(() => this.publicList(provider));
    if (provider !== 'claude') return this.serviceFor(provider).refresh().then(() => this.publicList(provider));
    if (this.probing) return this.probing;
    this.probing = new Promise((resolve, reject) => {
      const child = this.spawnImpl(this.cfg.claudeBin, [
        ...this.cfg.claudePrefixArgs,
        '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
        '--no-session-persistence', '--permission-mode', 'manual', '--permission-prompt-tool', 'stdio',
      ], { cwd: this.cfg.claudeCwd, env: claudeEnv(this.claudeDir()), stdio: ['pipe', 'pipe', 'ignore'] });
      let buf = '';
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdin.end();
        child.kill('SIGTERM');
        if (err) reject(err); else resolve(this.publicList('claude'));
      };
      const timer = setTimeout(() => finish(new Error('探测超时')), PROBE_TIMEOUT_MS);
      child.on('error', finish);
      child.stdin.on('error', () => {});
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          let m;
          try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'control_response' && m.response?.request_id === 'models_probe') {
            this.update(m.response.response?.models);
            finish(this.models.length ? null : new Error('CLI 没有返回模型列表'));
          }
        }
      });
      child.on('close', () => finish(new Error('CLI 提前退出')));
      child.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'models_probe', request: { subtype: 'initialize', hooks: null } })}\n`);
    }).finally(() => { this.probing = null; });
    return this.probing;
  }
}
