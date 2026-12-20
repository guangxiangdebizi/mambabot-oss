import { realpath } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { sanitizeChildEnv } from './proc.js';

// Several Claude accounts of the same owner on one host: each one is a Claude Code config
// directory (CLAUDE_CONFIG_DIR) that was signed in with `claude`'s own /login. MambaBot only
// points the CLI at one of them; it never reads or moves their credentials.

/**
 * `Name|~/.claude,Other|~/.claude-other` -> [{ id, name, dir }]. `dir` is null for the CLI's
 * default directory (~/.claude), which must run with CLAUDE_CONFIG_DIR unset: setting it, even
 * to ~/.claude, moves `.claude.json` and so loses the default account's MCP and project state.
 */
export function parseAccountDirs(value, home, { nullIfPath = null } = {}) {
  const accounts = [];
  const seen = new Set();
  for (const item of (value || '').split(',')) {
    const sep = item.indexOf('|');
    if (sep < 0) continue;
    const name = item.slice(0, sep).trim();
    let path = item.slice(sep + 1).trim();
    if (path === '~' || path.startsWith('~/')) path = join(home, path.slice(1));
    if (!name || !path || !isAbsolute(path)) continue;
    path = resolve(path);
    if (seen.has(path)) continue;
    seen.add(path);
    accounts.push({ id: path, name, dir: nullIfPath && path === nullIfPath ? null : path });
  }
  return accounts;
}

export function parseClaudeAccounts(value, home) {
  return parseAccountDirs(value, home, { nullIfPath: join(home, '.claude') });
}

export function parseGeminiAccounts(value, home) {
  return parseAccountDirs(value, home);
}

export function parseCodexAccounts(value, home) {
  return parseAccountDirs(value, home);
}

/**
 * Environment for a Claude CLI child. `dir` undefined leaves the server's own environment
 * alone (no accounts configured); null selects the default directory.
 * When `AW_CLAUDE_TZ` is set, overrides (or deletes, for `system`/`host`) the server's `TZ`
 * so scheduled tasks can stay in the owner's local time while Claude matches the host region.
 */
export function claudeEnv(dir, extra = {}) {
  const claudeTz = (process.env.AW_CLAUDE_TZ || '').trim();
  const env = sanitizeChildEnv(process.env, { NO_COLOR: '1', ...extra });
  if (!('TZ' in extra) && claudeTz) {
    if (/^(system|host)$/i.test(claudeTz)) delete env.TZ;
    else env.TZ = claudeTz;
  }
  if (dir === null) delete env.CLAUDE_CONFIG_DIR;
  else if (dir) env.CLAUDE_CONFIG_DIR = dir;
  return env;
}

/**
 * Whether an `initialize` account payload represents an active login. An unauthenticated
 * Claude Code config directory still reports `apiProvider: "firstParty"` with null email/plan.
 */
export function isClaudeAuthenticated(acct) {
  if (!acct || typeof acct !== 'object') return false;
  return Boolean(acct.email || acct.plan || acct.subscriptionType || (acct.provider && acct.provider !== 'firstParty') || (acct.apiProvider && acct.apiProvider !== 'firstParty'));
}

/**
 * Whether an account's sessions live in the shared projects directory. Chats resume Claude
 * sessions by id, so switching accounts only keeps old chats going when they share it.
 */
export async function sharesProjects(account, home, defaultProjectsDir) {
  const own = join(account.dir || join(home, '.claude'), 'projects');
  try {
    return (await realpath(own)) === (await realpath(defaultProjectsDir));
  } catch {
    return false;
  }
}
