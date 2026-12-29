// One read-only child per look. Only accept a complete, compatible reply after
// successful exit: a partial list of references must never make an upload look unused.
import { execFile } from 'node:child_process';
import { isAbsolute, normalize } from 'node:path';

function checked(text, { places, ids }) {
  const result = JSON.parse(text);
  if (result?.protocol !== 'upload-refs/1' || result.places !== places.length) return null;
  const { files, unread } = result;
  if (!Array.isArray(unread) || !unread.every((file) => typeof file === 'string') || !Array.isArray(files)) return null;
  const wanted = new Set(ids);
  for (const pair of files) {
    if (!Array.isArray(pair) || pair.length !== 2) return null;
    const [file, found] = pair;
    if (typeof file !== 'string' || !file || !Array.isArray(found) || !found.length || !found.every((id) => wanted.has(id))) return null;
  }
  return { files, unread };
}

export async function nativeMentions(what, bin = process.env.AW_UPLOAD_REFS) {
  if (!bin || !isAbsolute(bin)) return null;
  // Preserve path.join normalization for callers that use relative components.
  if (what.places.some((p) => normalize(p.path) !== p.path || (p.only && p.only !== '\\.md$'))) return null;
  try {
    const input = JSON.stringify(what);
    const output = await new Promise((resolve, reject) => {
      const child = execFile(bin, [], {
        env: {}, windowsHide: true, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024,
      }, (err, text) => (err ? reject(err) : resolve(text)));
      // execFile reports a failed spawn through its callback. EMFILE can
      // leave the child with no stdio streams at all.
      if (!child.stdin) return;
      child.stdin.on('error', reject);
      child.stdout?.on('error', reject);
      child.stderr?.on('error', reject);
      child.stdin.end(input);
    });
    return checked(output, what);
  } catch { return null; }
}
