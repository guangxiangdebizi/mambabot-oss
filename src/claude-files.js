// Claude Code and files: what turn-files.js learns from its stream, and the hook that makes it wait.
//
// The `initialize` request may register hooks. For a PreToolUse one the CLI sends a `hook_callback`
// request before the tool runs, in every permission mode and for sub-agents too, and does nothing
// until it is answered (seen with 2.1.358): the one moment at which a copy is surely made before
// the change. An empty answer lets the tool go on as if there was no hook.
import { resolve } from 'node:path';
import { pathsIn } from './command-paths.js';
import runHost from './run-host.cjs';

const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
// The CLI's own tools that only look or report. Whatever else it runs (commands, sub-agents, the
// tools of other servers) may change files without saying so.
const LOOKS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'ToolSearch', 'BashOutput', 'TaskOutput', 'ExitPlanMode', 'EnterPlanMode']);

/**
 * `timeout` (seconds): a tool whose hook gets no answer in time is NOT run, so it must outlast any
 * time without a server that the reply itself survives.
 */
export const FILE_HOOKS = {
  PreToolUse: [{ matcher: [...EDITS].join('|'), hookCallbackIds: ['before-edit'], timeout: Math.ceil((2 * runHost.ORPHAN_MS) / 1000) }],
};

const fileOf = (input) => input?.file_path || input?.notebook_path || null;

/** The tools a message of the stream starts, the reply's own and those of its sub-agents. */
export function noteClaudeTools(files, run, message) {
  if (!files) return;
  for (const block of Array.isArray(message?.content) ? message.content : []) {
    if (block?.type !== 'tool_use') continue;
    if (EDITS.has(block.name) || block.name === 'Read') files.named(run, fileOf(block.input), { edit: block.name !== 'Read' });
    else if (!LOOKS.has(block.name)) {
      files.ran(run);
      for (const [path, taken] of pathsIn(block.input?.command)) files.named(run, path, { taken });
    }
  }
}

/** The CLI waits to change a file: { id, paths } of the request, for HeldAnswers. */
export function hookOf(m) {
  const path = fileOf(m.request.input?.tool_input);
  return { id: m.request_id, paths: path ? [resolve(m.request.input.cwd || '', path)] : [] };
}

/** "Go on": nothing to add, nothing against it. */
export const hookAnswer = (id, response = {}) => ({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
