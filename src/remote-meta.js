import { remoteExit, connectionMessage, launcherError } from './ssh-diagnostics.js';
// Remote runtime metadata, capability declarations & plain-language failure explanations.
import { REMOTE_PROVIDERS } from './runtimes.js';
import { ACP_FEATURES, adapterField } from './acp-adapters.js';

export const REMOTE_TOOLS = REMOTE_PROVIDERS;
export const TOOL_NAME = { claude: 'Claude', codex: 'Codex', gemini: 'Antigravity', ...adapterField('name') };
export const CLI_NAME = { ...TOOL_NAME, claude: 'Claude Code' };

// Remote runtimes: no /btw (second process there) and no live Claude context probe,
// while dynamic slash/skill commands and mid-turn live steering match each CLI's protocol.
export const REMOTE_FEATURES = {
  ...ACP_FEATURES,
  claude: { compact: true, btw: false, context: false, commands: true, liveSteer: true },
  codex: { compact: true, btw: false, context: true, commands: true, liveSteer: true },
  gemini: { compact: true, btw: false, context: true, commands: true, liveSteer: true },
};

/** A usage limit, by whatever name: 「hit your limit」, 「hit your 5-hour limit」, 「hit your Sonnet 5 limit」. */
export const LIMIT_REACHED = /usage limit|limit reached|hit your (?:\S+ ){0,4}limit|out of credits|quota/i;
export const ACCOUNT_FAILURE = new RegExp(`Failed to authenticate|Insufficient (account )?balance|credit balance|invalid api key|not logged in|authentication expired|unauthorized|${LIMIT_REACHED.source}|API Error: 40[123]`, 'i');

/** Tool versions as the CLIs print them: `2.1.337 (Claude Code)`, `codex-cli 0.169.0`. */
export const shortVersion = (v) => (String(v || '').match(/\d+\.\d+\.\d+[\w.-]*/) || [''])[0];

/** A plain-language reason a remote run or check failed, from ssh's and the launcher's stderr. */
export function explainRemote(name, stderr = '', code, child) {
  const outcome = remoteExit(child, stderr, code);
  if (outcome.kind === 'cli') return null;
  if (outcome.error) return outcome.error;
  if (outcome.failure) return connectionMessage(name, outcome.failure);
  const s = String(outcome.stderr || '');
  let m;
  if ((m = s.match(/MAMBABOT_NO_BIN (\S+)/))) return `「${name}」上没有找到 ${m[1]}（没有安装，或不在 PATH 里）。`;
  if ((m = s.match(/MAMBABOT_NO_CWD ([^\r\n]+)/))) return `「${name}」上没有这个目录：${m[1].trim()}。`;
  if (/MAMBABOT_GONE/.test(s)) return `「${name}」上找不到原来的回复进程，无法续接。`;
  if (/MAMBABOT_LOST/.test(s)) return `和「${name}」断开太久，没能重新连上，这条回复已中断。`;
  if (/MAMBABOT_HOST/.test(s)) return `「${name}」上的执行程序没能启动，请稍后再试。`;
  if ((m = s.match(/MAMBABOT_SPAWN ([^\r\n]+)/))) return `「${name}」上的 CLI 启动失败：${m[1].trim().slice(0, 160)}`;
  if (outcome.kind === 'direct') return launcherError(s);
  return null;
}
