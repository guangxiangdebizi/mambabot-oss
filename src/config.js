import { homedir } from 'node:os';
import { acpConfig } from './acp-adapters.js';
import { join } from 'node:path';
import { parseClaudeAccounts, parseCodexAccounts, parseGeminiAccounts } from './claude-accounts.js';
import { parseDisplayNumber } from './browser-display.js';

const DAY = 24 * 60 * 60 * 1000;

function list(value) {
  return (value || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
}

/**
 * Other MambaBot sites of this owner, for the "switch account" list:
 * `Name|https://host,Other name|https://other`. Anything but a plain http(s) origin is dropped.
 */
export function parseAccountLinks(value) {
  const links = [];
  for (const item of (value || '').split(',')) {
    const sep = item.indexOf('|');
    if (sep < 0) continue;
    const name = item.slice(0, sep).trim();
    let url;
    try { url = new URL(item.slice(sep + 1).trim()); } catch { continue; }
    if (!name || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
    links.push({ name, url: url.origin });
  }
  return links;
}

/**
 * Where the owner's computers fetch the attachments of a remote reply (attachment-pull.js). Behind
 * an HTTPS proxy this site's own address does, so it needs no setting; `off` keeps SFTP only.
 */
export function attachmentOrigin(env) {
  const set = (env.AW_ATTACHMENT_ORIGIN || '').trim();
  if (set) return /^(off|0)$/i.test(set) ? '' : set;
  if (env.AW_TRUST_PROXY !== '1' || env.AW_COOKIE_SECURE !== '1') return '';
  const site = list(env.AW_ALLOWED_HOSTS).find((h) => /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]+(:\d+)?$/.test(h));
  return site ? `https://${site}` : '';
}

export function loadConfig(overrides = {}) {
  const env = process.env;
  const home = homedir();
  const rawEnvDisplay = (env.AW_BROWSER_DISPLAY || '').trim();
  const explicitDisplay = overrides.browserDisplayExplicit !== undefined
    ? Boolean(overrides.browserDisplayExplicit)
    : Boolean(rawEnvDisplay || overrides.browserDisplay !== undefined);
  const rawDisplay = overrides.browserDisplay !== undefined ? overrides.browserDisplay : rawEnvDisplay;
  return {
    host: env.AW_HOST || '127.0.0.1',
    port: Number(env.AW_PORT || 3400),
    sshPort: Number(env.AW_SSH_PORT) || 22, // of this server's own SSH server, for second lines (link-door.js)
    // A speech service with OpenAI's /audio/transcriptions, e.g. https://api.openai.com/v1 (hearing.js).
    stt: { url: env.AW_STT_URL || '', model: env.AW_STT_MODEL || 'whisper-1', keyFile: env.AW_STT_KEY_FILE || '' },
    // Credentials (password hash, initial secret) live apart from user data and source.
    configDir: env.AW_CONFIG_DIR || join(home, '.config/assistant-web'),
    dataDir: env.AW_DATA_DIR || join(home, '.local/share/assistant-web'),
    nativeMemoryDir: overrides.dataDir ? '' : env.AW_MEMORY_DIR || '',
    // Rules kept outside the memory hub, whose changes live-rules.js passes on: a revision directory
    // (`head` names the current file) and Claude Code's own memory of the working directory.
    rulesProfileDir: overrides.dataDir ? '' : env.AW_RULES_PROFILE_DIR || join(home, '.local/share/ai-memory-hub/topics/profile'),
    rulesNativeDir: overrides.dataDir ? '' : env.AW_RULES_NATIVE_DIR
      || join(home, '.claude/projects', (env.AW_CLAUDE_CWD || join(home, 'assistant-home')).replace(/[^A-Za-z0-9]/g, '-'), 'memory'),
    // The owner's past corrections (casebook.js); an empty AW_CASEBOOK switches them off.
    casebookPath: overrides.dataDir ? '' : env.AW_CASEBOOK ?? join(home, '.claude/casebook/cases.jsonl'),
    claudeBin: env.AW_CLAUDE_BIN || join(home, '.local/bin/claude'),
    claudePrefixArgs: [],
    ...acpConfig(env),
    geminiBin: env.AW_GEMINI_BIN || '',
    geminiPrefixArgs: [],
    geminiDir: env.AW_GEMINI_DIR || join(home, '.config/mambabot-antigravity'),
    // Profiles of the Antigravity accounts added in the web page (gemini-accounts.js).
    geminiProfilesDir: env.AW_GEMINI_PROFILES_DIR || '', // empty: `<geminiDir>-profiles`
    geminiEmail: env.AW_GEMINI_EMAIL || '',
    geminiPlan: env.AW_GEMINI_PLAN || '',
    geminiFlavor: (env.AW_GEMINI_FLAVOR || 'auto').trim().toLowerCase(),
    geminiAuth: (env.AW_GEMINI_AUTH || 'auto').trim().toLowerCase(),
    geminiApiKey: env.AW_GEMINI_API_KEY || '',
    geminiAccounts: parseGeminiAccounts(env.AW_GEMINI_ACCOUNTS, home),
    codexBin: env.AW_CODEX_BIN || '',
    codexPrefixArgs: [],
    codexHome: env.AW_CODEX_HOME || join(home, '.config/mambabot-codex'),
    codexProfilesDir: env.AW_CODEX_PROFILES_DIR || '', // empty: `<codexHome>-profiles`
    codexAccounts: parseCodexAccounts(env.AW_CODEX_ACCOUNTS, home),
    codexEmail: env.AW_CODEX_EMAIL || '',
    codexProvider: env.AW_CODEX_PROVIDER || '',
    codexProviderModel: env.AW_CODEX_PROVIDER_MODEL || '',
    // AI CLIs (cli-updater.js): kept on their latest release so new models can be used; MambaBot's
    // own copies of Claude Code / Codex / Antigravity live here, one directory per version.
    cliRoot: env.AW_CLI_ROOT || join(home, '.local/opt/mambabot-cli'),
    cliAutoUpdate: env.AW_CLI_AUTO_UPDATE !== '0',
    discoverClis: env.AW_CLI_DISCOVER !== '0',
    // Tried after the official npm registry fails (computers in mainland China).
    npmMirrors: (env.AW_NPM_MIRRORS ?? 'https://registry.npmmirror.com').split(',').map((s) => s.trim()).filter(Boolean),
    // A directory of its own: `claude --continue` elsewhere must never pick up a web session
    // as its "most recent" one.
    claudeCwd: env.AW_CLAUDE_CWD || join(home, 'assistant-home'),
    // Optional TZ override for Claude CLI children (`system`/`host` drops server TZ).
    claudeTz: (env.AW_CLAUDE_TZ || '').trim(),
    // Where the CLI keeps session transcripts (read only, for the session's /cost total).
    claudeProjectsDir: env.AW_CLAUDE_PROJECTS_DIR || join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'projects'),
    maxRuns: Number(env.AW_MAX_RUNS || 2),
    maxRunsCap: env.AW_MAX_RUNS_CAP ? Number(env.AW_MAX_RUNS_CAP) : null,
    accountLinks: parseAccountLinks(env.AW_ACCOUNT_LINKS),
    // The owner's Claude accounts on this host, switchable in Settings; empty = the CLI's own.
    claudeAccounts: parseClaudeAccounts(env.AW_CLAUDE_ACCOUNTS, home),
    allowedHosts: ['localhost', '127.0.0.1', '[::1]', ...list(env.AW_ALLOWED_HOSTS)],
    attachmentOrigin: overrides.dataDir ? '' : attachmentOrigin(env),
    trustProxy: env.AW_TRUST_PROXY === '1',
    cookieSecure: env.AW_COOKIE_SECURE === '1',
    sessionTtlMs: 30 * DAY,
    sessionIdleMs: 14 * DAY,
    maxLoginInFlight: 2,
    approvalTimeoutMs: Number(env.AW_APPROVAL_TIMEOUT_MS || 30 * 60 * 1000),
    stopGraceMs: 2500,
    // Replies belong to a run host (run-host.cjs) and outlive restarts and dropped connections.
    durableRuns: env.AW_DURABLE_RUNS !== '0',
    // Whole conversations kept in memory, in MB on disk; unset = a share of the machine (store.js).
    conversationCacheBytes: env.AW_CONV_CACHE_MB ? Math.max(0, Number(env.AW_CONV_CACHE_MB) || 0) * 1024 * 1024 : undefined,
    // Daily snapshots of the data directory (snapshots.js): how many are kept, 0 = none.
    snapshotDays: overrides.dataDir ? 0 : Math.max(0, Math.floor(Number(env.AW_SNAPSHOT_DAYS ?? 7) || 0)),
    // How often the use of a plan may be asked for (plan-usage.js); unset = its default.
    usageEveryMin: Number(env.AW_USAGE_EVERY_MIN) > 0 ? Number(env.AW_USAGE_EVERY_MIN) : undefined,
    // Going through `claude auth login` on the page (claude-logins.js); off, the page names the command.
    claudeWebLogin: /^(1|true|on)$/i.test(env.AW_CLAUDE_WEB_LOGIN || ''),
    // How many turns of a chat can be undone (checkpoints.js); unset = its default.
    checkpointEntries: Math.floor(Number(env.AW_CHECKPOINTS)) > 0 ? Math.floor(Number(env.AW_CHECKPOINTS)) : undefined,
    // How the last server process ended (serve.sh, service-health.js).
    lastExit: env.AW_LAST_EXIT || '',
    // The live browser panel needs BrowserOS (AppImage AppRun or binary); off when unset.
    browserBin: env.AW_BROWSER_BIN || '',
    browserProfile: env.AW_BROWSER_PROFILE || join(env.AW_DATA_DIR || join(home, '.local/share/assistant-web'), 'browser-profile'),
    browserLang: (env.AW_BROWSER_LANG || 'zh-CN').trim() || 'zh-CN',
    browserTz: (env.AW_BROWSER_TZ || '').trim(),
    browserDisplay: parseDisplayNumber(rawDisplay, 99),
    browserDisplayExplicit: explicitDisplay,
    browserWidth: 1280,
    browserHeight: 800,
    browserSkipFirewall: false,
    browserEnabled: env.AW_BROWSER !== '0' && Boolean(env.AW_BROWSER_BIN),
    // Web images in replies are fetched only from public addresses. A host whose DNS answers
    // with a local proxy's "fake IPs" (TUN/fake-ip mode, 198.18.0.0/15) sets this to 1.
    remoteFakeIp: env.AW_REMOTE_IMAGES_FAKE_IP === '1',
    // Remote machines (远程机器): largest file copied over SFTP for the reader, in MB. Files go
    // through the owner's tunnel, which a big transfer can clog.
    remoteMaxBytes: Math.max(1, Number(env.AW_REMOTE_MAX_MB) || 20) * 1024 * 1024,
    // Agents on other platforms (外部智能体): the largest answer that is read, in MB; unset = as agent-call.js has it.
    agentAnswerBytes: Number(env.AW_AGENT_ANSWER_MB) > 0 ? Number(env.AW_AGENT_ANSWER_MB) * 1024 * 1024 : undefined,
    // Device monitor (设备监控): seconds between scans of one machine while the panel is open,
    // and SSH aliases never connected to (comma-separated; empty = monitor all configured hosts).
    monitorEnabled: env.AW_MONITOR !== '0',
    monitorIntervalSec: Math.max(30, Number(env.AW_MONITOR_INTERVAL) || 120),
    monitorExclude: (env.AW_MONITOR_EXCLUDE || '').split(/[\s,]+/).filter(Boolean),
    monitorHosts: list(env.AW_MONITOR_HOSTS),
    // Daily tasks (工作台 › 每日任务): the owner's planner API and the file holding its bearer
    // token (src/planner.js). Off when the URL is empty.
    plannerUrl: env.AW_PLANNER_URL || '',
    plannerTokenFile: env.AW_PLANNER_TOKEN_FILE || '',
    localPlanner: env.AW_LOCAL_PLANNER !== '0',
    // Optional non-blocking update check against GitHub releases/tags (set AW_VERSION_CHECK=0 offline).
    versionCheckEnabled: env.AW_VERSION_CHECK !== '0',
    updateRepo: (env.AW_UPDATE_REPO || 'guangxiangdebizi/mambabot-oss').trim(),
    updateCheckUrl: (env.AW_UPDATE_CHECK_URL || '').trim(),
    ...overrides,
    browserDisplay: parseDisplayNumber(rawDisplay, 99),
    browserDisplayExplicit: explicitDisplay,
  };
}
