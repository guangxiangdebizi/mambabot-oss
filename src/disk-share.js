// How much of their space files share with others. A copy made with COPYFILE_FICLONE uses the blocks of
// the original until one of the two changes, so deleting it frees nothing while the original is there.
// `filefrag` (e2fsprogs, on every Linux) says it per piece of a file, on any file system.
import { execFile } from 'node:child_process';

const AT_ONCE = 500; // paths per call: the length of a command line is limited
const HEAD = /^File size of (.+) is \d+ \(\d+ blocks? of (\d+) bytes\)$/;
const PIECE = /^\s*\d+:\s+\d+\.\.\s*\d+:\s+\d+\.\.\s*\d+:\s+(\d+):.*\bshared\b/;

const run = (paths) => new Promise((resolve) => {
  execFile('filefrag', ['-v', ...paths], { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 256 * 1024 * 1024, timeout: 60000 }, (err, out) => {
    resolve(err && !out ? null : out); // one file that cannot be read makes it fail after listing the rest
  });
});

/** path → bytes shared with other files; null where nobody can tell (no filefrag: macOS, Windows). */
export async function sharedBytes(paths) {
  const shared = new Map();
  for (let i = 0; i < paths.length; i += AT_ONCE) {
    const out = await run(paths.slice(i, i + AT_ONCE));
    if (out === null) return null;
    let file = null;
    let block = 0;
    for (const line of out.split('\n')) {
      const head = HEAD.exec(line);
      if (head) { [, file] = head; block = Number(head[2]); shared.set(file, 0); continue; }
      const piece = file && PIECE.exec(line);
      if (piece) shared.set(file, shared.get(file) + Number(piece[1]) * block);
    }
  }
  return shared;
}
