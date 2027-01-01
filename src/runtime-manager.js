// Multi-provider, multi-account & remote runtime orchestration extracted from src/server.js
// so server.js stays slim and within architectural line-count guardrails. Pure domain module
// with zero HTTP/route imports.
import { rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { GeminiService } from './gemini.js';
import { GeminiLogin, accountLabel, baseAccounts, profilesRoot, scanProfiles } from './gemini-accounts.js';
import { CodexService } from './codex.js';
import { canPoolService } from './task-pool-config.js';
import {
  AUTH_FILE, CodexLogin, baseCodexAccounts, codexAccountLabel, codexIdentity, codexProfilesRoot, insideCodexProfiles, scanCodexProfiles,
} from './codex-accounts.js';
import { AGENT_PROVIDER, PROVIDERS, catalogKey, idOfRuntime, isAgent, machineField, parseRuntime, runtimeId, withAlias } from './runtimes.js';
import { REMOTE_FEATURES, RemoteHosts, RemoteServices, TOOL_NAME, shortVersion } from './remote-runtimes.js';
import { AccountService } from './account.js';
import { sharesProjects } from './claude-accounts.js';
import { pathTo } from './store.js';
import { ACP_ADAPTERS, ACP_FEATURES, acpAdapter } from './acp-adapters.js';
import { AcpService } from './acp-service.js';
import { resolveServiceTier, semverGte } from './vendor-caps.js';

const RECHECK_FAILED_MS = 10 * 60 * 1000;
const RECHECK_ACCOUNT_MS = 30 * 1000;
const RECHECK_UNSIGNED_MS = 10 * 60 * 1000;

export const FEATURES = {
  ...ACP_FEATURES,
  claude: { compact: true, btw: true, context: true, commands: true, liveSteer: true },
  codex: { compact: true, btw: true, context: true, commands: true, liveSteer: true },
  gemini: { compact: true, btw: true, context: true, commands: true, liveSteer: true },
  // One text out, one answer back. What the others all have is named here because this one has not: a
  // model to choose, files, a message while it runs, a session here (context, spend, permissions, a
  // handoff document), a quota that can be read, new chats by default.
  [AGENT_PROVIDER]: {
    compact: false, btw: false, context: false, commands: false, liveSteer: false,
    model: false, files: false, followup: false, session: false, quota: false, standard: false,
  },
};

/** @param agents  WebhookAgents: the owner's agents on other platforms, each a service of its own */
export async function createRuntimeManager({ cfg, log, catalog, getPrefs, agents }) {
  // Antigravity accounts (gemini-accounts.js): the primary profile (id null) plus every signed-in
  // profile found on disk. `cfg.geminiAccounts` becomes this live list, read by hostfiles.js,
  // cli-settings.js and extension-catalog.js, and grows when an account is added at runtime.
  const geminiAccounts = baseAccounts(cfg, cfg.geminiAccounts || []);
  cfg.geminiAccounts = geminiAccounts;
  for (const dir of cfg.geminiBin ? await scanProfiles(profilesRoot(cfg)) : []) {
    if (!geminiAccounts.some((a) => a.dir === dir)) geminiAccounts.push({ id: dir, name: basename(dir), dir, managed: true });
  }
  const geminiServices = new Map(geminiAccounts.map((a) => [a.id, new GeminiService(cfg, { dir: a.dir, accountId: a.id })]));
  const gemini = geminiServices.get(null);
  // Codex accounts / ChatGPT Team workspaces (codex-accounts.js): primary (id null) plus AW_CODEX_ACCOUNTS
  // and managed profiles under `<codexHome>-profiles/*`. Deduplicated by workspace account_id so one
  // ChatGPT email can hold multiple Team workspaces side by side.
  const codexAccounts = baseCodexAccounts(cfg, cfg.codexProvider ? [] : cfg.codexAccounts || []);
  cfg.codexAccounts = codexAccounts;
  for (const dir of cfg.codexBin && !cfg.codexProvider ? await scanCodexProfiles(codexProfilesRoot(cfg)) : []) {
    if (!codexAccounts.some((a) => a.dir === dir)) codexAccounts.push({ id: dir, name: basename(dir), dir, managed: true });
  }
  const codexServices = new Map(codexAccounts.map((a) => [a.id, new CodexService(cfg, { dir: a.dir, accountId: a.id })]));
  const codex = codexServices.get(null);
  const external = new Map(ACP_ADAPTERS.filter((d) => cfg.acpProviders?.includes(d.id))
    .map(({ id }) => [id, new AcpService(cfg, id)]));
  catalog.external = external;
  if (cfg.geminiBin) {
    await Promise.all(geminiAccounts.map((a) => geminiServices.get(a.id).load()));
  }
  if (cfg.codexBin) {
    await Promise.all(codexAccounts.map((a) => codexServices.get(a.id).load()));
  }

  // Signed-in profiles. A discovered profile of a Google account already listed is hidden; the
  // primary and configured ones always stay, so chats bound to them keep resolving.
  const visibleGeminiAccounts = () => {
    const seen = new Set(geminiAccounts.filter((a) => !a.managed).map((a) => geminiServices.get(a.id)?.email).filter(Boolean));
    return geminiAccounts.filter((a) => {
      const svc = geminiServices.get(a.id);
      if (!a.primary && svc?.authState === 'logged_out') return false;
      if (!a.managed || !svc?.email) return true;
      if (seen.has(svc.email)) return false;
      seen.add(svc.email);
      return true;
    });
  };
  const primaryGemini = geminiAccounts[0];
  // No id means the primary profile; a profile is also found by its directory (ids of old installs).
  const geminiAccountById = (id) => (!id ? primaryGemini
    : visibleGeminiAccounts().find((a) => a.id === id || a.dir === id) || null);
  const activeGeminiAccount = () => geminiAccountById(getPrefs().geminiAccount) || primaryGemini;
  const geminiService = (accountId = null) => geminiServices.get(geminiAccountById(accountId)?.id ?? null) || gemini;

  /** Adopts a signed-in profile at runtime: `{ email }`, or `{ duplicate }` when that Google account is already listed. */
  const adopting = new Map(); // dir -> promise: the page's sign-in and a re-scan can meet on one profile
  function addGeminiProfile(dir) {
    if (!adopting.has(dir)) adopting.set(dir, adoptGeminiProfile(dir).finally(() => adopting.delete(dir)));
    return adopting.get(dir);
  }
  async function adoptGeminiProfile(dir) {
    const known = geminiAccounts.find((a) => a.dir === dir);
    if (known) return { email: geminiServices.get(known.id)?.email || null };
    const svc = new GeminiService(cfg, { dir, accountId: dir });
    await svc.load();
    if (svc.authState === 'logged_out') throw new Error('这个目录里没有登录信息');
    const dup = svc.email && visibleGeminiAccounts().find((a) => geminiServices.get(a.id)?.email === svc.email);
    if (dup) return { duplicate: svc.email };
    geminiAccounts.push({ id: dir, name: basename(dir), dir, managed: true });
    geminiServices.set(dir, svc);
    await svc.refresh().catch((err) => log.warn('Antigravity 新账号模型列表读取失败', err.message));
    svc.check().catch((err) => log.warn('Antigravity 新账号连接检查失败', err.message));
    log.info(`已添加 Antigravity 账号 ${svc.email || dir}`);
    return { email: svc.email || null };
  }
  let lastScan = 0;
  /** Picks up profiles signed in outside the web page (cheap directory listing, at most every 5 s). */
  async function rescanGeminiProfiles() {
    if (!cfg.geminiBin || Date.now() - lastScan < 5000) return;
    lastScan = Date.now();
    for (const dir of await scanProfiles(profilesRoot(cfg))) {
      if (!geminiAccounts.some((a) => a.dir === dir)) await addGeminiProfile(dir).catch(() => {});
    }
  }
  const geminiLogin = new GeminiLogin(cfg, { onSignedIn: addGeminiProfile, log });
  const geminiDirOf = (accountId = null) => geminiService(accountId).dir;
  const geminiBrand = gemini.flavor === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity';

  const codexMeta = (svc) => (svc ? { accountId: svc.chatgptAccountId, email: svc.email, workspaceName: svc.workspaceName } : null);
  const visibleCodexAccounts = () => {
    const seen = new Set(codexAccounts.filter((a) => !a.managed).map((a) => codexIdentity(codexMeta(codexServices.get(a.id)))).filter(Boolean));
    return codexAccounts.filter((a) => {
      const svc = codexServices.get(a.id);
      if (!a.primary && svc?.authState === 'logged_out') return false;
      const key = codexIdentity(codexMeta(svc));
      if (!a.managed || !key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  const primaryCodex = codexAccounts[0];
  const codexAccountById = (id) => (!id ? primaryCodex
    : visibleCodexAccounts().find((a) => a.id === id || a.dir === id) || null);
  const activeCodexAccount = () => codexAccountById(getPrefs().codexAccount) || primaryCodex;
  const codexService = (accountId = null) => {
    const account = codexAccountById(accountId);
    return account ? codexServices.get(account.id) : null;
  };
  const codexLabel = (a) => codexAccountLabel(a, codexMeta(codexServices.get(a.id)));
  const adoptingCodex = new Map();
  function addCodexProfile(dir) {
    if (!adoptingCodex.has(dir)) adoptingCodex.set(dir, adoptCodexProfile(dir).finally(() => adoptingCodex.delete(dir)));
    return adoptingCodex.get(dir);
  }
  async function adoptCodexProfile(dir) {
    const known = codexAccounts.find((a) => a.dir === dir);
    if (known) {
      const s = codexServices.get(known.id);
      return { email: s?.email || null, workspaceName: s?.workspaceName || null, label: codexLabel(known) };
    }
    const svc = new CodexService(cfg, { dir, accountId: dir });
    await svc.load();
    if (svc.authState === 'logged_out') throw new Error('这个目录里没有 Codex 登录信息');
    await svc.refresh().catch((err) => log.warn('Codex 新空间账号信息读取失败', err.message));
    const key = codexIdentity(codexMeta(svc));
    const dup = key && visibleCodexAccounts().find((a) => codexIdentity(codexMeta(codexServices.get(a.id))) === key);
    if (dup) {
      const ds = codexServices.get(dup.id);
      return { duplicate: key, email: ds?.email || svc.email || null, workspaceName: ds?.workspaceName || svc.workspaceName || null, label: codexLabel(dup) };
    }
    const acct = { id: dir, name: basename(dir), dir, managed: true };
    codexAccounts.push(acct);
    codexServices.set(dir, svc);
    svc.check().catch((err) => log.warn('Codex 新空间连接检查失败', err.message));
    const label = codexLabel(acct);
    log.info(`已添加 Codex 空间 ${label}${svc.email ? `（${svc.email}）` : ''}`);
    return { email: svc.email || null, workspaceName: svc.workspaceName || null, label };
  }
  let lastCodexScan = 0;
  async function rescanCodexProfiles() {
    if (!cfg.codexBin || cfg.codexProvider || codexLogin.child || codexLogin.state.phase === 'committing' || Date.now() - lastCodexScan < 5000) return;
    lastCodexScan = Date.now();
    for (const dir of await scanCodexProfiles(codexProfilesRoot(cfg))) {
      if (!codexServices.has(dir) && !codexAccounts.some((a) => a.dir === dir)) await addCodexProfile(dir).catch(() => {});
    }
  }
  async function removeCodexProfile(id) {
    const idx = codexAccounts.findIndex((a) => a.id === id && a.managed && !a.primary);
    if (idx < 0) return false;
    const acct = codexAccounts[idx];
    const svc = codexServices.get(acct.id);
    if (!insideCodexProfiles(acct.dir, codexProfilesRoot(cfg)) || svc.checking || svc.probing || svc.resetting) return false;
    // A discovered CODEX_HOME can also contain the owner's history and local configuration.
    // Unlink only the sign-in. Never recursively remove a directory discovered on disk.
    codexAccounts.splice(idx, 1);
    try {
      await rm(join(acct.dir, AUTH_FILE), { force: true });
    } catch (err) {
      codexAccounts.splice(idx, 0, acct);
      throw err;
    }
    codexServices.delete(acct.id);
    if (svc.statePath) await rm(svc.statePath, { force: true }).catch(() => {});
    log.info(`已移除 Codex 空间 ${acct.id}`);
    return true;
  }
  const codexLogin = new CodexLogin(cfg, { onSignedIn: addCodexProfile, log });
  const codexHomeOf = (accountId = null) => codexService(accountId)?.dir;

  const provider = () => {
    const p = getPrefs().provider;
    if (external.has(p)) return p;
    return cfg.codexBin && p === 'codex' ? 'codex' : cfg.geminiBin && p === 'gemini' ? 'gemini' : 'claude';
  };
  const providerService = (id = provider()) => {
    const s = String(id || '');
    if (s === 'gemini' || s.startsWith('gemini:')) return geminiService(s.startsWith('gemini:') ? s.slice(7) : null);
    if (s === 'codex' || s.startsWith('codex:')) return codexService(s.startsWith('codex:') ? s.slice(6) : null);
    if (s.startsWith(`${AGENT_PROVIDER}:`)) return agents.service(s.slice(AGENT_PROVIDER.length + 1));
    return external.get(s);
  };
  const providerName = (id = provider()) => id === 'gemini' ? geminiBrand : id === AGENT_PROVIDER ? '外部智能体' : TOOL_NAME[id];

  catalog.provider = provider;
  catalog.gemini = gemini;
  catalog.geminiOf = (accountId) => geminiService(accountId);
  catalog.codex = codex;
  catalog.codexOf = (accountId) => codexService(accountId);
  catalog.agentOf = (id) => agents.service(id);

  const remoteHosts = new RemoteHosts(cfg, log);
  await remoteHosts.load();
  const remoteSvcs = new RemoteServices({ cfg, log, hosts: remoteHosts });
  catalog.remote = remoteSvcs;
  if (cfg.remoteProbe !== false) remoteSvcs.refreshStale();
  if (provider() !== 'claude') await providerService().refresh().catch((err) => log.warn(`${provider()} 初始化失败`, err.message));

  const configured = PROVIDERS.filter((p) => p === 'claude' || (p === 'codex' && cfg.codexBin) || (p === 'gemini' && cfg.geminiBin) || external.has(p));
  const listsReady = Promise.allSettled([
    ...(catalog.probing ? [catalog.probing] : []),
    ...configured.filter((p) => p !== 'claude' && p !== provider())
      .map((p) => providerService(p).refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message))),
    ...(cfg.geminiBin ? visibleGeminiAccounts().filter((a) => !a.primary).map((a) => geminiServices.get(a.id).refresh().catch(() => {})) : []),
    ...(cfg.codexBin ? visibleCodexAccounts().filter((a) => !a.primary).map((a) => codexServices.get(a.id).refresh().catch(() => {})) : []),
  ]);

  function checkLocalServices() {
    if (cfg.autoCheckServices === false) return;
    const svcs = [];
    for (const p of configured) {
      if (p === 'gemini') {
        for (const a of visibleGeminiAccounts()) svcs.push(['gemini', geminiServices.get(a.id)]);
      } else if (p === 'codex') {
        for (const a of visibleCodexAccounts()) svcs.push(['codex', codexServices.get(a.id)]);
      } else if (p !== 'claude') svcs.push([p, providerService(p)]);
    }
    for (const [p, svc] of svcs) {
      if (!svc || svc.checking || svc.availability.state === 'ready') continue;
      const age = Date.now() - Date.parse(svc.availability.checkedAt || 0);
      if (svc.availability.state === 'unknown' || !(age < RECHECK_FAILED_MS)) {
        svc.check().catch((err) => log.warn(`${p} 连接检查失败`, err.message));
      }
    }
  }
  checkLocalServices();

  // Claude accounts on this host: secondary slots confirmed logged out stay hidden until signed in.
  const claudeAccounts = cfg.claudeAccounts || [];
  for (const a of claudeAccounts) a.sharedHistory = await sharesProjects(a, homedir(), cfg.claudeProjectsDir);
  const accountServices = new Map(claudeAccounts.map((a) => [a.id, new AccountService({ cfg, log, catalog, dir: a.dir })]));
  const fallbackAccount = new AccountService({ cfg, log, catalog });
  if (claudeAccounts.length) {
    await Promise.race([
      Promise.allSettled(claudeAccounts.map((a) => accountServices.get(a.id).get())),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  }

  let lastAccountCheck = Date.now();
  function refreshClaudeAccountsLazy() {
    if (!claudeAccounts.length || Date.now() - lastAccountCheck < RECHECK_ACCOUNT_MS) return;
    lastAccountCheck = Date.now();
    for (const [i, a] of claudeAccounts.entries()) {
      const svc = accountServices.get(a.id);
      if (!svc || svc.probing) continue;
      if (i > 0 && svc.authState !== 'ready') askUnsigned(a, svc).catch(() => {});
      else if (i === 0 && !svc.data) svc.get().catch(() => {});
    }
  }
  /** Asking starts a CLI: one that is not signed in is asked again when its sign-in file has changed, and now and then (macOS keeps none). */
  const unsigned = new Map(); // account id -> { stamp, at } of the last question
  async function askUnsigned(a, svc) {
    const stamp = await stat(join(a.dir || join(homedir(), '.claude'), '.credentials.json')).then((s) => s.mtimeMs, () => 0);
    const last = unsigned.get(a.id);
    if (last?.stamp === stamp && Date.now() - last.at < RECHECK_UNSIGNED_MS) return;
    unsigned.set(a.id, { stamp, at: Date.now() });
    await svc.get({ force: true });
  }

  const visibleClaudeAccounts = () => claudeAccounts.filter((a, i) => i === 0 || accountServices.get(a.id)?.authState !== 'logged_out');
  for (const a of visibleClaudeAccounts().filter((x) => !x.sharedHistory)) {
    log.warn(`Claude 账号「${a.name}」没有和默认账号共享 projects 目录，切换到它后旧对话无法续接`);
  }
  const accountById = (id) => visibleClaudeAccounts().find((a) => a.id === id) || null;
  const activeAccount = () => accountById(getPrefs().claudeAccount) || visibleClaudeAccounts()[0] || null;
  const dirOf = (accountId = null) => {
    if (!claudeAccounts.length) return undefined;
    return (accountById(accountId) || activeAccount()).dir;
  };
  const claudeDir = () => dirOf(null);
  const accountService = (accountId = null) => accountServices.get((accountById(accountId) || activeAccount())?.id) || fallbackAccount;
  const claudeAccountLabel = (accountId = null) => {
    const d = accountService(accountId).data?.account;
    if (!d) return '';
    return [d.email, d.plan].filter(Boolean).join(' · ');
  };

  function resolveRuntime(id) {
    const rt = parseRuntime(id);
    if (!rt) return null;
    if (rt.machine) return remoteHosts.get(rt.machine)?.tools?.includes(rt.provider) ? rt : null;
    if (isAgent(rt)) return agents.view(rt.account) ? rt : null;
    if (!configured.includes(rt.provider)) return null;
    if (rt.provider === 'gemini') {
      // `gemini` without an account is the primary profile; the default for new chats is defaultRuntime's.
      const a = geminiAccountById(rt.account);
      return a ? { provider: 'gemini', account: a.id } : null;
    }
    if (rt.provider === 'codex') {
      const a = codexAccountById(rt.account);
      return a ? { provider: 'codex', account: a.id } : null;
    }
    if (rt.provider !== 'claude') return { provider: rt.provider, account: null };
    if (!claudeAccounts.length) return { provider: 'claude', account: null };
    const a = rt.account ? accountById(rt.account) : activeAccount();
    return a ? { provider: 'claude', account: a.id } : null;
  }

  const defaultRuntime = () => {
    const prefs = getPrefs();
    const remote = prefs.remoteRuntime && resolveRuntime(prefs.remoteRuntime);
    if (remote) return remote;
    const p = provider();
    const account = p === 'claude' ? activeAccount()?.id ?? null
      : p === 'gemini' ? activeGeminiAccount()?.id ?? null
        : p === 'codex' ? activeCodexAccount()?.id ?? null : null;
    return { provider: p, account };
  };

  const serviceOf = (key) => (/^[^:]+@/.test(key) ? remoteSvcs.service(key) : providerService(key));

  /** The limit a runtime ran into has reset: it may take replies again, without waiting for its next check. */
  async function limitOver(id) {
    const rt = resolveRuntime(id);
    if (!rt) return;
    if (rt.machine) { await remoteSvcs.refresh(catalogKey(rt), { force: true, manual: true }); return; }
    const svc = serviceOf(catalogKey(rt));
    if (['limit', 'quota_exhausted'].includes(svc?.availability.state)) await svc.setAvailability('unknown', '额度已重置，等待重新检查');
  }
  const featuresOf = (rt) => {
    const base = (rt?.machine ? REMOTE_FEATURES[rt.provider] : FEATURES[rt?.provider]) || FEATURES.claude;
    if (!rt) return base;
    const svc = serviceOf(catalogKey(rt));
    if (rt.provider === 'gemini') {
      const ver = svc?.version || (rt.machine ? remoteHosts.view(remoteHosts.get(rt.machine)).tools?.gemini?.version : null);
      const liveSteer = svc?.flavor !== 'gemini-cli' && (!ver || semverGte(ver, '1.5.30'));
      return { ...base, liveSteer };
    }
    if (acpAdapter(rt.provider)) return { ...base, liveSteer: Boolean(svc?.supportsSteer) };
    return base;
  };

  const defaultSel = (p) => {
    const prefs = getPrefs();
    const prefKey = String(p).startsWith('codex:') ? 'codex' : p;
    const saved = prefKey === provider() ? { model: prefs.model, effort: prefs.effort, serviceTier: prefs.serviceTier || null } : prefs.providerModels?.[prefKey];
    const list = catalog.modelsFor(p);
    const m = saved?.model ? catalog.find(saved.model, p) : null;
    if (m) {
      const eff = saved.effort || m.inferredEffort || null;
      const tier = saved.serviceTier ? resolveServiceTier(m, saved.serviceTier)?.id || null : null;
      return { model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null, ...(tier ? { serviceTier: tier } : {}) };
    }
    const defModel = serviceOf(p)?.defaultModel || (String(p).startsWith('claude') ? 'default' : list[0]?.value) || 'default';
    const defInfo = catalog.find(defModel, p);
    const defTier = defInfo?.defaultServiceTier || null;
    return { model: defInfo?.value || defModel, effort: defInfo?.inferredEffort || defInfo?.defaultEffort || serviceOf(p)?.defaultEffort || null, ...(defTier ? { serviceTier: defTier } : {}) };
  };

  const prefsView = () => {
    const prefs = getPrefs();
    const rt = defaultRuntime();
    if (rt.machine) return { ...prefs, ...defaultSel(catalogKey(rt)) };
    const key = catalogKey(rt);
    const m = catalog.find(prefs.model, key);
    if (m) {
      const eff = prefs.effort || m.inferredEffort || null;
      const tier = prefs.serviceTier ? resolveServiceTier(m, prefs.serviceTier)?.id || null : null;
      if (m.value !== prefs.model || (prefs.serviceTier || null) !== tier) {
        const out = { ...prefs, model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null };
        if (tier) out.serviceTier = tier; else delete out.serviceTier;
        return out;
      }
    }
    return prefs;
  };

  const sharedSessions = (a, b) => {
    if (!claudeAccounts.length) return true;
    const x = accountById(a) || visibleClaudeAccounts()[0];
    const y = accountById(b) || visibleClaudeAccounts()[0];
    return x === y || Boolean(x?.sharedHistory && y?.sharedHistory);
  };

  function runtimeOf(conv) {
    const st = conv.settings || {};
    if (st.provider) {
      const rt = resolveRuntime(runtimeId(st.provider, st.account, st.machine));
      if (rt) return rt;
      // Keep the binding even when an optional provider was disabled after a restart.
      if (st.provider === 'codex' || acpAdapter(st.provider) || !PROVIDERS.includes(st.provider)) {
        return { provider: st.provider, account: st.account ?? null, ...machineField(st) };
      }
      if ((st.provider === 'claude' || st.provider === 'gemini') && !st.machine) {
        const fb = resolveRuntime(st.provider);
        if (fb) return fb;
      }
    }
    const last = pathTo(conv, conv.leafId).filter((m) => m.role === 'assistant').at(-1);
    const p = last?.provider || catalog.providerOf(st.model) || (last ? 'claude' : null);
    const rt = p && resolveRuntime(runtimeId(p, p === 'claude' ? last?.account || visibleClaudeAccounts()[0]?.id || null : null));
    if (rt && (last || st.model)) {
      const { machine, ...rest } = st;
      conv.settings = { ...rest, provider: rt.provider, account: rt.account };
    }
    return rt || defaultRuntime();
  }

  const providerOfTask = (t) => {
    if (t.provider) return { provider: t.provider, account: t.account ?? null, ...machineField(t) };
    const p = catalog.providerOf(t.model) || (t.model ? null : provider());
    return p ? { provider: p, account: p === 'claude' ? visibleClaudeAccounts()[0]?.id ?? null : null } : null;
  };

  // A model first seen in the last days carries `fresh` (cli-updater.js), shown as 「新」 in the picker.
  const withFresh = (list) => (catalog.isFresh ? list.map((m) => (catalog.isFresh(m) ? { ...m, fresh: true } : m)) : list);

  const aliasOf = (id) => getPrefs().runtimeAliases?.[id] || '';

  function runtimeList() {
    const status = (key) => {
      const a = providerService(key)?.availability;
      return a ? { available: a.state === 'ready' || a.state === 'unknown', message: a.message } : { available: true, message: '' };
    };
    const entry = (p, account, name, detail, short = '') => {
      const key = (p === 'gemini' || p === 'codex') && account ? `${p}:${account}` : p;
      return {
        id: runtimeId(p, account), provider: p, account, name, ...(short ? { short } : {}), detail, ...status(key),
        features: featuresOf({ provider: p, account }),
        ...(p === 'codex' && canPoolService(codexServices.get(account)) ? { poolEligible: true } : {}),
        defaultModel: defaultSel(key), models: withFresh(catalog.modelsFor(key)),
      };
    };
    const visible = visibleClaudeAccounts();
    const list = visible.length
      ? visible.map((a) => entry(
        'claude', a.id, visible.length > 1 ? (/^Claude\b/i.test(a.name) ? a.name : `Claude · ${a.name}`) : 'Claude',
        [claudeAccountLabel(a.id), a.sharedHistory ? '' : '没有共享对话记录和记忆'].filter(Boolean).join(' · '),
      ))
      : [entry('claude', null, 'Claude', claudeAccountLabel(null))];
    if (configured.includes('codex')) {
      const visCodex = visibleCodexAccounts();
      for (const a of visCodex) {
        const svc = codexServices.get(a.id) || codex;
        const label = codexLabel(a);
        const multi = visCodex.length > 1;
        const singleName = cfg.codexProvider ? `Codex · ${cfg.codexProvider}` : (svc.workspaceName ? `Codex · ${svc.workspaceName}` : 'Codex · ChatGPT');
        const detail = [svc.email, svc.plan].filter(Boolean).join(' · ');
        list.push(entry(
          'codex', a.id, multi ? `Codex · ${label}` : singleName, detail,
          multi ? label : (svc.workspaceName ? `Codex ${svc.workspaceName}` : ''),
        ));
      }
    }
    if (configured.includes('gemini')) {
      const visGem = visibleGeminiAccounts();
      for (const a of visGem) {
        const svc = geminiServices.get(a.id) || gemini;
        const label = accountLabel(a, svc.email);
        list.push(entry(
          'gemini', a.id, visGem.length > 1 ? `${geminiBrand} · ${label}` : `${geminiBrand} · Google AI`,
          [svc.email, svc.plan].filter(Boolean).join(' · '),
          visGem.length > 1 ? `${geminiBrand} ${label}` : geminiBrand,
        ));
      }
    }
    for (const [id, service] of external) {
      list.push(entry(id, null, service.adapter.name, service.version ? `ACP · v${service.version}` : 'ACP'));
    }
    for (const e of remoteSvcs.entries()) {
      const svc = remoteSvcs.service(e.key);
      const a = svc?.availability || {};
      const who = e.provider === 'claude' ? svc?.account?.data?.account?.email : e.provider === 'gemini' ? svc?.email : svc?.account?.email;
      const version = remoteHosts.view(remoteHosts.get(e.host)).tools[e.provider]?.version;
      list.push({
        id: e.key, provider: e.provider, account: null, machine: e.host, machineName: e.name,
        name: `${TOOL_NAME[e.provider]} · ${e.name}`, short: `${e.name} ${TOOL_NAME[e.provider]}`,
        detail: ['在这台电脑上运行', who, version ? `v${shortVersion(version)}` : ''].filter(Boolean).join(' · '),
        available: a.state === 'ready', message: a.state === 'unknown' || !a.state ? '正在连接这台电脑…' : a.message,
        features: featuresOf({ provider: e.provider, account: null, machine: e.host }), defaultModel: defaultSel(e.key), models: withFresh(catalog.modelsFor(e.key)),
      });
    }
    return [...list.map((r) => withAlias(r, aliasOf(r.id))), ...agents.list().map(agentEntry)];
  }

  /** `agent`: what the page says of it before and after a message is sent; never its address or token. */
  function agentEntry({ id, runtime, label, name, org, platform, kind, kindName, host, link }) {
    const svc = agents.service(id);
    return {
      id: runtime, provider: AGENT_PROVIDER, account: id, name: label, short: name, detail: kindName, available: true, message: '',
      features: FEATURES[AGENT_PROVIDER], defaultModel: { model: svc.defaultModel, effort: null }, models: svc.models,
      agent: { kind, platform, org, host, link },
    };
  }

  /** Lightweight cached CLI versions snapshot for About/Environment summary (never spawns probes). */
  function cliVersions() {
    const out = [];
    const claudeVer = accountService(null)?.data?.version || fallbackAccount.data?.version || null;
    if (claudeVer) out.push({ name: 'Claude Code', version: claudeVer });
    const gemVer = geminiService(null)?.version || gemini?.version;
    if (cfg.geminiBin && gemVer) out.push({ name: `${geminiBrand} CLI`, version: gemVer });
    const codexVer = codex?.version;
    if (cfg.codexBin && codexVer) out.push({ name: 'Codex CLI', version: codexVer });
    for (const s of external.values()) if (s.version) out.push({ name: s.adapter.name, version: s.version });
    return out;
  }

  /** A CLI installed while running (cli-install.js): its service is offered from now on, no restart. */
  async function adopt(p) {
    if (!configured.includes(p)) {
      configured.push(p);
      configured.sort((a, b) => PROVIDERS.indexOf(a) - PROVIDERS.indexOf(b));
    }
    const svcs = p === 'gemini' ? [...geminiServices.values()] : p === 'codex' ? [...codexServices.values()] : [providerService(p)].filter(Boolean);
    await Promise.all(svcs.map((s) => s.load()));
    svcs.forEach((s) => s.refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message)));
    checkLocalServices();
  }

  return {
    adopt, configured, listsReady, gemini, geminiBrand, geminiService, visibleGeminiAccounts, activeGeminiAccount, geminiAccountById,
    geminiLogin, rescanGeminiProfiles, geminiLabel: (a) => aliasOf(runtimeId('gemini', a.id)) || accountLabel(a, geminiServices.get(a.id)?.email),
    geminiDirOf, codex, codexService, visibleCodexAccounts, activeCodexAccount, codexAccountById, codexLogin,
    rescanCodexProfiles, removeCodexProfile, codexLabel: (a) => aliasOf(runtimeId('codex', a.id)) || codexLabel(a), aliasOf, codexHomeOf, remoteHosts, remoteSvcs, checkLocalServices,
    refreshClaudeAccountsLazy, visibleClaudeAccounts,
    activeAccount, accountById, accountService, accountServices, claudeAccountLabel, dirOf, claudeDir,
    provider, providerService, providerName, resolveRuntime, defaultRuntime, serviceOf, limitOver, featuresOf,
    defaultSel, prefsView, sharedSessions, runtimeOf, providerOfTask, runtimeList, cliVersions,
  };
}
