// Project-scoped fast filename search & content grep (respecting HostFiles secret/hidden rules).
// Prefers system `rg` when available for content grep, falling back seamlessly to a bounded Node
// UTF-8 scanner with zero external dependencies.
import { spawn } from 'node:child_process';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { HIDDEN_DIRS, SECRET_FILE, secretParts, within } from './hostfiles.js';
import { FileError } from './projects.js';

export const SKIP_DIRS = new Set([
  ...HIDDEN_DIRS, 'node_modules', '.venv', 'venv', 'dist', 'build', '.next', '__pycache__', '.mambabot-trash', 'target', 'vendor',
]);
const MAX_SCAN_FILES = 4000;
const MAX_GREP_FILE_BYTES = 512 * 1024;

async function walkProjectFiles(projects, key) {
  const root = await realpath(projects.rootDir(key)).catch(() => { throw new FileError(404, '项目目录不存在'); });
  const guarded = await projects.guardedReal();
  const out = [];
  const queue = [''];

  while (queue.length && out.length < MAX_SCAN_FILES) {
    const relDir = queue.shift();
    const absDir = relDir ? join(root, relDir) : root;
    let entries;
    try { entries = await readdir(absDir, { withFileTypes: true }); } catch { continue; }
    for (const d of entries) {
      if (d.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${d.name}` : d.name;
      const parts = rel.split('/');
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(d.name) || d.name.startsWith('.') || secretParts(parts)) continue;
        const abs = join(root, rel);
        if (guarded.some((g) => within(abs, g))) continue;
        queue.push(rel);
      } else if (d.isFile()) {
        if (SECRET_FILE.test(d.name) || secretParts(parts)) continue;
        out.push({ path: rel, name: d.name, abs: join(root, rel) });
        if (out.length >= MAX_SCAN_FILES) break;
      }
    }
  }
  return { root, files: out };
}

export async function findProjectFiles(projects, key, query = '', { limit = 60 } = {}) {
  const { files } = await walkProjectFiles(projects, key);
  const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) {
    return { mode: 'files', items: files.slice(0, limit).map((f) => ({ path: f.path, name: f.name })) };
  }
  const scored = [];
  for (const f of files) {
    const pLow = f.path.toLowerCase();
    const nLow = f.name.toLowerCase();
    if (!terms.every((t) => pLow.includes(t))) continue;
    let score = 0;
    for (const t of terms) {
      if (nLow === t) score += 20;
      else if (nLow.startsWith(t)) score += 12;
      else if (nLow.includes(t)) score += 8;
      else score += 3;
    }
    score -= f.path.length * 0.02;
    scored.push({ path: f.path, name: f.name, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  return { mode: 'files', items: scored.slice(0, limit).map(({ path, name }) => ({ path, name })) };
}

function tryRipgrep(root, query, limit) {
  return new Promise((resolve) => {
    const args = [
      '--json', '--smart-case', '--fixed-strings', '--max-filesize', '512K',
      '--glob', '!.git/**', '--glob', '!node_modules/**', '--glob', '!.mambabot-trash/**',
      '--glob', '!.env*', '--glob', '!*.pem', '--glob', '!*.key',
      '--', query, '.',
    ];
    const child = spawn('rg', args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    const hits = [];
    let failed = false;
    child.on('error', () => { failed = true; resolve(null); });
    const timer = setTimeout(() => { try { child.kill('SIGTERM'); } catch { /* ignore */ } }, 6000);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg.type !== 'match') continue;
        const rel = String(msg.data?.path?.text || '').replace(/^\.\//, '').replace(/\\/g, '/');
        const parts = rel.split('/');
        if (!rel || secretParts(parts) || SECRET_FILE.test(parts[parts.length - 1])) continue;
        hits.push({
          path: rel,
          line: msg.data.line_number || 1,
          text: String(msg.data.lines?.text || '').replace(/\r?\n$/, '').slice(0, 240),
        });
        if (hits.length >= limit) {
          try { child.kill('SIGTERM'); } catch { /* ignore */ }
          break;
        }
      }
    });
    child.on('close', () => {
      clearTimeout(timer);
      if (!failed) resolve(hits);
    });
  });
}

export async function grepProjectFiles(projects, key, query = '', { limit = 60 } = {}) {
  const q = String(query || '').trim();
  if (!q) return { mode: 'grep', items: [] };
  const root = await realpath(projects.rootDir(key)).catch(() => { throw new FileError(404, '项目目录不存在'); });
  const rgHits = await tryRipgrep(root, q, limit);
  if (rgHits !== null) return { mode: 'grep', items: rgHits };

  // Pure Node fallback when `rg` is not installed.
  const { files } = await walkProjectFiles(projects, key);
  const needle = q.toLowerCase();
  const hits = [];
  for (const f of files) {
    const st = await stat(f.abs).catch(() => null);
    if (!st || st.size > MAX_GREP_FILE_BYTES) continue;
    const buf = await readFile(f.abs).catch(() => null);
    if (!buf || buf.includes(0)) continue;
    const lines = buf.toString('utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(needle)) {
        hits.push({ path: f.path, line: i + 1, text: lines[i].slice(0, 240) });
        if (hits.length >= limit) return { mode: 'grep', items: hits };
      }
    }
  }
  return { mode: 'grep', items: hits };
}
