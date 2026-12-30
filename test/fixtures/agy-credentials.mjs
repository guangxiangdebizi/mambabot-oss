// The forms in which `agy` has been seen to store a sign-in, and some it has not, as fixture data.
// Each: the file it lies in and what is in it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const LEGACY = 'antigravity-oauth-token';
export const UNIFIED = 'antigravity-oauth-token-unified';

export const FORMS = {
  legacy: [LEGACY, (email, token) => ({ access_token: token, id_token_email: email })],
  nested: [LEGACY, (email, token) => ({ token: { access_token: token }, id_token_email: email })],
  unified: [UNIFIED, (email, token) => ({ id_token_email: email, unified: true, token: { access_token: token } })],
  'nested-email': [UNIFIED, (email, token) => ({ unified: true, token: { refresh_token: token, id_token_email: email } })],
  // Not recognised: a layout nobody has seen, under a known name and under a new one.
  strange: [UNIFIED, (email, token) => ({ version: 9, vault: { [email]: token } })],
  renamed: ['antigravity-session-v9', (email, token) => ({ access_token: token, id_token_email: email })],
  nameless: [UNIFIED, (email, token) => ({ unified: true, token: { access_token: token } })],
};

/** Writes a sign-in of `email` into the profile `dir`; returns the file's path. */
export function writeCredentials(dir, email, form = 'legacy', token = 'secret-token') {
  const [name, record] = FORMS[form];
  mkdirSync(join(dir, 'antigravity-cli'), { recursive: true });
  const file = join(dir, 'antigravity-cli', name);
  writeFileSync(file, JSON.stringify(record(email, token)));
  return file;
}
