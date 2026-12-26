// ACP agents (Antigravity, the Gemini CLI and others) and files: what turn-files.js learns from their
// tool calls. They write files themselves and wait for nobody: of 503 edits by Antigravity 40 % were on
// the disk before the notice arrived here. The finished call carries the change as old and new text,
// of the whole file or of a passage.
import { pathsIn } from './command-paths.js';
import { beforeEdits } from './patch-reverse.js';

const CHANGES = new Set(['edit', 'delete', 'move']);
const LOOKS = new Set(['read', 'search', 'fetch', 'think', 'switch_mode']);
// For an update that leaves the kind out: the name the call was given (normalizeAcpTool).
const KIND_OF = { Edit: 'edit', Read: 'read', Grep: 'search', WebFetch: 'fetch' };

const bytes = (text) => (typeof text === 'string' ? Buffer.from(text, 'utf8').toString('latin1') : null);
const diffsOf = (u) => (Array.isArray(u.content) ? u.content : []).filter((c) => c?.type === 'diff' && typeof c.path === 'string');

/** The files a call names, wherever the agent puts them. */
export function filesOf(u) {
  const input = u.rawInput && typeof u.rawInput === 'object' ? u.rawInput : {};
  return [...new Set([
    ...(Array.isArray(u.locations) ? u.locations : []).map((l) => l?.path), input.file_path, input.Path, input.path, ...diffsOf(u).map((d) => d.path),
  ].filter((p) => typeof p === 'string' && p))];
}

/** The files `call` would change: they get a copy before the agent gets the answer it waits for. */
export const filesOfCall = (call, name) => (CHANGES.has(call.kind || KIND_OF[name]) ? filesOf(call) : []);

/** @param u  a `tool_call` or `tool_call_update`; @param name  the call's name so far */
export function noteAcpTool(files, run, u, name) {
  if (!files) return;
  const kind = u.kind || KIND_OF[name];
  if (CHANGES.has(kind)) {
    for (const path of filesOf(u)) files.named(run, path, { edit: true });
    if (u.status !== 'completed') return;
    const diffs = diffsOf(u);
    for (const path of new Set(diffs.map((d) => d.path))) {
      const edits = diffs.filter((d) => d.path === path).map((d) => ({ oldText: bytes(d.oldText), newText: bytes(d.newText) }));
      files.rebuilt(run, path, (text, isNew) => (text === null ? undefined : beforeEdits(text, edits, { isNew })), {
        whole: (text) => edits.length === 1 && edits[0].newText === text,
      });
    }
  } else if (kind === 'read') {
    for (const path of filesOf(u)) files.named(run, path);
  } else if (!LOOKS.has(kind)) {
    files.ran(run);
    for (const [path, taken] of pathsIn(u.rawInput?.command || u.rawInput?.CommandLine)) files.named(run, path, { taken });
  }
}
