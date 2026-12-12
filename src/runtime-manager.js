// Multi-provider, multi-account & remote runtime orchestration extracted from src/server.js
// so server.js stays slim and within architectural line-count guardrails. Pure domain module
// with zero HTTP/route imports.
import { homedir } from 'node:os';
import { GeminiService } from './gemini.js';
import { CodexService } from './codex.js';
import { PROVIDERS, catalogKey, idOfRuntime, machineField, parseRuntime, runtimeId } from './runtimes.js';
import { REMOTE_FEATURES, RemoteHosts, RemoteServices, TOOL_NAME, shortVersion } from './remote-runtimes.js';
import { AccountService } from './account.js';
import { sharesProjects } from './claude-accounts.js';
import { pathTo } from './store.js';

const RECHECK_FAILED_MS = 10 * 60 * 1000;
const RECHECK_ACCOUNT_MS = 30 * 1000;

export const FEATURES = {
  claude: { compact: true, btw: true, context: true, commands: true },
  codex: { compact: true, btw: true, context: true, commands: false },
  gemini: { compact: true, btw: true, context: true, commands: false },
};

export async function createRuntimeManager({ cfg, log, catalog, getPrefs }) {
  const geminiAccounts = cfg.geminiAccounts || [];
  const geminiServices = new Map(geminiAccounts.map((a) => [a.id, new GeminiService(cfg, { dir: a.dir, accountId: a.id })]));
  const gemini = geminiAccounts.length ? geminiServices.get(geminiAccounts[0].id) : new GeminiService(cfg);
  const codex = new CodexService(cfg);
  if (cfg.geminiBin) {
    if (geminiAccounts.length) await Promise.all(geminiAccounts.map((a) => geminiServices.get(a.id).load()));
    else await gemini.load();
  }
  if (cfg.codexBin) await codex.load();

  const visibleGeminiAccounts = () => geminiAccounts.filter((a, i) => i === 0 || geminiServices.get(a.id)?.authState !== 'logged_out');
  const geminiAccountById = (id) => visibleGeminiAccounts().find((a) => a.id === id) || null;
  const activeGeminiAccount = () => geminiAccountById(getPrefs().geminiAccount) || visibleGeminiAccounts()[0] || null;
  const geminiService = (accountId = null) => (geminiAccounts.length
    ? (geminiServices.get((geminiAccountById(accountId) || activeGeminiAccount())?.id) || gemini)
    : gemini);
  const geminiDirOf = (accountId = null) => geminiService(accountId).dir;
  const geminiBrand = gemini.flavor === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity';

  const provider = () => {
    const p = getPrefs().provider;
    return cfg.codexBin && p === 'codex' ? 'codex' : cfg.geminiBin && p === 'gemini' ? 'gemini' : 'claude';
  };
  const providerService = (id = provider()) => {
    const s = String(id || '');
    if (s === 'gemini' || s.startsWith('gemini:')) return geminiService(s.startsWith('gemini:') ? s.slice(7) : null);
    if (s === 'codex') return codex;
    return undefined;
  };
  const providerName = (id = provider()) => ({ claude: 'Claude', gemini: geminiBrand, codex: 'Codex' })[id];

  catalog.provider = provider;
  catalog.gemini = gemini;
  catalog.geminiOf = (accountId) => geminiService(accountId);
  catalog.codex = codex;

  const remoteHosts = new RemoteHosts(cfg, log);
  await remoteHosts.load();
  const remoteSvcs = new RemoteServices({ cfg, log, hosts: remoteHosts });
  catalog.remote = remoteSvcs;
  if (cfg.remoteProbe !== false) remoteSvcs.refreshStale();
  if (provider() !== 'claude') await providerService().refresh().catch((err) => log.warn(`${provider()} 初始化失败`, err.message));

  const configured = PROVIDERS.filter((p) => p === 'claude' || (p === 'codex' && cfg.codexBin) || (p === 'gemini' && cfg.geminiBin));
  const listsReady = Promise.allSettled([
    ...(catalog.probing ? [catalog.probing] : []),
    ...configured.filter((p) => p !== 'claude' && p !== provider())
      .map((p) => providerService(p).refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message))),
    ...(cfg.geminiBin ? visibleGeminiAccounts().slice(1).map((a) => geminiServices.get(a.id).refresh().catch(() => {})) : []),
  ]);

  function checkLocalServices() {
    if (cfg.autoCheckServices === false) return;
    const svcs = [];
    for (const p of configured) {
      if (p === 'gemini' && geminiAccounts.length) {
        for (const a of visibleGeminiAccounts()) svcs.push(['gemini', geminiServices.get(a.id)]);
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
      if (i > 0 && svc && svc.authState !== 'ready' && !svc.probing) svc.get({ force: true }).catch(() => {});
      else if (i === 0 && svc && !svc.data && !svc.probing) svc.get().catch(() => {});
    }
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
    if (!configured.includes(rt.provider)) return null;
    if (rt.provider === 'gemini') {
      if (!geminiAccounts.length) return rt.account ? null : { provider: 'gemini', account: null };
      const a = rt.account ? geminiAccountById(rt.account) : activeGeminiAccount();
      return a ? { provider: 'gemini', account: a.id } : null;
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
    const account = p === 'claude' ? activeAccount()?.id ?? null : (p === 'gemini' ? activeGeminiAccount()?.id ?? null : null);
    return { provider: p, account };
  };

  const serviceOf = (key) => (String(key).includes('@') ? remoteSvcs.service(key) : providerService(key));
  const featuresOf = (rt) => (rt?.machine ? REMOTE_FEATURES[rt.provider] : FEATURES[rt?.provider]) || FEATURES.claude;

  const defaultSel = (p) => {
    const prefs = getPrefs();
    const saved = p === provider() ? { model: prefs.model, effort: prefs.effort } : prefs.providerModels?.[p];
    const list = catalog.modelsFor(p);
    const m = saved?.model ? catalog.find(saved.model, p) : null;
    if (m) {
      const eff = saved.effort || m.inferredEffort || null;
      return { model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null };
    }
    const defModel = serviceOf(p)?.defaultModel || (String(p).startsWith('claude') ? 'default' : list[0]?.value) || 'default';
    const defInfo = catalog.find(defModel, p);
    return { model: defInfo?.value || defModel, effort: defInfo?.inferredEffort || serviceOf(p)?.defaultEffort || null };
  };

  const prefsView = () => {
    const prefs = getPrefs();
    const rt = defaultRuntime();
    if (rt.machine) return { ...prefs, ...defaultSel(catalogKey(rt)) };
    const m = catalog.find(prefs.model, rt.provider);
    if (m && m.value !== prefs.model) {
      const eff = prefs.effort || m.inferredEffort || null;
      return { ...prefs, model: m.value, effort: eff && m.efforts.includes(eff) ? eff : null };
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

  function runtimeList() {
    const status = (key) => {
      const a = providerService(key)?.availability;
      return a ? { available: a.state === 'ready' || a.state === 'unknown', message: a.message } : { available: true, message: '' };
    };
    const entry = (p, account, name, detail, short = '') => {
      const key = p === 'gemini' && account ? `gemini:${account}` : p;
      return {
        id: runtimeId(p, account), provider: p, account, name, ...(short ? { short } : {}), detail, ...status(key), features: FEATURES[p],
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
      list.push(entry('codex', null, 'Codex · ChatGPT', [codex.account?.email || cfg.codexEmail, codex.account?.plan].filter(Boolean).join(' · ')));
    }
    if (configured.includes('gemini')) {
      const visGem = visibleGeminiAccounts();
      if (visGem.length) {
        for (const a of visGem) {
          const svc = geminiServices.get(a.id) || gemini;
          list.push(entry(
            'gemini', a.id, visGem.length > 1 ? `${geminiBrand} · ${a.name}` : `${geminiBrand} · Google AI`,
            [svc.email, svc.plan].filter(Boolean).join(' · '),
            visGem.length > 1 ? `${geminiBrand} ${a.name}` : geminiBrand,
          ));
        }
      } else {
        list.push(entry('gemini', null, `${geminiBrand} · Google AI`, [gemini.email, gemini.plan].filter(Boolean).join(' · '), geminiBrand));
      }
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
        features: REMOTE_FEATURES[e.provider], defaultModel: defaultSel(e.key), models: withFresh(catalog.modelsFor(e.key)),
      });
    }
    return list;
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
    return out;
  }

  /** A CLI installed while running (cli-install.js): its service is offered from now on, no restart. */
  async function adopt(p) {
    if (!configured.includes(p)) {
      configured.push(p);
      configured.sort((a, b) => PROVIDERS.indexOf(a) - PROVIDERS.indexOf(b));
    }
    const svcs = p === 'gemini' && geminiAccounts.length ? [...geminiServices.values()] : [providerService(p)].filter(Boolean);
    await Promise.all(svcs.map((s) => s.load()));
    svcs.forEach((s) => s.refresh().catch((err) => log.warn(`${p} 模型列表读取失败`, err.message)));
    checkLocalServices();
  }

  return {
    adopt, configured, listsReady, gemini, geminiBrand, geminiService, visibleGeminiAccounts, activeGeminiAccount, geminiAccountById,
    geminiDirOf, codex, remoteHosts, remoteSvcs, checkLocalServices, refreshClaudeAccountsLazy, visibleClaudeAccounts,
    activeAccount, accountById, accountService, accountServices, claudeAccountLabel, dirOf, claudeDir,
    provider, providerService, providerName, resolveRuntime, defaultRuntime, serviceOf, featuresOf,
    defaultSel, prefsView, sharedSessions, runtimeOf, providerOfTask, runtimeList, cliVersions,
  };
}
