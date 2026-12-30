import { homedir } from 'node:os';
import { realpath, stat } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { profilesRoot } from './gemini-accounts.js';
import { codexProfilesRoot } from './codex-accounts.js';
import { resolveUserPath, within } from './path-resolve.js';
import { IMAGE_TYPES } from './preview.js';

export { within };

// Files a reply points at can live anywhere on the host (/tmp screenshots, another checkout).
// The owner's web login already has a terminal, so reading them adds no new power; what this
// guards against is credentials ending up on a page or in a model-chosen <img>: secret files
// and folders are refused wherever they are, as are this app's own config and data.

// Never listed or served, wherever they appear in a path.
export const HIDDEN_DIRS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.azure', '.kube', '.docker', '.password-store', 'keyrings', '.system_generated']);
export const SECRET_FILE = /^(\.env(\..*)?|\.netrc|\.git-credentials|\.npmrc|\.pypirc|\.pgpass|\.credentials\.json|antigravity-oauth-token.*|\.claude\.json(\.backup)?|\.[\w-]*_history|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|.*\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;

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

const dirsOf = (accounts) => (accounts || []).map((a) => a.dir);

/**
 * What the agent CLIs save for the owner inside their otherwise refused credential folders, one
 * entry per CLI: its homes, and which paths (parts relative to a home) may be read there.
 * secretParts is checked first, and paths are real paths, so symlinks cannot widen an entry.
 */
const AGENT_ARTIFACTS = [
  { // Antigravity: artifacts and scratch images. OAuth tokens sit alongside, outside brain/.
    homes: (cfg) => [cfg.geminiDir, join(homedir(), '.gemini'), ...dirsOf(cfg.geminiAccounts)],
    allows: ([app, sub]) => (app === 'antigravity' || app === 'antigravity-cli') && sub === 'brain',
  },
  { // Claude Code: screenshots and downloads of tool calls, projects/<project>/<session>/tool-results/.
    // Images and PDF only: text results can echo whatever a command printed.
    homes: (cfg) => [join(homedir(), '.claude'), ...dirsOf(cfg.claudeAccounts)],
    allows: (parts) => {
      const ext = extname(parts.at(-1) || '').toLowerCase();
      return parts[0] === 'projects' && parts[3] === 'tool-results' && parts.length > 4 && (ext === '.pdf' || ext in IMAGE_TYPES);
    },
  },
];

export class HostFiles {
  constructor(cfg) {
    this.cfg = cfg;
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
    this.allowedCache = null;
    this.deniedCache = null;
  }

  /** [{ home, allows }] for every CLI home, both as configured and as a real path. */
  async allowedReal() {
    this.sync();
    this.allowedCache ||= (await Promise.all(AGENT_ARTIFACTS.flatMap(({ homes, allows }) => [...new Set(homes(this.cfg))]
      .filter((d) => typeof d === 'string' && d)
      .map(async (d) => {
        const r = await realpath(d).catch(() => resolve(d));
        return [...new Set([r, resolve(d)])].map((home) => ({ home, allows }));
      })))).flat();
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
    if ((await this.allowedReal()).some(({ home, allows }) => within(real, home) && allows(relative(home, real).split(sep)))) return;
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
