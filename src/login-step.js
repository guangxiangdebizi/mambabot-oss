// What the owner runs to sign in to an AI CLI, and where: once after installing it (cli-install.js),
// and again before a Claude login ends (claude-logins.js).
import { CLI_TOOLS } from './cli-tools.js';

/** The folder a login is in, when it is not the CLI's own default. */
const DIR_ENV = { claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME' };
const DIR_OPTION = { agy: '--gemini-dir' };
const HINT = {
  claude: '按提示在浏览器里登录，再把授权码粘回终端。',
  codex: '会显示一个网址和验证码，在手机或电脑上打开网址、输入验证码即可。',
  agy: '按提示打开 Google 登录链接，授权后回到这里。',
};
const HINT_ELSEWHERE = { ...HINT, agy: '请在那台电脑上按官方提示登录 Google 账号，完成后回到这里检查连接。' };

const shWord = (s) => (/^[\w./:@=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
const psWord = (s) => `'${s.replace(/'/g, "''")}'`;

/**
 * @param machine  the name of the owner's other computer it is for; without one it is this computer,
 * @param bin      with the CLI there
 * @param dir      and its login in this folder (null: the CLI's default)
 */
export function loginStep(tool, { machine = null, bin, dir = null, windows = process.platform === 'win32' } = {}) {
  const { bin: name, login } = CLI_TOOLS[tool];
  if (machine) return { where: `在「${machine}」上打开终端运行`, command: [name, ...login].join(' '), hint: HINT_ELSEWHERE[tool] };
  const word = windows ? psWord : shWord;
  const env = dir && DIR_ENV[tool];
  const run = [word(bin), ...login, ...(dir && !env ? [DIR_OPTION[tool], word(dir)] : [])].join(' ');
  return {
    where: windows ? '在服务器的 PowerShell 里运行' : '在服务器终端（工具栏 › 终端）里运行',
    command: windows ? `${env ? `$env:${env}=${word(dir)}; ` : ''}& ${run}` : `${env ? `${env}=${word(dir)} ` : ''}${run}`,
    hint: HINT[tool],
  };
}
