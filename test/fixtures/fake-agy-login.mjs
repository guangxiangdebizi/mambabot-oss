// Fake `agy login --no-browser`: prints Google's sign-in URL, then reads the code from stdin.
// 'good-code' writes the credentials (account FAKE_AGY_LOGIN_EMAIL, in the form FAKE_AGY_LOGIN_FORM
// of agy-credentials.mjs) into $HOME/.gemini and exits 0; 'network-down' ends with a failure that has
// nothing to do with the code; anything else fails like the real CLI.
import readline from 'node:readline';
import { join } from 'node:path';
import { writeCredentials } from './agy-credentials.mjs';

process.stdout.write('Open this URL in a browser to sign in with Google:\n\n  https://accounts.google.com/o/oauth2/auth?client_id=fake&state=x\n\nPaste the authorization code (or full callback URL) and press Enter:\n');
const rl = readline.createInterface({ input: process.stdin });
rl.once('line', (line) => {
  const code = line.trim();
  if (code !== 'good-code') {
    process.stdout.write(code === 'network-down' ? `Error: exchange of ${code} failed\n` : 'Error: invalid authorization code\n');
    process.exit(1);
  }
  writeCredentials(join(process.env.HOME || '', '.gemini'), process.env.FAKE_AGY_LOGIN_EMAIL || 'added@example.test',
    process.env.FAKE_AGY_LOGIN_FORM || 'legacy', 'secret-new');
  process.exit(0);
});
rl.once('close', () => process.exit(1));
