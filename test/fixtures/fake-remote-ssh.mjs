// Stand-in for `ssh <host> <launcher command>` in remote-runtime tests: runs the launcher right
// here, as if this machine were the other computer. Both command forms are understood (POSIX
// `node -e '…'` and Windows `powershell … -EncodedCommand …`). Each host gets its own home under
// FAKE_REMOTE_HOME with `claude`, `codex` and (FAKE_REMOTE_AGY set) `agy` on PATH (the fake CLIs); hosts listed in
// FAKE_REMOTE_OFFLINE fail the way ssh does when a computer is off. That computer has its own
// disk: a working directory outside its home (one of this server's paths) is not there.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, watchFile, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const args = process.argv.slice(2);
const dd = args.indexOf('--');
const host = args[dd + 1];
const cmd = args[dd + 2] || '';
if ((process.env.FAKE_REMOTE_OFFLINE || '').split(',').includes(host)) {
  process.stderr.write(`ssh: connect to host ${host} port 22: Connection refused\n`);
  process.exit(255);
}
let js;
if (cmd.startsWith('powershell ')) {
  const script = Buffer.from(cmd.split(' ').pop(), 'base64').toString('utf16le');
  js = script.match(/\$js = '([\s\S]*)'\r?\n& node -e \$js/)[1].replace(/''/g, "'");
} else {
  js = cmd.match(/^node -e '([\s\S]*)'$/)[1];
}
const home = join(process.env.FAKE_REMOTE_HOME, host);
const bin = join(home, 'bin');
mkdirSync(bin, { recursive: true });
for (const [name, file] of [['claude', process.env.FAKE_REMOTE_CLAUDE], ['codex', process.env.FAKE_REMOTE_CODEX], ['agy', process.env.FAKE_REMOTE_AGY]]) {
  if (!file) continue;
  const p = join(bin, name);
  writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`);
  chmodSync(p, 0o755);
}
const env = {
  ...process.env, HOME: home, CODEX_HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`,
};
delete env.CLAUDE_CONFIG_DIR;
const child = spawn(process.execPath, ['-e', js], { stdio: ['pipe', 'inherit', 'inherit'], env });
child.stdin.on('error', () => {});
child.on('exit', (code) => process.exit(code ?? 1));
let head = Buffer.alloc(0);
let passing = false;
/** The first lines of stdin, once they are all there: the launcher's code, the spec, (relay) a frame. */
function opening() {
  const text = head.toString('latin1').split('\n');
  if (text.length < 3) return null;
  const spec = JSON.parse(Buffer.from(text[1], 'base64').toString('utf8'));
  if (spec.mode !== 'relay') return spec;
  return text.length < 4 ? null : { ...spec, ...(JSON.parse(text[2]).spec || {}) };
}
process.stdin.on('data', (chunk) => {
  if (passing) { child.stdin.write(chunk); return; }
  head = Buffer.concat([head, chunk]);
  const spec = opening();
  if (!spec) return;
  if (spec.cwd && spec.cwd !== home && !spec.cwd.startsWith(`${home}/`)) {
    child.kill();
    process.stderr.write(`MAMBABOT_NO_CWD ${spec.cwd}\n`);
    process.exit(126);
  }
  passing = true;
  child.stdin.write(head);
});
process.stdin.on('end', () => child.stdin.end());
// A dropped connection, on demand: everything through this process stops at once.
if (process.env.FAKE_REMOTE_CUT) {
  watchFile(process.env.FAKE_REMOTE_CUT, { interval: 50 }, () => {
    if (!existsSync(process.env.FAKE_REMOTE_CUT)) return;
    child.kill('SIGKILL');
    process.exit(255);
  });
}
