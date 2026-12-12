// SSH config host alias parser supporting recursive `Include` directives (relative to ~/.ssh,
// tilde-expanded, and simple wildcard `*` filenames), cycle-safe and zero external dependencies.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_FILES = 40;

/** Pure single-buffer alias extractor (kept compatible with existing sshHosts callers). */
export function parseSshHostsText(text) {
  const hosts = [];
  for (const line of String(text || '').split('\n')) {
    const clean = line.replace(/#.*$/, '').trim();
    const m = clean.match(/^Host(?:\s*=\s*|\s+)(.+)$/i);
    if (!m) continue;
    for (const h of m[1].split(/\s+/)) {
      if (h && ALIAS_RE.test(h) && !hosts.includes(h)) hosts.push(h);
    }
  }
  return hosts;
}

function globMatch(name, pattern) {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${esc}$`).test(name);
}

async function expandInclude(baseDir, rawPattern) {
  const expanded = rawPattern.replace(/^~(?=$|\/)/, homedir());
  const full = isAbsolute(expanded) ? expanded : join(baseDir, expanded);
  if (!full.includes('*') && !full.includes('?')) return [full];
  const dir = dirname(full);
  const pat = basename(full);
  const names = await readdir(dir).catch(() => []);
  return names.filter((n) => globMatch(n, pat)).sort().map((n) => join(dir, n));
}

/** Reads an ssh_config file and follows `Include` directives recursively (cycle-safe). */
export async function readSshHosts(configPath = join(homedir(), '.ssh', 'config')) {
  const hosts = [];
  const visited = new Set();
  const baseDir = dirname(configPath);

  const walk = async (filePath) => {
    if (visited.has(filePath) || visited.size >= MAX_FILES) return;
    visited.add(filePath);
    const text = await readFile(filePath, 'utf8').catch(() => '');
    if (!text) return;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.replace(/#.*$/, '').trim();
      if (!line) continue;
      const inc = line.match(/^Include(?:\s*=\s*|\s+)(.+)$/i);
      if (inc) {
        for (const token of inc[1].split(/\s+/).filter(Boolean)) {
          const targets = await expandInclude(baseDir, token);
          for (const t of targets) await walk(t);
        }
        continue;
      }
      const hm = line.match(/^Host(?:\s*=\s*|\s+)(.+)$/i);
      if (hm) {
        for (const h of hm[1].split(/\s+/)) {
          if (h && ALIAS_RE.test(h) && !hosts.includes(h)) hosts.push(h);
        }
      }
    }
  };

  await walk(configPath);
  return hosts;
}
