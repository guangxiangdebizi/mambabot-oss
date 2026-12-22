import { homedir } from 'node:os';
import { realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { profilesRoot } from './gemini-accounts.js';
import { codexProfilesRoot } from './codex-accounts.js';
import { resolveUserPath, within } from './path-resolve.js';

export { within };

// Files a reply points at can live anywhere on the host (/tmp screenshots, another checkout).
// The owner's web login already has a terminal, so reading them adds no new power; what this
// guards against is credentials ending up on a page or in a model-chosen <img>: secret files
// and folders are refused wherever they are, as are this app's own config and data.

// Never listed or served, wherever they appear in a path.
export const HIDDEN_DIRS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', 'keyrings', '.system_generated']);
export const SECRET_FILE = /^(\.env(\..*)?|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|\.credentials\.json|\.claude\.json(\.backup)?|\.[\w-]*_history|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;

export class FileAccessError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** Shared credential and system directory denylist derived from `cfg` (including dynamic Gemini profiles). */
export function hostDeniedDirs(cfg) {
  const home = homedir();
  const geminiDirs = (cfg.geminiAccounts || []).map((a) => a.dir).filter((d) => typeof d === 'string' && d);
  const codexDirs = (cfg.codexAccounts || []).map((a) => a.dir).filter((d) => typeof d === 'string' && d);
  return [...new Set([
    cfg.configDir, cfg.dataDir, cfg.geminiDir, cfg.codexHome, join(home, '.codex'), join(home, '.gemini'), join(home, '.ssh'), join(home, '.claude'), join(home, '.config', 'gh'),
    join(home, '.config', 'gcloud'), join(home, '.mozilla'), join(home, '.config', 'google-chrome'), join(home, '.config', 'chromium'),
    join(home, '.config', 'BrowserOS'), join(home, '.local', 'share', 'keyrings'),
    ...(cfg.browserProfile ? [cfg.browserProfile] : []),
    ...(cfg.nativeMemoryDir ? [cfg.nativeMemoryDir] : []),
    ...(cfg.claudeAccounts || []).map((a) => a.dir).filter(Boolean),
    ...(cfg.geminiDir || cfg.geminiProfilesDir ? [profilesRoot(cfg)] : []),
    ...(cfg.codexHome || cfg.codexProfilesDir ? [codexProfilesRoot(cfg)] : []),
    ...geminiDirs,
    ...codexDirs,
    '/proc', '/sys', '/dev', '/run', '/boot', '/root', '/etc/ssh',
  ].filter((d) => typeof d === 'string' && d))];
}

/** True when a path (relative parts) names a secret file or passes through a hidden folder. */
export function secretParts(parts) {
  return parts.some((p) => HIDDEN_DIRS.has(p)) || (parts.length > 0 && SECRET_FILE.test(parts[parts.length - 1]));
}

export class HostFiles {
  constructor(cfg) {
    this.cfg = cfg;
    // Antigravity stores user-facing artifacts & scratch images under <geminiDir>/antigravity(-cli)/brain,
    // while OAuth tokens sit alongside it. Carve out only the brain subtrees (secretParts + .system_generated
    // remain blocked, and symlinks escaping brain/ resolve via realpath before check()).
    this.allowedSuffixes = [['antigravity-cli', 'brain'], ['antigravity', 'brain']];
    this.sync();
  }

  /** Antigravity profiles can be added while running (gemini-accounts.js): re-derive the lists. */
  sync() {
    const dirs = (this.cfg.geminiAccounts || []).map((a) => a.dir).filter((d) => typeof d === 'string' && d);
    const codexDirs = (this.cfg.codexAccounts || []).map((a) => a.dir).filter((d) => typeof d === 'string' && d);
    const sig = [...dirs, '', ...codexDirs].join('\0');
    if (sig === this.syncedSig) return;
    this.syncedSig = sig;
    this.denied = hostDeniedDirs(this.cfg);
    this.allowedRoots = [...new Set([this.cfg.geminiDir, join(homedir(), '.gemini'), ...dirs].filter((d) => typeof d === 'string' && d))];
    this.allowedCache = null;
    this.deniedCache = null;
  }

  async allowedReal() {
    this.sync();
    if (!this.allowedCache) {
      const roots = (await Promise.all(this.allowedRoots.map(async (d) => {
        const r = await realpath(d).catch(() => resolve(d));
        return r === resolve(d) ? [r] : [r, resolve(d)];
      }))).flat();
      this.allowedCache = [...new Set(roots.flatMap((r) => this.allowedSuffixes.map((parts) => join(r, ...parts))))];
    }
    return this.allowedCache;
  }

  async deniedReal() {
    this.sync();
    this.deniedCache ||= (await Promise.all(this.denied.map(async (d) => {
      const r = await realpath(d).catch(() => resolve(d));
      return r === resolve(d) ? [r] : [r, resolve(d)];
    }))).flat();
    return this.deniedCache;
  }

  /** Refuses credential locations; `real` must already be a real path. */
  async check(real) {
    if (secretParts(real.split(sep).filter(Boolean))) throw new FileAccessError(403, '这个文件可能含有凭据，不能在网页上查看');
    if ((await this.allowedReal()).some((a) => within(real, a))) return;
    if ((await this.deniedReal()).some((d) => within(real, d))) throw new FileAccessError(403, '这个位置的文件含有凭据或服务数据，不能在网页上查看');
  }

  /**
   * Resolves a path as written in a reply: absolute, `~/…`, `file://…`, or relative to `base`
   * (the chat's working directory). Returns the real path of an existing file or directory.
   */
  async locate(raw, base = this.cfg.claudeCwd) {
    return resolveUserPath(raw, {
      base,
      notFoundMessage: `文件不存在：${raw}`,
      onError: (status, message) => new FileAccessError(status, message),
      checkReal: (real) => this.check(real),
    });
  }

  /** Like locate(), but the result must be a regular file. */
  async file(raw, base) {
    const real = await this.locate(raw, base);
    const st = await stat(real);
    if (!st.isFile()) throw new FileAccessError(400, '这不是文件');
    return { real, size: st.size, mtime: st.mtime };
  }
}
