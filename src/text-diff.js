// The difference between two files as a unified diff for reading, made by git (which compares any two
// files, in a repository or not) in a process of its own: comparing large texts takes a while.
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { sanitizeChildEnv } from './proc.js';
import { GIT_SAFE } from './project-git.js';

const TIMEOUT_MS = 15000;
// Nobody reads more in a browser, and a phone would struggle to draw it. The page says it was cut.
const MAX_CHARS = 120000;
const NOTHING = '/dev/null'; // git's own word for it, on every system

/**
 * `before` and `after` are paths, null for a file that does not exist on that side. Resolves to
 * { text, truncated } with the changed passages only, { binary: true }, or { text: '' } when equal.
 */
export function textDiff(before, after) {
  const args = [...GIT_SAFE, 'diff', '--no-index', '--no-color', '--no-ext-diff', '--no-textconv', '--', before || NOTHING, after || NOTHING];
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: tmpdir(), timeout: TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
      env: sanitizeChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', GIT_CEILING_DIRECTORIES: tmpdir() }),
    }, (err, out) => {
      if (err?.code === 'ENOENT') return reject(new Error('服务器上没有 git，看不了改动内容；撤销不受影响'));
      // 1: they differ. Anything else went wrong, or was too much.
      if (err && err.code !== 1) return reject(new Error('改动太大，网页里显示不了；撤销不受影响'));
      if (/^Binary files /m.test(out.slice(0, 4000)) && !out.includes('\n@@ ')) return resolve({ binary: true });
      const at = out.search(/^@@ /m);
      const text = at < 0 ? '' : out.slice(at);
      return resolve({ text: text.slice(0, MAX_CHARS), truncated: text.length > MAX_CHARS });
    });
  });
}
