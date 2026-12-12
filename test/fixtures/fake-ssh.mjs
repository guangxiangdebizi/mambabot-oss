// Stand-in for `ssh` in remote folder-picker ControlMaster tests (`FAKE_SSH_STATE`), the SFTP subsystem (`-s`)
// and device-monitor tests (`FAKE_SSH_MAP` / `FAKE_SSH_OUT_<alias>`).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);

// `ssh -s <host> sftp`: the SFTP subsystem, served by fake-sftp-server.mjs.
if (args.includes('-s')) {
  if (args[args.length - 2] === 'offline-pc') {
    process.stderr.write('ssh: connect to host 127.0.0.1 port 22022: Connection refused\n');
    process.exit(255);
  }
  await (await import('./fake-sftp-server.mjs')).serve();
  process.exit(0);
}

if (process.env.FAKE_SSH_STATE && (args.includes('-O') || args.includes('-N') || !args.includes('--'))) {
  const host = args[args.length - 1];
  const marker = join(process.env.FAKE_SSH_STATE, host);
  const mode = args.includes('-O') ? 'check' : args.includes('-N') ? 'master' : 'other';
  appendFileSync(process.env.FAKE_SSH_LOG, `${mode} ${host}\n`);
  if (mode === 'check') {
    if (existsSync(marker)) process.exit(0);
    process.stderr.write(`Control socket connect(${marker}): No such file or directory\n`);
    process.exit(255);
  }
  if (host === 'offline-pc') {
    process.stderr.write('ssh: connect to host 127.0.0.1 port 22022: Connection refused\n');
    process.exit(255);
  }
  writeFileSync(marker, '');
  process.exit(0);
}

const map = Object.fromEntries((process.env.FAKE_SSH_MAP || '').split(',').filter(Boolean).map((p) => p.split('=')));
const dd = args.indexOf('--');
const alias = args[dd + 1];
const cmd = args.slice(dd + 2).join(' ');
if (args.includes('-G')) {
  const [h, port] = (map[alias] || `${alias}:22`).split(':');
  process.stdout.write(`user me\nhostname ${h}\nport ${port}\n`);
  process.exit(0);
}
appendFileSync(process.env.FAKE_SSH_LOG, `${alias}\t${cmd.slice(0, 40)}\n`);
const out = process.env[`FAKE_SSH_OUT_${alias.replace(/-/g, '_')}`];
if (!out) {
  process.stderr.write(`ssh: connect to host ${alias} port 22: Connection refused\n`);
  process.exit(255);
}
if (cmd === 'uname -s') {
  process.stdout.write(out.endsWith('.win') ? '' : 'Linux\n');
  process.exit(out.endsWith('.win') ? 1 : 0);
}
process.stdin.resume();
process.stdout.write(readFileSync(out, 'utf8'));
process.exit(0);
