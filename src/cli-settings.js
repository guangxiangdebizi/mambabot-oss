import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { CLI_TOOLS, parseVersion, runCommand } from './cli-tools.js';
import { CodexClient } from './codex.js';
import { detectGeminiFlavor } from './gemini-protocol.js';

// Each AI CLI's own settings (when the context is compacted, the default reasoning effort, …),
// set from MambaBot's settings or by telling the AI. Which settings exist comes from the CLI:
// the JSON Schema its vendor publishes (Claude Code, Antigravity) or the one Codex's app-server
// generates from the installed binary, so what a new CLI version adds shows up without a change
// here. They apply to MambaBot's own replies only: Claude Code gets them with `--settings`, Codex
// as its thread's `config`, Antigravity (its ACP server reads only its settings file) in the CLI
// directory MambaBot keeps for it. The owner's own terminal sessions are left alone.

const BUNDLED = fileURLToPath(new URL('./cli-schemas/', import.meta.url));
const SCHEMA_TTL_MS = 24 * 60 * 60 * 1000;
const DESC_MAX = 320;

// Not offered: what decides permissions, logins and credentials, programs run on the computer,
// the provider and model (MambaBot picks those per reply), how long the CLI keeps sessions
// (MambaBot resumes them) or how it updates itself (cli-updater.js does that); and settings only
// an administrator's managed settings read.
const DENY = /auto_?updat|update_?channel|permission|sandbox|approval|hook|helper|credential|auth(?!or)|login|api_?key|(access|bearer|refresh|oauth|session)_?token|secret|password|mcp|plugin|marketplace|instructions|base_?url|proxy|profile|provider|trusted|workspace|status_?line|wrapper|notify|shell|history|cleanup|log_?dir|sqlite|^model$|model_catalog|availableModels|modelOverrides|customModels|^gcp$|^title$|agentMode|toolPermission|experimental/i;
const ENV_DENY = /^env\.(ANTHROPIC_|\w*(BEDROCK|VERTEX|FOUNDRY|AWS|GCP|GOOGLE|CLOUD_ML|OTEL|PROXY|CERT|HEADERS)|\w*_TOKEN$)/;
const ADMIN_ONLY = /^\s*\((Managed|Admin)|managed settings only|Not read from settings\.json/i;

/** The settings MambaBot shows first, by what they do; offered only when the CLI's own list has the key. */
const FEATURED = {
  claude: ['autoCompactEnabled', '@compactAt', 'effortLevel'],
  codex: ['@compactAt', 'model_reasoning_effort', 'model_reasoning_summary'],
  agy: ['@defaultEffort', 'useG1Credits'],
};
const LABELS = {
  autoCompactEnabled: '自动压缩', '@compactAt': '压缩时机', '@defaultEffort': '默认推理强度', effortLevel: '默认推理强度', model_reasoning_effort: '默认推理强度',
  model_reasoning_summary: '推理摘要', useG1Credits: '额度用完后改用 AI 积分',
};
const HINTS = {
  autoCompactEnabled: '上下文快满时自动压缩成摘要再继续。', '@compactAt': 'Claude 按模型窗口换算，实际还会预留空间；Codex 此项只控制回合结束后的压缩。推迟压缩可能增加额度消耗。',
  '@defaultEffort': '模型菜单里没单独选强度时用这个。',
  effortLevel: '模型菜单里没单独选强度时用这个。', model_reasoning_effort: '模型菜单里没单独选强度时用这个。',
  model_reasoning_summary: '回复里显示多少推理过程摘要。', useG1Credits: '订阅额度用完后继续用 Google AI 积分。',
};
// 「压缩时机」 in percent of the context window, on each CLI's own key.
const COMPACT_AT = {
  claude: { key: 'env.CLAUDE_CODE_AUTO_COMPACT_WINDOW', min: 10, max: 100 },
  codex: { key: 'model_post_turn_compact_threshold_percent', min: 10, max: 100 },
};
const DEFAULT_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const COMPACT_KEY = '@compactAt';
export const DEFAULT_EFFORT_KEY = '@defaultEffort';

/** `claude`, `codex@host`, `gemini:acct`, `antigravity` … → the CLI whose settings apply, or null. */
export function toolOf(id) {
  const s = String(id || '').toLowerCase();
  if (s.startsWith('claude')) return 'claude';
  if (s.startsWith('codex')) return 'codex';
  if (/^(gemini|agy|antigravity)/.test(s)) return 'agy';
  return null;
}

const clip = (s) => {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > DESC_MAX ? `${t.slice(0, DESC_MAX - 1)}…` : t;
};

function deref(p, defs) {
  let cur = p || {};
  for (let i = 0; i < 4 && cur.$ref; i += 1) cur = defs[String(cur.$ref).split('/').pop()] || {};
  return cur;
}

/** One JSON Schema property → { type, enum?, min?, max? } (type: boolean, integer, number, string, enum, json). */
export function typeOf(raw, defs = {}) {
  const p = deref(raw, defs);
  const branches = (p.anyOf || p.oneOf || []).map((b) => deref(b, defs)).filter((b) => b.type !== 'null');
  if (branches.length) {
    const enums = branches.flatMap((b) => b.enum || (b.const !== undefined ? [b.const] : []));
    if (enums.length && branches.every((b) => b.enum || b.const !== undefined)) return { type: 'enum', enum: enums };
    if (branches.length === 1) return typeOf(branches[0], defs);
    return { type: branches.every((b) => b.type === 'string') ? 'string' : 'json' };
  }
  if (Array.isArray(p.enum)) return { type: 'enum', enum: p.enum.filter((v) => v !== null) };
  const t = [].concat(p.type || []).filter((x) => x !== 'null')[0];
  const out = { type: ['boolean', 'integer', 'number', 'string'].includes(t) ? t : 'json' };
  if (Number.isFinite(p.minimum)) out.min = p.minimum;
  if (Number.isFinite(p.maximum)) out.max = p.maximum;
  return out;
}

/** A vendor JSON Schema → fields; Claude Code's `env` variables become `env.<NAME>`. */
export function fieldsOf(schema, { envKeys = false } = {}) {
  const defs = schema?.$defs || schema?.definitions || {};
  const out = [];
  const add = (key, raw) => {
    const p = deref(raw, defs);
    const description = clip(raw?.description || p.description);
    out.push({ key, ...typeOf(raw, defs), description, ...(p.default !== undefined ? { default: p.default } : {}) });
  };
  for (const [key, raw] of Object.entries(schema?.properties || {})) {
    if (key === '$schema') continue;
    if (key === 'env' && envKeys) {
      for (const [name, v] of Object.entries(raw?.properties || {})) add(`env.${name}`, v);
      continue;
    }
    add(key, raw);
  }
  return out;
}

/** What a vendor schema keeps when stored (and bundled as the offline fallback). */
export function trimSchema(schema) {
  const keep = (p) => {
    if (!p || typeof p !== 'object') return p;
    const o = {};
    for (const k of ['type', 'enum', 'const', 'default', 'minimum', 'maximum', '$ref']) if (p[k] !== undefined) o[k] = p[k];
    if (p.description) o.description = clip(p.description);
    for (const k of ['anyOf', 'oneOf']) if (Array.isArray(p[k])) o[k] = p[k].map(keep);
    return o;
  };
  const props = {};
  for (const [k, v] of Object.entries(schema?.properties || {})) {
    props[k] = keep(v);
    if (k === 'env' && v?.properties) props[k].properties = Object.fromEntries(Object.entries(v.properties).map(([n, x]) => [n, keep(x)]));
  }
  const defs = schema?.$defs || schema?.definitions || {};
  return { $id: schema?.$id, properties: props, $defs: Object.fromEntries(Object.entries(defs).map(([k, v]) => [k, keep(v)])) };
}

/** Dotted keys → nested settings object (`env.X` → { env: { X } }). */
export function nest(values) {
  const out = {};
  for (const [key, v] of Object.entries(values || {})) {
    const parts = key.split('.');
    let cur = out;
    for (const p of parts.slice(0, -1)) cur = (cur[p] && typeof cur[p] === 'object') ? cur[p] : (cur[p] = {});
    cur[parts.at(-1)] = v;
  }
  return out;
}

/** A value as the field's type wants it (the AI sends strings), or throws a plain reason. */
export function coerce(field, value) {
  if (value === null || value === undefined || value === '') return null;
  const s = typeof value === 'string' ? value.trim() : value;
  switch (field.type) {
    case 'boolean': {
      if (typeof s === 'boolean') return s;
      if (/^(true|1|on|yes|开|开启|打开|是)$/i.test(String(s))) return true;
      if (/^(false|0|off|no|关|关闭|否)$/i.test(String(s))) return false;
      throw new Error('需要开或关');
    }
    case 'integer': case 'number': {
      const n = Number(String(s).replace(/%$/, ''));
      if (!Number.isFinite(n) || (field.type === 'integer' && !Number.isInteger(n))) throw new Error(field.type === 'integer' ? '需要整数' : '需要数字');
      if (field.min !== undefined && n < field.min) throw new Error(`不能小于 ${field.min}`);
      if (field.max !== undefined && n > field.max) throw new Error(`不能大于 ${field.max}`);
      return n;
    }
    case 'enum': {
      const hit = field.enum.find((v) => String(v) === String(s));
      if (hit === undefined) throw new Error(`可选值：${field.enum.map((v) => (v === '' ? '（空）' : v)).join(' / ')}`);
      return hit;
    }
    case 'string': return String(s);
    default: {
      if (typeof s !== 'string') return s;
      if (/^[[{]/.test(s) || /^(true|false|-?\d+(\.\d+)?)$/.test(s)) {
        try { return JSON.parse(s); } catch { throw new Error('不是有效的 JSON'); }
      }
      return s;
    }
  }
}

/** The type a Codex config value has, read from its default (an untyped key of `config/read`). */
function inferred(v) {
  if (typeof v === 'boolean') return { type: 'boolean' };
  if (Number.isInteger(v)) return { type: 'integer' };
  if (typeof v === 'number') return { type: 'number' };
  if (typeof v === 'string') return { type: 'string' };
  return { type: 'json' };
}

async function writeTextAtomic(path, text) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, path);
}

export class CliSettings {
  constructor({ cfg, log = console, fetchImpl = fetch, run = runCommand, hints = {} }) {
    Object.assign(this, { cfg, log, fetchImpl, run, hints });
    this.dir = join(cfg.dataDir, 'cli-settings');
    this.file = join(cfg.dataDir, 'cli-settings.json');
    this.values = { claude: {}, codex: {}, agy: {} };
    this.schemas = new Map(); // tool → { version, source, fields, at }
    this.loading = new Map();
    this.onChange = null;
  }

  async load() {
    const saved = await readJson(this.file, null).catch(() => null);
    for (const t of Object.keys(this.values)) if (saved?.[t] && typeof saved[t] === 'object') this.values[t] = saved[t];
    return this;
  }

  /** Whether MambaBot can set `tool`'s settings here (installed, and a CLI that has them). */
  available(tool) {
    const { cfg } = this;
    if (tool === 'claude') return Boolean(cfg.claudeBin);
    if (tool === 'codex') return Boolean(cfg.codexBin);
    if (tool === 'agy') return Boolean(cfg.geminiBin) && detectGeminiFlavor(cfg) === 'agy' && this.agyDirs().length > 0;
    return false;
  }

  /** Antigravity's CLI directories MambaBot runs it with, never the owner's own `~/.gemini`. */
  agyDirs() {
    const own = resolve(homedir(), '.gemini');
    const dirs = (this.cfg.geminiAccounts || []).map((a) => a.dir).concat(this.cfg.geminiAccounts?.length ? [] : [this.cfg.geminiDir]);
    return [...new Set(dirs.filter(Boolean).map((d) => resolve(d)))].filter((d) => d !== own);
  }

  /** The CLI's settings: { version, source, fields } (cached; a newer CLI version reads them again). */
  schema(tool, { force = false } = {}) {
    const hit = this.schemas.get(tool);
    const stale = hit && tool !== 'codex' && Date.now() - hit.at > SCHEMA_TTL_MS;
    if (hit && !force && !stale) return Promise.resolve(hit);
    if (this.loading.has(tool)) return this.loading.get(tool);
    const p = (tool === 'codex' ? this.codexSchema(force) : this.publishedSchema(tool, { force: force || stale }))
      .then((s) => { this.schemas.set(tool, { ...s, at: Date.now() }); return this.schemas.get(tool); })
      .finally(() => this.loading.delete(tool));
    this.loading.set(tool, p);
    return p;
  }

  /** Claude Code / Antigravity: the vendor's published schema, kept a day, else the bundled copy. */
  async publishedSchema(tool, { force = false } = {}) {
    const url = CLI_TOOLS[tool].settings.schema;
    const cacheFile = join(this.dir, `${tool}-schema.json`);
    let cached = await readJson(cacheFile, null).catch(() => null);
    const fresh = cached && Date.now() - Date.parse(cached.fetchedAt || 0) < SCHEMA_TTL_MS;
    if ((!fresh || force) && this.cfg.autoCheckServices !== false) {
      try {
        const res = await this.fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15000) });
        if (!res.ok) throw new Error(`${res.status}`);
        const schema = trimSchema(await res.json());
        if (!Object.keys(schema.properties).length) throw new Error('empty');
        cached = { fetchedAt: new Date().toISOString(), url, schema };
        await writeJsonAtomic(cacheFile, cached);
      } catch (err) {
        this.log.warn?.(`${CLI_TOOLS[tool].name} 设置清单下载失败，用已有的那份：${err.message}`);
      }
    }
    const bundled = !cached && await readJson(join(BUNDLED, `${tool}.json`), null);
    const schema = cached?.schema || bundled;
    if (!schema) throw new Error(`没有 ${CLI_TOOLS[tool].name} 的设置清单`);
    return { source: cached ? url : 'bundled', fetchedAt: cached?.fetchedAt || null, version: null, fields: fieldsOf(schema, { envKeys: Boolean(CLI_TOOLS[tool].settings.env) }) };
  }

  codexArgs() { return [...(this.cfg.codexPrefixArgs || [])]; }

  /** A Codex app-server with a scratch CODEX_HOME (only MambaBot's values in it, no login). */
  async scratchCodex(toml = '') {
    const home = join(this.dir, 'codex-home');
    await mkdir(home, { recursive: true, mode: 0o700 });
    await writeFile(join(home, 'config.toml'), toml, { mode: 0o600 });
    const client = new CodexClient({ ...this.cfg, codexHome: home }, { cwd: home });
    try {
      await client.open();
    } catch (err) {
      client.close();
      throw err;
    }
    return client;
  }

  /** Codex: the config schema its app-server generates, plus every key `config/read` knows. */
  async codexSchema(force) {
    const bin = this.cfg.codexBin;
    const ver = await this.run(bin, [...this.codexArgs(), '--version']);
    const version = parseVersion(ver.out) || 'unknown';
    const cacheFile = join(this.dir, 'codex-fields.json');
    const cached = await readJson(cacheFile, null).catch(() => null);
    if (!force && cached?.version === version && cached.fields?.length) return { source: 'codex app-server', version, fields: cached.fields };
    const typed = new Map();
    const out = join(this.dir, 'codex-schema');
    await rm(out, { recursive: true, force: true });
    const gen = await this.run(bin, [...this.codexArgs(), 'app-server', 'generate-json-schema', '--out', out]);
    const doc = gen.code === 0 ? await readJson(join(out, 'v2', 'ConfigReadResponse.json'), null).catch(() => null) : null;
    await rm(out, { recursive: true, force: true });
    const cfgDef = doc?.definitions?.Config;
    if (cfgDef) for (const f of fieldsOf({ properties: cfgDef.properties, definitions: doc.definitions })) typed.set(f.key, f);
    const client = await this.scratchCodex();
    let config;
    try { ({ config } = await client.request('config/read', {}, 15000)); } finally { await client.close(); }
    if (!config || typeof config !== 'object') throw new Error('Codex 没有返回设置清单');
    const fields = [];
    for (const [key, v] of Object.entries(config)) {
      const t = typed.get(key);
      if (!t && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length) {
        // A table of plain values (feature switches, …): one setting each.
        for (const [sub, x] of Object.entries(v)) {
          if (x === null || typeof x !== 'object') fields.push({ key: `${key}.${sub}`, ...inferred(x), description: '', ...(x !== null ? { default: x } : {}) });
        }
        continue;
      }
      fields.push(t ? { ...t, ...(v !== null && v !== undefined ? { default: v } : {}) } : { key, ...(v === null ? { type: 'json' } : inferred(v)), description: '', ...(v !== null ? { default: v } : {}) });
    }
    for (const [key, t] of typed) if (!(key in config)) fields.push(t);
    fields.sort((a, b) => a.key.localeCompare(b.key));
    await writeJsonAtomic(cacheFile, { version, fields });
    return { source: 'codex app-server', version, fields };
  }

  /** The fields shown for `tool`: featured first (with MambaBot's labels), then the rest. */
  async view(tool, { search = '' } = {}) {
    if (!CLI_TOOLS[tool]?.settings) throw Object.assign(new Error('这个 CLI 没有可调的设置'), { status: 404 });
    if (!this.available(tool)) throw Object.assign(new Error(`本机没有可用的 ${CLI_TOOLS[tool].name}`), { status: 409 });
    const s = await this.schema(tool);
    const values = this.values[tool] || {};
    const all = this.offered(tool, s.fields);
    const byKey = new Map(all.map((f) => [f.key, f]));
    const featured = (FEATURED[tool] || []).map((k) => this.featuredField(tool, k, byKey)).filter(Boolean);
    const shown = new Set(featured.map((f) => f.key).concat(COMPACT_AT[tool] && featured.some((f) => f.key === COMPACT_KEY) ? [COMPACT_AT[tool].key] : []));
    const q = String(search || '').trim().toLowerCase();
    const rest = all.filter((f) => !shown.has(f.key) && (!q || f.key.toLowerCase().includes(q) || f.description.toLowerCase().includes(q)));
    const withValue = (f) => ({ ...f, ...(values[f.key] !== undefined ? { value: values[f.key] } : {}) });
    return {
      tool, name: CLI_TOOLS[tool].name, version: s.version, source: s.source, fetchedAt: s.fetchedAt || null,
      featured: featured.map(withValue), fields: rest.map(withValue), total: all.length,
      changed: Object.keys(values).length,
    };
  }

  offered(tool, fields) {
    return fields.filter((f) => !DENY.test(f.key) && !ENV_DENY.test(f.key) && !ADMIN_ONLY.test(f.description || ''))
      .map((f) => (this.hints[`${tool}:${f.key}`] ? { ...f, ...this.hints[`${tool}:${f.key}`]() } : f));
  }

  featuredField(tool, key, byKey) {
    if (key === COMPACT_KEY) {
      const c = COMPACT_AT[tool];
      if (!c || !byKey.has(c.key)) return null;
      return { key, type: 'integer', min: c.min, max: c.max, unit: '%', label: LABELS[key], hint: HINTS[key], description: byKey.get(c.key).description, maps: c.key };
    }
    if (key === DEFAULT_EFFORT_KEY && tool === 'agy') {
      const hint = this.hints[`${tool}:${key}`]?.() || {};
      return {
        key, type: 'enum', enum: DEFAULT_EFFORT_LEVELS, ...hint,
        label: LABELS[key], hint: HINTS[key],
        description: 'Antigravity 模型未单独指定推理强度时的默认档位；模型不支持该档位时自动回落到最接近档位。',
      };
    }
    const f = byKey.get(key);
    return f ? { ...f, label: LABELS[key] || key, hint: HINTS[key] || '' } : null;
  }

  /** The field `key` of `tool`, by its own name or the label MambaBot shows. */
  async field(tool, key) {
    const v = await this.view(tool);
    const k = String(key || '').trim();
    const all = [...v.featured, ...v.fields];
    return all.find((f) => f.key === k) || all.find((f) => f.label === k)
      || (/^(compactAt|compact_at|compact)$/i.test(k) ? all.find((f) => f.key === COMPACT_KEY) : null)
      || (/^(defaultEffort|default_effort|effortLevel|effort)$/i.test(k) ? all.find((f) => f.key === DEFAULT_EFFORT_KEY) : null);
  }

  /**
   * Sets (or with null resets) one setting; the CLI checks it where it can. Throws a plain reason
   * when the key is not offered or the value does not fit.
   */
  async set(tool, key, value) {
    const f = await this.field(tool, key);
    if (!f) throw Object.assign(new Error(`${CLI_TOOLS[tool].name} 没有叫「${key}」的设置`), { status: 400 });
    let v;
    try { v = coerce(f, value); } catch (err) { throw Object.assign(new Error(`${f.label || f.key}：${err.message}`), { status: 400 }); }
    const next = { ...this.values[tool] };
    if (v === null) delete next[f.key]; else next[f.key] = v;
    await this.check(tool, next);
    const before = this.values[tool];
    this.values[tool] = next;
    try {
      if (tool === 'agy') await this.writeAgy(before, next);
      await writeJsonAtomic(this.file, this.values);
    } catch (err) {
      this.values[tool] = before;
      throw err;
    }
    this.onChange?.(tool);
    return { tool, key: f.key, label: f.label || f.key, value: v };
  }

  /** The CLI's own check of a full set of values: Codex writes them to a scratch config, Antigravity parses them. */
  async check(tool, values) {
    if (tool === 'codex') {
      const edits = Object.entries(this.codexConfig(values) || {}).map(([keyPath, value]) => ({ keyPath, value, mergeStrategy: 'replace' }));
      if (!edits.length) return;
      let client;
      try { client = await this.scratchCodex(); } catch { return; }
      try {
        await client.request('config/batchWrite', { edits }, 15000);
      } catch (err) {
        if (/unsupported|not found|-32601/i.test(err.message)) return;
        throw Object.assign(new Error(`Codex 不接受这个设置：${String(err.message).replace(/^Invalid configuration:\s*/i, '').split('\n')[0]}`), { status: 400 });
      } finally { await client.close(); }
    }
    if (tool === 'agy') {
      const native = this.agyNativeValues(values);
      if (!Object.keys(native).length) return;
      const env = { ...process.env, HOME: join(this.dir, 'agy-home'), AGY_CLI_DISABLE_AUTO_UPDATE: '1', NO_COLOR: '1' };
      await mkdir(env.HOME, { recursive: true, mode: 0o700 });
      const r = await this.run(this.cfg.geminiBin, [...(this.cfg.geminiPrefixArgs || []), '--settings', JSON.stringify(nest(native)), ...CLI_TOOLS.agy.settings.check], { env, timeout: 15000 });
      const m = String(r.out).match(/--settings:\s*(.+)/);
      if (m) throw Object.assign(new Error(`Antigravity 不接受这个设置：${m[1].trim().slice(0, 200)}`), { status: 400 });
    }
  }

  /** Native `agy` settings.json keys only (excludes MambaBot-managed virtual keys like `@defaultEffort`). */
  agyNativeValues(values = this.values.agy) {
    return Object.fromEntries(Object.entries(values || {}).filter(([k]) => !k.startsWith('@')));
  }

  /** Default reasoning effort for Antigravity models when a chat/task leaves effort on 「默认」. */
  agyDefaultEffort(values = this.values.agy) {
    const v = values?.[DEFAULT_EFFORT_KEY];
    return typeof v === 'string' && v ? v : null;
  }

  /** Antigravity reads its settings file at start: MambaBot's keys go there, the CLI's own stay. */
  async writeAgy(before, next) {
    const prev = this.agyNativeValues(before);
    const curr = this.agyNativeValues(next);
    if (!Object.keys(prev).length && !Object.keys(curr).length) return;
    for (const dir of this.agyDirs()) {
      const file = join(dir, 'antigravity-cli', 'settings.json');
      const text = await readFile(file, 'utf8').catch(() => '');
      let cur = {};
      try { cur = text.trim() ? JSON.parse(text) : {}; } catch { throw new Error(`${file} 不是有效的 JSON，先修好它再改设置`); }
      for (const k of Object.keys(prev)) if (!(k in curr)) delete cur[k];
      Object.assign(cur, curr);
      await writeTextAtomic(file, `${JSON.stringify(cur, null, 2)}\n`);
    }
  }

  /** `compactAt` in percent → Claude Code's auto-compact window in tokens for a model of `window`. */
  claudeValues(values = this.values.claude, { window = 0 } = {}) {
    const out = { ...values };
    const pct = out[COMPACT_KEY];
    delete out[COMPACT_KEY];
    if (pct && window > 0) out[COMPACT_AT.claude.key] = String(Math.max(100000, Math.round((window * pct) / 100)));
    return out;
  }

  /** `--settings <json>` for a Claude Code reply (merges per-reply overrides into one flag). */
  claudeArgs({ window = 0, overrides = null } = {}) {
    const base = nest(this.claudeValues(this.values.claude, { window }));
    const merged = overrides && typeof overrides === 'object' ? { ...base, ...overrides } : base;
    if (base.env && overrides?.env) merged.env = { ...base.env, ...overrides.env };
    return Object.keys(merged).length ? ['--settings', JSON.stringify(merged)] : [];
  }

  /** A Codex thread's `config` (dotted keys, as Codex takes them), or null. */
  codexConfig(values = this.values.codex) {
    const out = { ...values };
    if (out[COMPACT_KEY] !== undefined) {
      out[COMPACT_AT.codex.key] = out[COMPACT_KEY];
      delete out[COMPACT_KEY];
    }
    return Object.keys(out).length ? out : null;
  }

  /** For the context ring: per CLI, whether 「压缩时机」 can be set and what it is. */
  async compactSummary() {
    const out = {};
    for (const tool of Object.keys(FEATURED)) {
      if (!this.available(tool)) continue;
      const v = await this.view(tool).catch(() => null);
      const f = v?.featured.find((x) => x.key === COMPACT_KEY);
      const off = v?.featured.find((x) => x.key === 'autoCompactEnabled');
      out[tool] = { name: CLI_TOOLS[tool].name, supported: Boolean(f), value: f?.value ?? null, canOff: Boolean(off), off: off?.value === false };
      if (tool === 'codex' && this.values.codex?.model_auto_compact_token_limit) out[tool].tokenLimit = this.values.codex.model_auto_compact_token_limit;
    }
    return out;
  }
}
