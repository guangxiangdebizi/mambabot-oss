import { access, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import {
  CLI_TOOLS, UPDATE_TIMEOUT, binVersion, compareVersions, discoverBins, installManaged, installMethod, npmInstallArgs,
  npmManifest, npmRegistries, parseVersion, pruneManaged, runCommand, stagedSelfUpdate, versionDir, whichBin,
} from './cli-tools.js';
import { CodexService } from './codex.js';
import { GeminiService } from './gemini.js';
import { ModelCatalog } from './models.js';
import { REMOTE_BIN } from './runtimes.js';
import { acpAdapter } from './acp-adapters.js';
import { fingerprint, recoveryOptions, recoverCli } from './cli-recovery.js';

// Keeps the AI CLIs current so a model can be used as soon as its provider ships it (only an
// up-to-date CLI lists it). Every few hours, and when the owner refreshes the model list:
// compare each CLI with its latest release, put the new version beside the old one, check it
// starts and lists models (no model call), and only then let new replies use it. A version that
// fails is remembered and skipped until a newer one is out. Afterwards the model lists are read
// again; a model never seen before is noted once (inbox, a 「新」 mark in the picker), and the
// default for new chats follows the CLI's new default model when it was on the old default.

const FIRST_CHECK_MS = 2 * 60 * 1000;
const INTERVAL_MS = 6 * 60 * 60 * 1000;
const LATEST_TTL_MS = 30 * 60 * 1000;
const SELF_UPDATE_EVERY_MS = 20 * 60 * 60 * 1000;
const FRESH_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SEEN = 400;
const BIN_FIELD = { claude: 'claudeBin', codex: 'codexBin', agy: 'geminiBin', gemini: 'geminiBin' };
// Not the new version's fault: try again next time instead of marking it bad.
const TRANSIENT = /timeout|超时|ETIMEDOUT|ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed|socket|401|403|unauthori[sz]ed|not logged|login|登录|token|limit|quota|额度|内存不足|磁盘空间不足/i;

const exists = (p) => access(p).then(() => true, () => false);
const firstLine = (s) => String(s || '').trim().split('\n').pop()?.slice(0, 160) || '';

/**
 * Before the runtimes are built: each CLI runs from the copy this updater switched to last
 * (unless the owner has since named another one), and CLIs nobody named are looked for.
 */
export async function prepareClis(cfg, log = console, { env = process.env, discover = discoverBins } = {}) {
  cfg.cliSeeds = { claudeBin: cfg.claudeBin || '', codexBin: cfg.codexBin || '', geminiBin: cfg.geminiBin || '' };
  const state = await readJson(join(cfg.configDir, 'cli-tools.json'), null);
  for (const [tool, s] of Object.entries(state?.tools || {})) {
    const field = BIN_FIELD[tool];
    if (field && s?.bin && (s.seedBin || '') === cfg.cliSeeds[field] && await exists(s.bin)) cfg[field] = s.bin;
  }
  if (cfg.autoCheckServices === false || cfg.discoverClis === false) return;
  const needs = { claude: !(await exists(cfg.claudeBin || '')), codex: !cfg.codexBin, gemini: !cfg.geminiBin };
  if (!Object.values(needs).some(Boolean)) return;
  const found = await discover({ env }).catch(() => ({}));
  if (needs.claude && found.claude) cfg.claudeBin = found.claude;
  if (needs.codex && found.codex) cfg.codexBin = found.codex;
  if (needs.gemini && (found.agy || found.gemini)) cfg.geminiBin = found.agy || found.gemini;
  for (const k of Object.keys(found)) if (needs[k === 'agy' ? 'gemini' : k]) log.info?.(`找到 ${CLI_TOOLS[k].name}：${found[k]}`);
}

export class CliUpdater {
  constructor({ cfg, log = console, fetchImpl = fetch, now = () => Date.now(), install = installManaged, prune = pruneManaged,
    staged = stagedSelfUpdate, run = runCommand, version = binVersion, verifier = null }) {
    Object.assign(this, { cfg, log, fetchImpl, now, install, prune, staged, run, version });
    this.verifyImpl = verifier;
    this.file = join(cfg.configDir, 'cli-tools.json');
    this.root = cfg.cliRoot;
    this.state = { tools: {}, seenModels: {}, firstSeen: {}, defaults: {} };
    this.status = new Map(); // id → { state, message }
    this.latest = new Map(); // npm package → { version, at }
    this.running = null;
    this.timers = [];
  }

  get autoUpdate() { return this.cfg.cliAutoUpdate !== false; }

  /** `rt`: runtime manager; `getPrefs`/`setPrefs`: defaults of new chats; `isBusy(id)`: a reply runs there. */
  attach({ rt, catalog, notifications = null, getPrefs = () => ({}), setPrefs = async () => {}, isBusy = () => false }) {
    Object.assign(this, { rt, catalog, notifications, getPrefs, setPrefs, isBusy });
    catalog.isFresh = (m) => this.isFresh(m);
    return this;
  }

  async load() {
    const saved = await readJson(this.file, null);
    for (const k of Object.keys(this.state)) if (saved?.[k] && typeof saved[k] === 'object') this.state[k] = saved[k];
    return this;
  }

  save() { return writeJsonAtomic(this.file, this.state).catch((err) => this.log.warn?.('保存 CLI 状态失败', err.message)); }

  schedule() {
    if (this.cfg.autoCheckServices === false) return;
    const tick = () => this.checkAll().catch((err) => this.log.warn?.('CLI 更新检查失败', err.message));
    this.timers.push(setTimeout(tick, FIRST_CHECK_MS), setInterval(tick, INTERVAL_MS + Math.floor(Math.random() * INTERVAL_MS * 0.1)));
    for (const t of this.timers) t.unref?.();
  }

  stop() { for (const t of this.timers) clearTimeout(t); this.timers = []; }

  isFresh(m) {
    const at = this.state.firstSeen[m?.resolvedModel || m?.value];
    return Boolean(at && this.now() - at < FRESH_MS);
  }

  /** The CLIs in use here (a test's fake CLI excluded) and on the owner's other computers. */
  targets() {
    const out = [];
    const { cfg } = this;
    if (cfg.claudeBin && !(cfg.claudePrefixArgs || []).length) out.push({ id: 'claude', tool: 'claude', host: null, bin: cfg.claudeBin });
    if (cfg.codexBin && !(cfg.codexPrefixArgs || []).length) out.push({ id: 'codex', tool: 'codex', host: null, bin: cfg.codexBin });
    if (cfg.geminiBin && !(cfg.geminiPrefixArgs || []).length) {
      const tool = this.rt?.gemini?.flavor === 'gemini-cli' ? 'gemini' : 'agy';
      out.push({ id: tool, tool, host: null, bin: cfg.geminiBin });
    }
    // There: `id` is the service (`gemini@pc`), `tool` the CLI (`agy`).
    for (const h of this.rt?.remoteHosts?.items || []) {
      for (const p of h.tools || []) if (!acpAdapter(p)) out.push({ id: `${p}@${h.host}`, tool: REMOTE_BIN[p] || p, provider: p, host: h.host, hostName: h.name });
    }
    return out;
  }

  itemOf(t) {
    const s = this.state.tools[t.id] || {};
    const st = this.status.get(t.id) || {};
    const remoteVer = t.host ? this.rt?.remoteHosts?.view(this.rt.remoteHosts.get(t.host))?.tools?.[t.provider]?.version : null;
    // Before the first check: what the services read when they started.
    const live = t.host ? null : t.tool === 'codex' ? this.rt?.codex?.version
      : t.tool === 'claude' ? this.rt?.accountService?.(null)?.data?.version : this.rt?.gemini?.version;
    const version = remoteVer || s.version || parseVersion(live) || null;
    const latest = s.latest || null;
    return {
      id: t.id, tool: t.tool, host: t.host, hostName: t.hostName || null, name: CLI_TOOLS[t.tool].name,
      version, latest, upToDate: Boolean(version && (!latest || compareVersions(version, latest) >= 0)),
      state: st.state || (s.lastError ? 'error' : 'idle'), message: st.message || s.lastError || '',
      checkedAt: s.checkedAt || null, updatedAt: s.updatedAt || null,
    };
  }

  view() { return { autoUpdate: this.autoUpdate, checking: Boolean(this.running), items: this.targets().map((t) => this.itemOf(t)) }; }

  recoveryOptions() { return recoveryOptions(this); }
  recover(body) { return recoverCli(this, body, BIN_FIELD[body.id]); }

  /** One line per CLI for 版本与更新 › 运行环境: `0.177.3 · 最新`. */
  summary() {
    return this.view().items.map((i) => ({
      name: `${i.name}${i.host ? `（${i.hostName || i.host}）` : ''}`,
      version: [i.version || '未知版本', statusText(i)].filter(Boolean).join(' · '),
    }));
  }

  /** The CLI behind a provider row of Settings (`claude`, `codex`, `gemini`, `codex@host`). */
  forProvider(id) {
    const s = String(id || '');
    const t = this.targets().find((x) => x.id === s || (s.startsWith('gemini') && !s.includes('@') && !x.host && (x.tool === 'agy' || x.tool === 'gemini'))
      || (s.startsWith('codex:') && x.id === 'codex')
      || (s.startsWith('claude') && !s.includes('@') && x.id === 'claude'));
    if (!t) return null;
    const i = this.itemOf(t);
    return { name: i.name, version: i.version, latest: i.latest, state: i.state, text: [i.version ? `${i.name} ${i.version}` : '', statusText(i)].filter(Boolean).join(' · ') };
  }

  /** Every CLI in turn (one download at a time on a small server). */
  checkAll({ update = this.autoUpdate, manual = false } = {}) {
    if (this.recovering) return Promise.resolve(this.view());
    if (this.running) return this.running;
    const work = (async () => {
      for (const t of this.targets()) {
        try {
          await this.checkOne(t, { update, manual });
        } catch (err) {
          this.record(t.id, { lastError: err.message });
          this.log.warn?.(`${t.id} 更新失败：${err.message}`);
        } finally {
          this.status.delete(t.id);
        }
      }
      await this.noteModels();
      await this.save();
    })();
    this.running = work.finally(() => { this.running = null; }).then(() => this.view());
    return this.running;
  }

  setStatus(id, state, message = '') { this.status.set(id, { state, message }); }

  record(id, patch) { this.state.tools[id] = { ...(this.state.tools[id] || {}), ...patch }; }

  registries() { return npmRegistries(this.cfg.npmMirrors || []); }

  async latestOf(tool) {
    const pkg = CLI_TOOLS[tool].npm;
    if (!pkg) return null;
    const hit = this.latest.get(pkg);
    if (hit && this.now() - hit.at < LATEST_TTL_MS) return hit.version;
    const m = await npmManifest(pkg, 'latest', { registry: this.registries(), fetchImpl: this.fetchImpl });
    this.latest.set(pkg, { version: m.version, at: this.now() });
    return m.version;
  }

  async checkOne(t, { update, manual }) {
    this.setStatus(t.id, 'checking', '正在检查新版本…');
    const s = this.state.tools[t.id] || {};
    const latest = await this.latestOf(t.tool).catch(() => null);
    const current = t.host ? await this.remoteVersion(t) : await this.version(t.bin);
    this.record(t.id, { version: current, latest: latest || current, checkedAt: new Date(this.now()).toISOString(), lastError: null });
    const behind = Boolean(latest && current && compareVersions(latest, current) > 0 && s.badVersion !== latest);
    if (!update || (s.pausedVersion && s.pausedVersion === latest)) return;
    if (t.host) {
      // There: Claude Code's own updater (made to run beside a running Claude), Codex through npm,
      // Antigravity's own updater (no release feed to compare with: asked now and then).
      const self = !CLI_TOOLS[t.tool].npm && Boolean(CLI_TOOLS[t.tool].selfUpdate);
      if (self && !manual && this.now() - (s.selfCheckedAt || 0) < SELF_UPDATE_EVERY_MS) return;
      if ((behind || self) && !this.isBusy(t.id)) {
        if (self) this.record(t.id, { selfCheckedAt: this.now() });
        await this.updateRemote(t, latest);
      }
      return;
    }
    if (t.tool === 'agy') {
      if (!manual && this.now() - (s.selfCheckedAt || 0) < SELF_UPDATE_EVERY_MS) return;
      this.record(t.id, { selfCheckedAt: this.now() });
      return this.updateStaged(t, current);
    }
    if (!behind) return;
    const how = await installMethod(t.tool, t.bin, this.root);
    if (how.method === 'npm') return this.updateNpm(t, latest, current, how);
    if (CLI_TOOLS[t.tool].managed && (how.method === 'managed' || how.method === 'manual')) return this.updateManaged(t, latest, current);
  }

  async remoteVersion(t) {
    const st = await this.rt.remoteHosts.probe(t.host, { force: true });
    return st.tools?.[t.provider]?.version || null;
  }

  /** Claude Code, Codex: the new version beside the old one; new replies move over once it works. */
  async updateManaged(t, latest, current) {
    this.setStatus(t.id, 'updating', `正在下载 ${latest}…`);
    const bin = await this.install(t.tool, latest, this.root, { fetchImpl: this.fetchImpl, registry: this.registries() });
    this.setStatus(t.id, 'updating', `正在验证 ${latest}…`);
    await this.verifyOrMark(t, latest, bin);
    await this.switchTo(t, bin, latest, current);
  }

  /** Antigravity: its own updater, run on a copy; a newer copy is checked and then used. */
  async updateStaged(t, current) {
    this.setStatus(t.id, 'updating', '正在检查更新…');
    const res = await this.staged(t.tool, t.bin, this.root, { before: current });
    if (!res.bin) return;
    this.record(t.id, { latest: res.version });
    await this.verifyOrMark(t, res.version, res.bin);
    await this.switchTo(t, res.bin, res.version, current);
  }

  /** Throws (and remembers the version as bad unless the cause is passing) when `bin` does not work. */
  async verifyOrMark(t, version, bin) {
    try {
      await this.verify(t.tool, bin);
    } catch (err) {
      if (!TRANSIENT.test(err.message)) this.record(t.id, { badVersion: version });
      throw new Error(`${CLI_TOOLS[t.tool].name} ${version} 没有通过检查，继续用当前版本：${firstLine(err.message)}`);
    }
  }

  /** Starts `bin` the way replies do and reads account + models; no model call is made. */
  async verify(tool, bin) {
    if (this.verifyImpl) return this.verifyImpl(tool, bin);
    const dir = join(this.root, '.verify');
    await mkdir(dir, { recursive: true });
    if (tool === 'codex') {
      const svc = new CodexService({ ...this.cfg, codexBin: bin, configDir: dir });
      await svc.refresh();
      if (!svc.models.length) throw new Error('没有返回模型列表');
      return svc.models;
    }
    if (tool === 'claude') {
      const cat = new ModelCatalog({ cfg: { ...this.cfg, claudeBin: bin, claudePrefixArgs: [], dataDir: dir }, log: this.log });
      cat.claudeDir = this.rt?.claudeDir || (() => undefined);
      await cat.refresh('claude');
      return cat.models;
    }
    const live = this.rt?.geminiService?.(null);
    const svc = new GeminiService({ ...this.cfg, geminiBin: bin }, { dir: live?.dir || this.cfg.geminiDir, accountId: live?.accountId });
    await svc.refresh();
    if (!svc.models.length) throw new Error('没有返回模型列表');
    return svc.models;
  }

  /** New replies use `bin` from now on; a reply already running keeps its own binary. */
  async switchTo(t, bin, version, before) {
    const field = BIN_FIELD[t.tool];
    const old = this.cfg[field];
    const digest = await fingerprint(this.root, t.tool, old, before);
    this.cfg[field] = bin;
    this.record(t.id, {
      bin, seedBin: this.cfg.cliSeeds?.[field] ?? old, version, latest: version, badVersion: null, lastError: null,
      updatedAt: new Date(this.now()).toISOString(), pausedVersion: null,
      previous: { bin: old, version: before, ...(digest ? { sha256: digest } : {}) },
    });
    await this.save();
    try {
      await this.refreshLocal(t.tool);
    } catch (err) {
      if (TRANSIENT.test(err.message)) return;
      this.cfg[field] = old;
      this.record(t.id, { bin: old, version: before, badVersion: version });
      await this.save();
      throw new Error(`${CLI_TOOLS[t.tool].name} ${version} 切换后读取失败，已退回 ${before || '原版本'}：${firstLine(err.message)}`);
    }
    this.log.info?.(`${CLI_TOOLS[t.tool].name} 已更新：${before || '?'} → ${version}`);
    await this.prune(t.tool, this.root, [versionDir(this.root, t.tool, bin), versionDir(this.root, t.tool, old)]).catch(() => {});
  }

  /** The services using `tool` read account and models again (after waiting out a read on the old one). */
  async refreshLocal(tool) {
    const again = async (svc, fn) => { if (svc?.probing) await svc.probing.catch(() => {}); return fn(); };
    if (tool === 'claude') return again(this.catalog, () => this.catalog.refresh('claude'));
    if (tool === 'codex') {
      const accounts = this.rt.visibleCodexAccounts?.() || [];
      const svcs = accounts.length ? accounts.map((a) => this.rt.codexService(a.id)) : [this.rt.codex];
      return Promise.all(svcs.map((svc) => again(svc, () => svc.refresh())));
    }
    const accounts = this.rt.visibleGeminiAccounts?.() || [];
    const svcs = accounts.length ? accounts.map((a) => this.rt.geminiService(a.id)) : [this.rt.gemini];
    return Promise.all(svcs.map((svc) => again(svc, () => svc.refresh())));
  }

  /** npm installs (a host where the owner ran `npm i -g …`): npm replaces it, undone when it fails. */
  async updateNpm(t, latest, before, how) {
    if (this.isBusy(t.id) && process.platform === 'win32') return;
    const pkg = CLI_TOOLS[t.tool].npm;
    const npm = await whichBin('npm') || join(dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
    this.setStatus(t.id, 'updating', `正在用 npm 更新到 ${latest}…`);
    const r = await this.run(npm, npmInstallArgs(pkg, latest, how), { timeout: UPDATE_TIMEOUT });
    if (r.code !== 0) throw new Error(`npm 更新失败：${firstLine(r.out) || r.code}`);
    try {
      await this.refreshLocal(t.tool);
      this.record(t.id, { version: latest, updatedAt: new Date(this.now()).toISOString(), previous: { version: before } });
    } catch (err) {
      if (TRANSIENT.test(err.message)) return;
      if (before) await this.run(npm, npmInstallArgs(pkg, before, how), { timeout: UPDATE_TIMEOUT });
      this.record(t.id, { badVersion: latest });
      throw new Error(`${CLI_TOOLS[t.tool].name} ${latest} 读取模型失败，已装回 ${before}：${firstLine(err.message)}`);
    }
  }

  async updateRemote(t, latest) {
    const name = t.hostName || t.host;
    const label = CLI_TOOLS[t.tool].name;
    const host = this.rt.remoteHosts.get(t.host);
    const tools = [...(host?.tools || [])];
    this.setStatus(t.id, 'updating', latest ? `正在更新到 ${latest}…` : '正在检查更新…');
    const res = await this.rt.remoteHosts.updateTool(t.host, t.tool, {
      pkg: CLI_TOOLS[t.tool].npm, version: latest, self: CLI_TOOLS[t.tool].selfUpdate || null,
      busyOk: Boolean(CLI_TOOLS[t.tool].selfWhileRunning), registries: this.registries(),
    });
    if (res.error === 'busy') return; // in use there right now: next round
    if (res.error === 'not_installed') throw new Error(`「${name}」上已经找不到 ${label}`);
    if (res.method === 'manual') throw new Error(`「${name}」上的 ${label} 不是用 npm 或它自带的更新装的，没法自动更新`);
    if (!res.ok) throw new Error(`「${name}」上的更新没有成功：${firstLine(res.error || res.out)}`);
    await this.rt.remoteHosts.probe(t.host, { force: true }).catch(() => {});
    if (host && !host.tools.includes(t.provider)) {
      // Never let one bad probe move this computer's chats elsewhere: keep it and try again.
      host.tools = tools;
      await this.rt.remoteHosts.save();
      throw new Error(`更新后在「${name}」上没找到 ${label}，下一轮再试`);
    }
    this.record(t.id, { version: res.after || res.before });
    if (res.after && res.after !== res.before) {
      this.record(t.id, { updatedAt: new Date(this.now()).toISOString(), previous: { version: res.before } });
      await this.rt.remoteSvcs.refresh(t.id, { force: true, manual: true }).catch(() => {});
    }
  }

  /**
   * Models a service never offered before: noted once across all services (the first look at a
   * service only records), marked 「新」 for a week, and the new chats' default follows the
   * CLI's default when it was on the old one.
   */
  async noteModels() {
    const list = (this.rt?.runtimeList?.() || []).filter((r) => !r.agent); // an agent on another platform has no models of its own
    for (const r of list) {
      const models = r.models || [];
      if (!models.length) continue;
      const idOf = (m) => m.resolvedModel || m.value;
      const seen = this.state.seenModels[r.id];
      this.state.seenModels[r.id] = [...new Set([...(seen || []), ...models.map(idOf)])].slice(-MAX_SEEN);
      const fresh = seen ? models.filter((m) => !seen.includes(idOf(m)) && !this.state.firstSeen[idOf(m)]) : [];
      for (const m of models) if (!seen && !this.state.firstSeen[idOf(m)]) this.state.firstSeen[idOf(m)] = 1;
      for (const m of fresh) this.state.firstSeen[idOf(m)] = this.now();
      const moved = await this.followDefault(r);
      if (!fresh.length && !moved) continue;
      const names = fresh.map((m) => m.displayName || m.value);
      await this.notifications?.dispatch({
        kind: 'models_new', severity: 'low',
        title: names.length ? `${r.name} 有新模型：${names.slice(0, 3).join('、')}${names.length > 3 ? ` 等 ${names.length} 个` : ''}` : `${r.name} 的默认模型换成了 ${moved}`,
        body: moved ? `新对话默认改用 ${moved}；已有对话和定时任务保持原来的模型。` : '已经可以在模型选择里直接选用。',
      }).catch(() => {});
    }
  }

  /** When the CLI's default model changed and new chats were on the old default, they follow. */
  async followDefault(r) {
    const key = r.id;
    const svc = this.rt.serviceOf?.(key);
    const now = svc?.defaultModel;
    const was = this.state.defaults[key];
    if (now && now !== 'default') this.state.defaults[key] = now;
    if (!was || !now || was === now || now === 'default') return null;
    const target = (r.models || []).find((m) => m.value === now);
    if (!target) return null;
    const prefs = this.getPrefs() || {};
    const effortOk = (e) => (e && target.efforts?.includes(e) ? e : null);
    let next = null;
    const local = !prefs.remoteRuntime && !r.machine && (key === (prefs.provider || 'claude') || key.startsWith(`${prefs.provider}:`));
    if (local && prefs.model === was) next = { ...prefs, model: now, effort: effortOk(prefs.effort) };
    // Saved per service (`codex`, `gemini`) or per computer (`codex@host`).
    for (const k of new Set([key, r.machine ? null : r.provider].filter(Boolean))) {
      if (prefs.providerModels?.[k]?.model !== was) continue;
      const base = next || prefs;
      next = { ...base, providerModels: { ...base.providerModels, [k]: { model: now, effort: effortOk(prefs.providerModels[k].effort) } } };
    }
    if (!next) return null;
    await this.setPrefs(next);
    return target.displayName || now;
  }

  /** Problems worth the owner's attention (Doctor). */
  problems() {
    return this.view().items.filter((i) => i.state === 'error' && i.message).map((i) => ({ id: i.id, name: i.name, host: i.hostName, message: i.message }));
  }
}

function statusText(i) {
  if (i.state === 'checking' || i.state === 'updating') return i.message;
  if (i.state === 'error') return `更新失败：${i.message}`;
  if (!i.version) return '';
  if (i.latest && !i.upToDate) return `可更新到 ${i.latest}`;
  return i.latest ? '最新' : '';
}
