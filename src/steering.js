// Which files of a project steer the AI that works in it, or are run by its tools on their own.
// Used to keep other people's hands off them (team-files.js). It errs on the side of locking:
// every way to read an `@` reference counts, whether or not the file exists yet.
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// Also used by the project-scoped helper on the owner's computer.
const within = (path, root) => {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
};

export const STEERING = /^(claude(\.local)?|agents(\.override)?|gemini)\.md$/i;
const AI_DIRS = new Set(['.claude', '.codex', '.gemini', '.agents', '.cursor', '.github']);
const SETTINGS = /^(\.mcp\.json|settings(\.local)?\.json|config\.toml)$/i; // hooks and tool servers they start
const SKIP = new Set(['node_modules', '.git', '.mambabot-trash']);
const MAX_DIRS = 20000;
const MAX_DOCS = 2000;
const MAX_BYTES = 2 * 1024 * 1024;

/** One spelling per path: '/' between parts, composed characters, lower case. */
export const pathKey = (rel) => String(rel).split(/[\\/]/).filter((p) => p && p !== '.').join('/').normalize('NFC').toLowerCase();

const unquote = (s) => s.replace(/\\ /g, ' ');

/** Every path an `@` in the text may mean: it may end at any character that is not a letter or digit. */
function* mentions(body) {
  for (const { index } of body.matchAll(/@/g)) {
    const line = unquote(body.slice(index + 1, index + 500).split(/[\r\n]/, 1)[0]).replace(/^["'<]/, '');
    for (const { index: end } of line.matchAll(/[^\p{L}\p{N}]|$/gu)) if (end > 0) yield line.slice(0, end);
  }
}

/** Paths named in a settings file: what a hook or a tool server runs. An escaped quote may leave a backslash at the end. */
function* commands(body) {
  for (const [token] of body.matchAll(/[^\s"'`=,;()[\]{}<>|&]+/g)) {
    yield token.replace(/\\+/g, '/').replace(/^\$\{?\w+\}?[\\/]/, '');
  }
}

/** The documents and settings that are read without anyone asking, as absolute paths. */
async function sources(root, home) {
  const docs = [];
  const settings = [];
  const queue = [{ dir: root, own: false }];
  let i = 0;
  for (; i < queue.length && i < MAX_DIRS; i += 1) {
    const { dir, own } = queue[i];
    for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && (own || !e.name.startsWith('.') || AI_DIRS.has(e.name))) queue.push({ dir: path, own: own || AI_DIRS.has(e.name) });
      } else if (STEERING.test(e.name) || (own && /\.mdc?$/i.test(e.name))) docs.push(path);
      else if (SETTINGS.test(e.name) && (own || e.name.startsWith('.'))) settings.push(path);
    }
  }
  // The folders above, and the owner's own instructions, apply here as well.
  const above = [join(home, '.claude'), join(home, '.codex'), join(home, '.gemini')];
  for (let d = dirname(root); ; d = dirname(d)) {
    above.push(d);
    if (d === dirname(d)) break;
  }
  for (const dir of above) for (const name of ['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md', 'GEMINI.md']) docs.push(join(dir, name));
  return { docs, settings, complete: i === queue.length };
}

/**
 * `files`: pathKeys of the files inside `root` that nobody but the owner may change;
 * `complete` is false when the project is too big to be sure.
 */
export async function steeringOf(root, { pinned = [], home = homedir() } = {}) {
  const real = await realpath(root);
  const files = new Set(pinned.map(pathKey));
  const { docs, settings, complete } = await sources(real, home);
  const lock = async (path) => {
    if (within(path, real)) files.add(pathKey(relative(real, path)));
    const to = await realpath(path).catch(() => null); // a link steers through what it points to
    if (to && to !== path && within(to, real)) files.add(pathKey(relative(real, to)));
    return to;
  };
  const text = async (path) => {
    const st = await stat(path).catch(() => null);
    return st?.isFile() && st.size <= MAX_BYTES ? readFile(path, 'utf8').catch(() => '') : '';
  };

  const seen = new Set(docs);
  const queue = [...docs];
  let i = 0;
  for (; i < queue.length && i < MAX_DOCS; i += 1) {
    const from = queue[i];
    await lock(from);
    for (const ref of mentions(await text(from))) {
      const path = /^~[\\/]/.test(ref) ? join(home, ref.slice(2)) : resolve(dirname(from), ref);
      if (seen.has(path) || path === real || !within(path, real)) continue;
      seen.add(path);
      if ((await lock(path)) && (await stat(path).catch(() => null))?.isFile()) queue.push(path);
    }
  }
  for (const from of settings) {
    for (const ref of commands(await text(from))) {
      for (const base of [real, dirname(from)]) {
        const path = resolve(base, ref);
        if (path !== real && within(path, real) && (await stat(path).catch(() => null))?.isFile()) await lock(path);
      }
    }
  }
  return { files, complete: complete && i === queue.length };
}

/** Git takes any folder with a HEAD file for a repository, and runs what the config beside it says. */
export const GIT_HEAD = /^head$/i;
export async function insideGitStore(root, path) {
  for (let dir = dirname(path); within(dir, root); dir = dirname(dir)) {
    if ((await readdir(dir, { withFileTypes: true }).catch(() => [])).some((e) => GIT_HEAD.test(e.name) && !e.isDirectory())) return true;
    if (dir === root) break;
  }
  return false;
}
