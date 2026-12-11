import { gzipSync } from 'node:zlib';
import { HOST_CODE } from './run-link.js';

// How this server starts something on one of the owner's other computers: `ssh <host> <command>`
// runs Node with a few bytes of bootstrap, and the real program (run-host.cjs) follows as the
// first line of stdin. Nothing has to be installed there, and the command stays short enough for
// any shell.

/*
 * Run as `node -e <text>`. It must contain neither ' nor " (it is passed inside a PowerShell or
 * POSIX single-quoted string, and PowerShell 5.1 does not escape double quotes in native
 * arguments): strings use backticks.
 */
export const LAUNCHER = [
  'let b=Buffer.alloc(0);',
  'const f=function(c){b=Buffer.concat([b,c]);const i=b.indexOf(10);if(i<0)return;',
  'process.stdin.removeListener(`data`,f);',
  'const s=require(`zlib`).gunzipSync(Buffer.from(b.slice(0,i).toString(`latin1`),`base64`)).toString(`utf8`);',
  'const m={exports:{}};new Function(`module`,`exports`,`require`,s)(m,m.exports,require);',
  'm.exports.remoteMain(s,b.slice(i+1));};',
  'process.stdin.on(`data`,f);',
].join('');

if (/['"]/.test(LAUNCHER)) throw new Error('remote launcher must not contain quotes');

const CODE_LINE = `${gzipSync(HOST_CODE, { level: 9 }).toString('base64')}\n`;

const encodePowerShell = (script) => Buffer.from(script, 'utf16le').toString('base64');

/** The command line for `ssh <host> <command>` that starts the launcher on that computer. */
export function launcherCommand(os) {
  if (os === 'windows') {
    // PowerShell is the usual OpenSSH default shell on Windows; -EncodedCommand keeps the text
    // away from its quoting rules. The launcher's only quotes are the PowerShell ones around it.
    const script = [
      "$ProgressPreference = 'SilentlyContinue'",
      `$js = '${LAUNCHER.replace(/'/g, "''")}'`,
      '& node -e $js',
      'exit $LASTEXITCODE',
    ].join('\n');
    return `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(script)}`;
  }
  return `node -e '${LAUNCHER}'`;
}

/** What the launcher reads from stdin first: the program, then what to do. */
export const launcherInput = (spec) => `${CODE_LINE}${Buffer.from(JSON.stringify(spec), 'utf8').toString('base64')}\n`;
