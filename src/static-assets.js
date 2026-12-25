// What the page shell needs to load in as few round trips as a phone on a long link allows:
// - content versions: a deploy unpacks every file with a new mtime, so versions come from the
//   bytes; only the files a release really changed get new URLs and leave the browser cache;
// - the static import closure of the boot module, one modulepreload each, so the whole module
//   graph is requested at once instead of one round trip per import level;
// - the boot requests (session, models, conversation list, the conversation in the address),
//   started from the HTML so they travel while the modules download and run.
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join, posix } from 'node:path';

// `import … from './x.js'`, `export … from './x.js'`, `import './x.js'` (relative specifiers only).
const IMPORT_RE = /^[ \t]*(?:import|export)\s[^'"`;]*?\bfrom\s*['"](\.{1,2}\/[\w./-]+\.m?js)['"]|^[ \t]*import\s*['"](\.{1,2}\/[\w./-]+\.m?js)['"]/gm;

export function staticImports(source) {
  return [...source.matchAll(IMPORT_RE)].map((m) => m[1] || m[2]);
}

/** Content version (and, for modules, static imports) of the files under `publicDir`, re-read only when one changes. */
export function createAssetIndex(publicDir) {
  const known = new Map(); // absolute path -> { key, version, imports }

  async function describe(abs, st = null) {
    const s = st || await stat(abs);
    const key = `${s.size}:${s.mtimeMs}`;
    const hit = known.get(abs);
    if (hit && hit.key === key) return hit;
    const buf = await readFile(abs);
    const entry = { key, version: createHash('sha256').update(buf).digest('base64url').slice(0, 12), imports: null };
    known.set(abs, entry);
    return entry;
  }

  async function importsOf(abs) {
    const entry = await describe(abs);
    entry.imports ??= /\.m?js$/.test(abs) ? staticImports(await readFile(abs, 'utf8')) : [];
    return entry.imports;
  }

  /** Every module `entry` (a path under publicDir) imports statically, directly or not, nearest first. */
  async function closure(entry) {
    const order = [];
    const seen = new Set([entry]);
    const queue = [entry];
    while (queue.length) {
      const rel = queue.shift();
      let imports;
      try { imports = await importsOf(join(publicDir, rel)); } catch { continue; }
      for (const spec of imports) {
        const dep = posix.normalize(posix.join(posix.dirname(rel), spec));
        if (dep.startsWith('..') || seen.has(dep)) continue;
        seen.add(dep);
        order.push(dep);
        queue.push(dep);
      }
    }
    return order;
  }

  return { describe, closure };
}

/*
 * The GETs the app makes first (app.js boot → showApp: session, then models, machines and the
 * list from model-picker.js, machines.js and sidebar.js refreshList; then the conversation in
 * the address via openConversation). Same URLs, so fetch() picks up the preloaded responses.
 * A snapshot taken before /api/events connects is safe: the stream replays the latest change
 * of each conversation from the last minute (events.js).
 */
export const BOOT_FETCHES = [
  '/api/session', '/api/models', '/api/machines', '/api/projects',
  '/api/conversations?limit=40&project=none&pinned=0&scheduled=tasks', '/api/conversations?pinned=1',
];
export const BOOT_SCRIPT = "(function(){var h=location.hash.slice(1);if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(h))return;var l=document.createElement('link');l.rel='preload';l.as='fetch';l.crossOrigin='anonymous';l.href='/api/conversations/'+h+'?view=window';document.head.appendChild(l)})()";
export const BOOT_SCRIPT_HASH = createHash('sha256').update(BOOT_SCRIPT).digest('base64');

/** The preload tags for a signed-in page, each line starting with `indent`. */
export function bootPreloadTags(indent) {
  const links = BOOT_FETCHES.map((u) => `${indent}<link rel="preload" as="fetch" crossorigin href="${u.replace(/&/g, '&amp;')}">`);
  return `${links.join('')}${indent}<script>${BOOT_SCRIPT}</script>`;
}
