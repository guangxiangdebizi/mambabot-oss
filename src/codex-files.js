// Codex and files: what turn-files.js learns from its items. A `fileChange` item starts just before
// the patch is applied, and Codex waits for nobody, so the copy often comes too late. The finished
// item then says what changed: the diff of a file, or the whole text of one that came or went.
import { pathsIn } from './command-paths.js';
import { beforeDiff } from './patch-reverse.js';

const bytes = (text) => Buffer.from(String(text ?? ''), 'utf8').toString('latin1');

/** What a file was before `change`, for TurnFiles.rebuilt. */
function earlier({ kind, diff }) {
  if (kind?.type === 'add') return (text, isNew) => (isNew && text === bytes(diff) ? null : undefined);
  if (kind?.type === 'delete') return (text) => (text === null ? bytes(diff) : undefined);
  return (text) => (text === null ? undefined : beforeDiff(text, bytes(kind?.move_path ? diff.replace(/\n\nMoved to: [^\n]*$/, '') : diff)));
}

/** @param at  when Codex says it happened, in ms */
export function noteCodexItem(files, run, item, { completed, at }) {
  if (!files) return;
  if (item.type === 'fileChange') {
    for (const change of item.changes || []) {
      const to = change.kind?.move_path || null;
      if (!completed) for (const path of [change.path, to]) files.named(run, path, { edit: true });
      else if (item.status === 'completed') {
        files.rebuilt(run, change.path, earlier(change), { at, source: to, whole: () => change.kind?.type !== 'update' });
        if (to) files.rebuilt(run, to, (text, isNew) => (isNew ? null : undefined), { at, whole: () => true });
      }
    }
  } else if (!completed && item.type === 'commandExecution') {
    // Codex sorts out itself which commands only read, list or search.
    const actions = item.commandActions || [];
    if (!actions.length || actions.some((a) => !['read', 'listFiles', 'search'].includes(a?.type))) files.ran(run);
    for (const [path, taken] of pathsIn(item.command)) files.named(run, path, { cwd: item.cwd || null, taken });
  } else if (!completed && ['mcpToolCall', 'dynamicToolCall', 'collabAgentToolCall'].includes(item.type)) files.ran(run);
}

/** The files `item` would change: they get a copy before Codex gets the answer it waits for. */
export const filesOfItem = (item) => (item?.type === 'fileChange' ? item.changes || [] : []).flatMap((c) => [c.path, c.kind?.move_path]).filter(Boolean);
