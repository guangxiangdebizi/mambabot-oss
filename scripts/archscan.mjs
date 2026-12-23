#!/usr/bin/env node
// Architectural guardrail scanner for MambaBot:
// 1. Zero circular dependencies across `src/*.js` and `public/*.js`.
// 2. Strict one-way backend layering: domain/utility modules must never import HTTP or route modules.
// 3. File size ratchet: new modules <= 600 lines; legacy large modules cannot grow past their baseline.

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const MAX_NEW_FILE_LINES = 600;

// Ratchet baseline for pre-existing files above 600 lines (must only shrink over time).
export const LINE_BASELINE = {
  'src/browser.js': 700,
  'src/monitor.js': 705,
  'src/office.js': 750,
  'public/app.js': 2400,
  'public/extras.js': 1055,
  'public/style.css': 1210,
};

const HTTP_LAYER = new Set([
  'src/server.js',
  'src/http.js',
  'src/routes-account.js',
  'src/routes-center.js',
  'src/routes-chat.js',
  'src/routes-chat-selection.js',
  'src/routes-chat-extra.js',
  'src/routes-cli.js',
  'src/routes-codex-accounts.js',
  'src/routes-ecosystem.js',
  'src/routes-fileops.js',
  'src/routes-gemini-accounts.js',
  'src/routes-git.js',
  'src/routes-handoff.js',
  'src/routes-login.js',
  'src/routes-memory.js',
  'src/routes-notify.js',
  'src/routes-panels.js',
  'src/routes-project-browser.js',
  'src/routes-security.js',
  'src/routes-snippets.js',
  'src/routes-steer.js',
  'src/routes-takeover.js',
  'src/routes-terminal-ws.js',
]);

function stripComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

function countLines(code) {
  const n = code.split('\n').length;
  return code.endsWith('\n') ? n - 1 : n;
}

export function parseRelativeImports(filePath, code) {
  const clean = stripComments(code);
  const out = [];
  const re = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]|\bimport\(\s*['"](\.[^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(clean)) !== null) {
    const spec = m[1] || m[2];
    const target = normalize(resolve(dirname(filePath), spec));
    out.push(relative(ROOT, target).replace(/\\/g, '/'));
  }
  return out;
}

export function scanArchitecture(root = ROOT) {
  const files = new Map();
  for (const dir of ['src', 'public']) {
    const absDir = join(root, dir);
    for (const name of readdirSync(absDir)) {
      if (!name.endsWith('.js') && !name.endsWith('.css')) continue;
      const abs = join(absDir, name);
      const rel = `${dir}/${name}`;
      const content = readFileSync(abs, 'utf8');
      const lines = countLines(content);
      const imports = name.endsWith('.js') ? parseRelativeImports(abs, content) : [];
      files.set(rel, { rel, lines, imports });
    }
  }

  // 1. Detect circular dependencies via DFS
  const cycles = [];
  const state = new Map(); // 0=unvisited, 1=visiting, 2=done
  const stack = [];
  function dfs(node) {
    state.set(node, 1);
    stack.push(node);
    for (const dep of files.get(node)?.imports || []) {
      if (!files.has(dep)) continue;
      const st = state.get(dep) || 0;
      if (st === 1) {
        const idx = stack.indexOf(dep);
        cycles.push([...stack.slice(idx), dep]);
      } else if (st === 0) {
        dfs(dep);
      }
    }
    stack.pop();
    state.set(node, 2);
  }
  for (const rel of files.keys()) {
    if (!state.get(rel)) dfs(rel);
  }

  // 2. Layer violations: non-HTTP src modules must never import HTTP/route/server modules;
  // public/* must never import src/*.
  const layerViolations = [];
  for (const { rel, imports } of files.values()) {
    if (rel.startsWith('src/') && !HTTP_LAYER.has(rel)) {
      for (const dep of imports) {
        if (HTTP_LAYER.has(dep)) layerViolations.push(`${rel} -> ${dep} (domain cannot import HTTP layer)`);
      }
    }
    if (rel.startsWith('public/')) {
      for (const dep of imports) {
        if (dep.startsWith('src/')) layerViolations.push(`${rel} -> ${dep} (public cannot import backend src)`);
      }
    }
  }

  // 3. File size ratchet
  const sizeViolations = [];
  for (const { rel, lines } of files.values()) {
    const cap = LINE_BASELINE[rel] ?? MAX_NEW_FILE_LINES;
    if (lines > cap) sizeViolations.push(`${rel}: ${lines} lines exceeds limit ${cap}`);
  }

  return {
    fileCount: files.size,
    serverLines: files.get('src/server.js')?.lines ?? 0,
    cycles,
    layerViolations,
    sizeViolations,
    ok: !cycles.length && !layerViolations.length && !sizeViolations.length,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = scanArchitecture();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) process.exit(1);
}
