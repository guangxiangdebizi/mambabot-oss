// Builds CLI invocation arguments for Claude Code runs, merging per-reply overrides
// (Fast mode, the chat's context limit) cleanly with CliSettings into a single `--settings <json>` flag.

import { claudeLimitSettings } from './context-limits.js';

export function buildClaudeArgs({
  remote, prefixArgs = [], mode, handoff, resume = null,
  model = '', effort = '', serviceTier = null, extraArgs = [],
  cliSettings = null, contextWindow = 0, contextLimit = null,
}) {
  const args = [
    ...(remote ? [] : prefixArgs),
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--include-partial-messages',
    '--replay-user-messages',
    '--permission-mode', mode, '--permission-prompt-tool', 'stdio',
    '--disallowedTools', 'AskUserQuestion,CronCreate,CronDelete,CronList,ScheduleWakeup',
    '--append-system-prompt', handoff,
  ];
  if (resume?.sessionId) {
    args.push('--resume', resume.sessionId);
    if (resume.at) args.push('--resume-session-at', resume.at);
    if (resume.fork) args.push('--fork-session');
  }
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  args.push(...extraArgs);

  const overrides = serviceTier === 'fast' || contextLimit
    ? { ...(serviceTier === 'fast' ? { fastMode: true } : {}), ...claudeLimitSettings(contextLimit) } : null;
  if (cliSettings) {
    args.push(...cliSettings.claudeArgs({ window: contextWindow, overrides }));
  } else if (overrides) {
    args.push('--settings', JSON.stringify(overrides));
  }
  return args;
}
