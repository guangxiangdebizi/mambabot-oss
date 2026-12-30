import { posix } from 'node:path';
import { HIDDEN_DIRS, SECRET_FILE } from './hostfiles.js';

// Remote path policy shared by the machine store and the folder picker: how an owner-typed path
// becomes the form SFTP uses, how it is shown back, how sftp `ls -l` output is parsed, and which
// names are never listed (credentials, Windows profile stores). Pure functions, no I/O.

export class MachineError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export const MAX_ENTRIES = 1000;
export const LIST_TTL_MS = 10 * 1000;
// Windows keeps browser profiles, credentials and app tokens under these (macOS: Keychains).
const REMOTE_HIDDEN = new Set([...HIDDEN_DIRS, 'AppData', 'Application Data', 'Local Settings', 'Cookies', '$Recycle.Bin', 'System Volume Information', '.claude', 'Keychains']);
const REMOTE_HIDDEN_LOWER = new Set([...REMOTE_HIDDEN].map((s) => s.toLowerCase()));
export const remoteNameRules = () => ({ dirs: [...REMOTE_HIDDEN_LOWER], files: [SECRET_FILE.source, REMOTE_SECRET.source] });
const REMOTE_SECRET = /^(ntuser\.(dat|ini|pol).*|.*\.ppk|.*\.ovpn|.*\.rdp|.*\.kdb|.*\.keychain(-db)?|id_(ecdsa|ed25519)_sk(\.pub)?)$/i;
export const isDiskRoot = (p) => p === '/' || /^\/[A-Za-z]:\/$/.test(p);
export const isHiddenDir = (name) => REMOTE_HIDDEN.has(name) || REMOTE_HIDDEN_LOWER.has(String(name).toLowerCase());
export const hasHiddenSegment = (p) => String(p || '').split('/').some((s) => s && isHiddenDir(s));
// sftp prints `ls -l` lines as: mode links owner group size month day time|year name.
const LS_LINE = /^([-dlpscb])\S{9,10}\s+\S+\s+(.*?)\s+(\d+)\s+([A-Z][a-z]{2}\s+\d{1,2}\s+(?:\d{1,2}:\d{2}|\d{4}))\s(.+)$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * A remote path as the owner typed it (`D:\Projects`, `/home/me/work`) in the form SFTP uses:
 * forward slashes, absolute, Windows drives as `/D:/…`. Quotes and control characters are
 * refused (they cannot be passed through an sftp batch line safely).
 */
export function remotePath(raw) {
  let p = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!p || /[\0-\x1f"]/.test(p)) throw new MachineError(400, '路径格式不正确');
  if (/^[A-Za-z]:(\/|$)/.test(p)) p = `/${p}`;
  if (!p.startsWith('/')) throw new MachineError(400, '请填写绝对路径，例如 D:\\Projects 或 /home/me/work');
  p = posix.normalize(p);
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  if (/^\/[A-Za-z]:$/.test(p)) p += '/';
  return p;
}

/** How the owner reads a remote path: `D:\Projects\x` on Windows, as is elsewhere. */
export function displayPath(p) {
  const m = String(p).match(/^\/([A-Za-z]):(\/.*)?$/);
  if (!m) return p;
  return `${m[1].toUpperCase()}:${(m[2] || '/').replace(/\//g, '\\')}`;
}

export const isWindowsPath = (p) => /^\/[A-Za-z]:(\/|$)/.test(p);
export const fold = (p) => (isWindowsPath(p) ? p.toLowerCase() : p);
export function remoteWithin(p, root) {
  const a = fold(p);
  const r = fold(root);
  return a === r || a.startsWith(r.endsWith('/') ? r : `${r}/`);
}

/** sftp writes non-printable bytes of names as \ooo (and \\ for a backslash) in some locales. */
export function unescapeSftp(text) {
  if (!text.includes('\\')) return text;
  const bytes = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\' && /^[0-7]{3}$/.test(text.slice(i + 1, i + 4))) {
      bytes.push(parseInt(text.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (ch === '\\' && text[i + 1] === '\\') {
      bytes.push(0x5c);
      i += 1;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** One `ls -l` line from sftp, or null. */
export function parseLsLine(line, now = new Date()) {
  const m = String(line).match(LS_LINE);
  if (!m) return null;
  const [, mode, , size, date, rawName] = m;
  const name = unescapeSftp(rawName);
  const type = mode === 'd' ? 'dir' : mode === '-' ? 'file' : mode === 'l' ? 'link' : 'other';
  return { type, name, size: Number(size), date: date.replace(/\s+/g, ' '), mtime: lsDate(date, now) };
}

/** `Nov 7 01:29` (within the last ~6 months, year omitted) or `Nov 7 2025`. */
function lsDate(text, now) {
  const [mon, day, t] = text.split(/\s+/);
  const month = MONTHS.indexOf(mon);
  if (month < 0) return null;
  let d;
  if (t.includes(':')) {
    const [h, min] = t.split(':').map(Number);
    d = new Date(now.getFullYear(), month, Number(day), h, min);
    if (d.getTime() - now.getTime() > 2 * 24 * 3600 * 1000) d.setFullYear(d.getFullYear() - 1);
  } else {
    d = new Date(Number(t), month, Number(day));
  }
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export const quote = (p) => `"${String(p).replace(/\\/g, '/').replace(/"/g, '\\"')}"`;
export const joinRemote = (dir, rel) => (rel ? posix.join(dir, rel) : dir);
export const hiddenName = (name, type) => (type === 'dir' ? isHiddenDir(name) : SECRET_FILE.test(name) || REMOTE_SECRET.test(name));

/** A relative path inside a root: forward slashes, no `..`, no empty or secret segments. */
export function relParts(raw) {
  const text = String(raw ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!text) return [];
  if (/[\0-\x1f"]/.test(text)) throw new MachineError(400, '路径格式不正确');
  const parts = text.split('/').filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..')) throw new MachineError(403, '只能查看允许的目录里的文件');
  return parts;
}
