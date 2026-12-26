// File work for the fake CLIs. A prompt line `files [steps]` (JSON) has them really change files in
// their working directory and report it the way the real CLI does:
//   { write, text } { edit, from, to } { read } { remove } { move, to } { chmod, mode } { wait: ms }
//   { run: "command", does: [steps] }   a shell command and what it does, unknown to whoever listens
// `late`: the change is on the disk before anything is said about it. `ask`: the owner is asked first.
// `hunk`: an ACP diff of the passage only, not of the whole file. `sub`: done by a sub-agent.
import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

// FAKE_FILE_STEPS: a JSON file { prompt: steps }, for prompts that should read like a person's.
export const stepsIn = (text) => {
  const said = String(text || '');
  if (process.env.FAKE_FILE_STEPS) { const book = JSON.parse(readFileSync(process.env.FAKE_FILE_STEPS, 'utf8')); if (Object.hasOwn(book, said.trim())) return book[said.trim()]; }
  const m = /^files (\[.*\])$/m.exec(said);
  return m && JSON.parse(m[1]);
};
// A tool takes a moment to get going. On a loaded machine whoever hears of it needs that long to act.
export const START_MS = 200;
export const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
export const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };
export const pathOf = (step) => step.write ?? step.edit ?? step.read ?? step.remove ?? step.move ?? null;

export function change(step) {
  if (step.write !== undefined) { mkdirSync(dirname(resolve(step.write)), { recursive: true }); writeFileSync(step.write, step.text); }
  if (step.edit) writeFileSync(step.edit, readText(step.edit).replace(step.from, () => step.to));
  if (step.remove) rmSync(step.remove, { recursive: true });
  if (step.move) renameSync(step.move, step.to);
  if (step.chmod) chmodSync(step.chmod, step.mode);
  for (const s of step.does || []) change(s);
}

const linesOf = (text) => (text === null ? [] : text.match(/[^\n]*\n|[^\n]+$/g) || []);

/** One hunk with a line of context around it, as Codex writes them. */
export function unifiedDiff(before, after) {
  const [a, b] = [linesOf(before), linesOf(after)];
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top += 1;
  let end = 0;
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const from = Math.max(0, top - 1);
  const [aTo, bTo] = [Math.min(a.length, a.length - end + 1), Math.min(b.length, b.length - end + 1)];
  const row = (mark, line) => (line.endsWith('\n') ? `${mark}${line}` : `${mark}${line}\n\\ No newline at end of file\n`);
  const range = (lo, hi) => (hi === lo ? `${lo},0` : hi - lo === 1 ? `${lo + 1}` : `${lo + 1},${hi - lo}`);
  return [`@@ -${range(from, aTo)} +${range(from, bTo)} @@\n`, ...a.slice(from, top).map((l) => row(' ', l)),
    ...a.slice(top, a.length - end).map((l) => row('-', l)), ...b.slice(top, b.length - end).map((l) => row('+', l)), ...a.slice(a.length - end, aTo).map((l) => row(' ', l))].join('');
}
