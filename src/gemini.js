import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { AcpClient } from './acp-client.js';
import { geminiFailureKind } from './acp-errors.js';
import { readCredentials } from './antigravity-credentials.js';
import { readJson, writeJsonAtomic } from './fsutil.js';
import {
  VERIFICATION_ERROR, VERIFICATION_REQUIRED, buildGeminiEnv, detectGeminiFlavor, ensureShadowHome,
  geminiModels, isGeminiModel, normalizeGeminiUsage, splitGeminiModelId, usesGeminiEnvAuth,
} from './gemini-protocol.js';
import { normalizeVendorCommands } from './vendor-caps.js';

export { AcpClient };
export { GeminiRunner } from './gemini-runner.js';
export {
  acpContent, acpToolOutput, applyGeminiDefaultEffort, buildGeminiEnv, detectGeminiFlavor, geminiContext, geminiModels,
  geminiSessionPlan, historyText, nearestGeminiEffort, normalizeAcpTool, normalizeGeminiUsage, resolveGeminiMode,
  resolveGeminiSelection, splitGeminiModelId, usesGeminiEnvAuth,
} from './gemini-protocol.js';

const VERIFICATION_STATUS = `${VERIFICATION_ERROR}，当前无法调用。网页登录或扫码成功不代表服务资格校验通过，请勿反复扫码。Gemini 网页可单独使用。`;
const INITIAL_BLOCKED_VARIANTS = ['claude-opus-5-5-low'];
const BLOCKED_TTL_MS = 24 * 60 * 60 * 1000;
const USAGE_TIMEOUT_MS = 15 * 1000;

/** Who `gemini` (not `agy`) is signed in as, by its own files. */
async function readGeminiCli(dir) {
  const read = (name) => readJson(join(dir, name), null).catch(() => null);
  const accounts = await read('google_accounts.json');
  const email = typeof accounts?.active === 'string' && accounts.active.includes('@') ? accounts.active : '';
  if (accounts) return { email, signedIn: Boolean(email) };
  const creds = await read('oauth_creds.json');
  return { email: '', signedIn: Boolean(creds?.refresh_token || creds?.access_token) };
}

export class GeminiService {
  /**
   * `cfg.geminiSpawn` set: `agy` on one of the owner's other computers (remote-runtimes.js). Its
   * state is kept in memory only, its login is whatever that computer has, and the check reads
   * the session and models without a model call (a reply that says the account is blocked still
   * gets the probe, see GeminiRunner.accountIs).
   */
  constructor(cfg, { dir = cfg.geminiDir, accountId = null } = {}) {
    this.cfg = cfg;
    this.dir = dir;
    this.accountId = accountId;
    this.remote = Boolean(cfg.geminiSpawn);
    this.flavor = detectGeminiFlavor(cfg);
    this.models = [];
    this.commandsList = [];
    this.defaultEffort = null;
    const suffix = accountId ? `-${createHash('sha1').update(String(accountId)).digest('hex').slice(0, 10)}` : '';
    this.statePath = this.remote ? null : join(cfg.configDir, `gemini-state${suffix}.json`);
    this.availability = { state: 'unknown', message: this.remote ? '正在检查…' : '尚未检查服务器连接', checkedAt: null };
    this.authState = 'unknown';
    this.detectedEmail = '';
    this.credentialConflict = null; // [{ name, email }] when the profile's credential files name different accounts
    this.tier = '';
    this.blocked = new Map(INITIAL_BLOCKED_VARIANTS.map((id) => [id, { at: Date.now() }]));
    this.usageProbing = null;
  }

  get email() { return this.detectedEmail || (!this.accountId && !this.credentialConflict ? this.cfg.geminiEmail : '') || ''; }
  get plan() { return this.tier || (!this.accountId ? this.cfg.geminiPlan : '') || ''; }
  commands() { return this.commandsList || []; }
  noteCommands(list) {
    const norm = normalizeVendorCommands(list, { source: this.flavor === 'gemini-cli' ? 'gemini-cli' : 'gemini', defaultKind: 'command', defaultPrefix: '/' });
    if (norm.length) this.commandsList = norm;
  }

  blockedSet() {
    const now = Date.now();
    const out = new Set();
    for (const [id, rec] of this.blocked) {
      if (now - rec.at > BLOCKED_TTL_MS) this.blocked.delete(id);
      else out.add(id);
    }
    return out;
  }

  noteModelNotFound(modelId) {
    if (modelId) this.blocked.set(modelId, { at: Date.now() });
  }

  async readAccount() {
    if (this.remote) { this.authState = 'ready'; return; }
    const envAuth = usesGeminiEnvAuth(this.cfg, this.flavor);
    if (!this.dir) {
      this.authState = envAuth ? 'ready' : 'logged_out';
      return;
    }
    // Both CLIs can share a directory (~/.gemini): each is asked for by its own files first.
    const agy = await readCredentials(this.dir);
    const own = this.flavor === 'gemini-cli';
    const gcli = own || !agy.found ? await readGeminiCli(this.dir) : null;
    this.detectedEmail = gcli?.email || agy.email;
    this.credentialConflict = agy.conflict && !own ? agy.files : null;
    const hasOauth = agy.signedIn || Boolean(gcli?.signedIn);
    this.authState = hasOauth || envAuth ? 'ready' : 'logged_out';
    if (envAuth && !this.tier) {
      const vertex = /^(1|true)$/i.test(String(process.env.GOOGLE_GENAI_USE_VERTEXAI || '')) || this.cfg.geminiAuth === 'vertex';
      this.tier = vertex ? 'Vertex AI' : 'Gemini API Key';
    }
  }

  noteSession(session) {
    const tier = session?._meta?.antigravity?.tier?.name;
    if (typeof tier === 'string' && tier) this.tier = tier;
  }

  async load() {
    if (this.flavor === 'gemini-cli' && this.dir) await ensureShadowHome(this.dir, '.gcli-home').catch(() => {});
    await this.readAccount();
    const saved = await readJson(this.statePath, null);
    if (saved && ['ready', 'verification_required', 'authentication_required', 'timeout', 'quota_exhausted', 'error'].includes(saved.state)) {
      this.availability = saved.state === 'verification_required' ? { ...saved, message: VERIFICATION_STATUS } : saved;
    }
  }

  async setAvailability(state, message) {
    this.availability = { state, message, checkedAt: new Date().toISOString() };
    if (this.statePath) await writeJsonAtomic(this.statePath, this.availability);
    return this.availability;
  }

  noteFailure(err) {
    const kind = geminiFailureKind(err.message) || err.kind;
    if (kind === 'verification_required' || VERIFICATION_REQUIRED.test(err.message)) return this.setAvailability('verification_required', VERIFICATION_STATUS);
    if (kind === 'timeout') return this.setAvailability('timeout', '连接超时，请检查网络后重试');
    if (kind === 'quota_exhausted') return this.setAvailability('quota_exhausted', '当前额度已耗尽，请在额度恢复后重新检查');
    if (!this.remote && kind === 'auth') return this.setAvailability('authentication_required', '授权失效，需重新登录。请前往设置 → AI 服务与记忆');
    if (!this.remote) return this.setAvailability('error', 'Antigravity 服务器连接未通过检查');
    // Over SSH `agy` keeps its login in a file of its own: the desktop's sign-in (Windows'
    // credential manager) is out of its reach there.
    const login = kind === 'auth' || /not logged in|authentication required/i.test(err.message);
    const where = this.cfg.remoteName ? `「${this.cfg.remoteName()}」上的 ` : '';
    return this.setAvailability(login ? 'authentication_required' : 'error', login
      ? `${where}Antigravity 还没有登录：桌面上的登录远程连接用不了，用 SSH 连上那台电脑运行一次 agy login --no-browser`
      : `${where}Antigravity 暂不可用，请检查远程连接`);
  }

  /** `probe`: with a fixed no-tool model call (always here; on another computer only when asked). */
  check({ force = false, probe = !this.remote } = {}) {
    if (this.checking) return this.checking;
    if (!probe) {
      this.checking = this.refresh().then(() => this.setAvailability('ready', 'Antigravity 连接正常'), (err) => this.noteFailure(err))
        .finally(() => { this.checking = null; });
      return this.checking;
    }
    if (!force && Date.now() - Date.parse(this.availability.checkedAt || '') < 60000) return Promise.resolve(this.availability);
    this.checking = (async () => {
      let text = '';
      const client = new AcpClient(this.cfg, { geminiDir: this.dir, onUpdate: (u) => {
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
      } });
      try {
        await client.open();
        this.noteSession(client.session);
        await this.readAccount();
        const avail = (client.session.models?.availableModels || []).filter((m) => isGeminiModel(m.modelId));
        const current = avail.find((m) => m.modelId === client.session.models?.currentModelId) || avail[0];
        if (!current) throw new Error('Google 没有返回 Gemini 模型');
        await client.request('session/set_model', { sessionId: client.session.sessionId, modelId: current.modelId });
        const result = await client.request('session/prompt', { sessionId: client.session.sessionId,
          prompt: [{ type: 'text', text: 'Reply with exactly MAMBABOT_READY. Do not use tools.' }] }, 60000);
        if (VERIFICATION_REQUIRED.test(text)) throw new Error(VERIFICATION_ERROR);
        if (geminiFailureKind(text)) throw Object.assign(new Error('检查失败'), { kind: geminiFailureKind(text) });
        if (result.stopReason !== 'end_turn' || text.trim() !== 'MAMBABOT_READY') throw new Error('Gemini 未返回连接检查结果');
        return await this.setAvailability('ready', '服务器连接检查通过');
      } catch (err) { return await this.noteFailure(err); }
      finally { client.close(); }
    })().finally(() => { this.checking = null; });
    return this.checking;
  }

  refresh() {
    if (this.probing) return this.probing;
    this.probing = (async () => {
      const client = new AcpClient(this.cfg, { geminiDir: this.dir });
      try {
        const session = await client.open();
        this.noteSession(session);
        await this.readAccount();
        const nextVersion = client.info?.agentInfo?.version;
        if (nextVersion && this.version && nextVersion !== this.version) {
          this.blocked = new Map(INITIAL_BLOCKED_VARIANTS.map((id) => [id, { at: Date.now() }]));
        }
        this.version = nextVersion;
        const models = geminiModels(session, { blocked: this.blockedSet() });
        if (!models.length) throw new Error('Google 没有返回可用的 Gemini 模型');
        this.models = models;
        const curSp = splitGeminiModelId(session.models?.currentModelId || '');
        const def = models.find((m) => (m.value === session.models?.currentModelId || m.value === curSp.base) && isGeminiModel(m.value)) || models[0];
        this.defaultModel = def.value;
        this.defaultEffort = def.defaultEffort || null;
        this.fetchedAt = new Date().toISOString();
        const cmds = await client.waitForCommands(400);
        if (cmds) this.noteCommands(cmds);
      } finally { client.close(); }
    })().finally(() => { this.probing = null; });
    return this.probing;
  }

  /** Who is signed in, for plan-usage.js; unknown on another computer. */
  get who() { return this.email ? `gemini|${this.email}` : null; }

  /** How much of the plan is used, by the CLI's own `usage` command (plan-usage.js decides when); throws without numbers. */
  readUsage() {
    if (!this.cfg.geminiBin || (!this.dir && !this.remote) || this.flavor === 'gemini-cli' || usesGeminiEnvAuth(this.cfg, this.flavor)) {
      return Promise.resolve(normalizeGeminiUsage(null, this.plan || null));
    }
    this.usageProbing ||= this.askUsage().finally(() => { this.usageProbing = null; });
    return this.usageProbing;
  }

  async askUsage() {
    const shadow = this.remote ? null : await ensureShadowHome(this.dir);
    const env = shadow && buildGeminiEnv(this.cfg, { HOME: shadow.home, USERPROFILE: shadow.home, XDG_CONFIG_HOME: shadow.xdgConfig, XDG_CACHE_HOME: shadow.xdgCache });
    const args = [...(this.cfg.geminiPrefixArgs || []), 'usage', '--json'];
    const { stdout, failure } = await new Promise((resolveOut) => {
      let child;
      try {
        child = this.remote ? this.cfg.geminiSpawn(this.cfg.geminiBin, args, { remoteCwd: '', stdio: ['pipe', 'pipe', 'pipe'] })
          : spawn(this.cfg.geminiBin, args, { cwd: this.cfg.claudeCwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        child.stdin?.end();
      } catch {
        resolveOut({ stdout: '' });
        return;
      }
      let out = '';
      let diagnostic = '';
      child.stderr?.on('data', (chunk) => { diagnostic = (diagnostic + chunk).slice(-8192); });
      let done = false;
      const finish = (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolveOut({ stdout: code === 0 ? out : '', failure: geminiFailureKind(diagnostic + ' ' + out) });
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(); }, USAGE_TIMEOUT_MS);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (out.length < 262144) out += c; });
      child.on('error', finish);
      child.on('close', finish);
    });
    const usage = normalizeGeminiUsage(stdout, this.plan || null);
    if (usage.available) return usage;
    if (failure === 'auth' || failure === 'verification_required') await this.noteFailure({ kind: failure });
    throw new Error(`Antigravity 没有给出额度${failure ? `（${failure}）` : ''}`); // never its own words: they may hold a token
  }

  info() {
    if (!this.fetchedAt) return null;
    const cliLabel = this.flavor === 'gemini-cli' ? 'Gemini CLI' : 'Antigravity CLI';
    return {
      account: { email: this.email || null, plan: this.plan || null, provider: this.flavor === 'gemini-cli' ? 'Google · Gemini CLI' : 'Google · Antigravity' },
      version: `${cliLabel} ${this.version || ''}`.trim(), fetchedAt: this.fetchedAt,
    };
  }

  async get({ force = false } = {}) {
    if (force || !this.fetchedAt) {
      await this.refresh().catch(async (err) => {
        if (this.remote || this.flavor === 'gemini-cli') throw err;
        if (err.kind === 'auth' || err.kind === 'verification_required') await this.noteFailure(err);
        await this.readAccount();
        this.fetchedAt ||= new Date().toISOString();
      });
    } else await this.readAccount();
    return this.info();
  }
}
