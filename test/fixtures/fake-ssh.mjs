// Stand-in for the `ssh` that opens and checks shared connections (`-O check`, `-MNf`): keeps
// one marker file per host in FAKE_SSH_STATE and appends every call to FAKE_SSH_LOG. Host
// `offline-pc` cannot be reached, like a machine that is switched off.
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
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
  process.stderr.write('ssh: connect to host 127.0.0.1 port 23662: Connection refused\n');
  process.exit(255);
}
writeFileSync(marker, '');
