// The sign-in Antigravity's CLI keeps in a profile directory, in every form seen so far: under
// either file name, with the tokens at the top level or inside `token`, and the mailbox at either
// level. This is the one place that knows the form: reading an account, scanning for accounts,
// adding and renewing one all ask here. It tells who is signed in and never the tokens: nothing
// returned or thrown by it holds one (JSON.parse quotes what it could not read, so its errors stay here).
//
// Which file the CLI prefers when a profile holds both is not known. So nothing here assumes it:
// two files that name different accounts are reported as a conflict, and a renewal leaves only
// what the CLI itself wrote.
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAtomic } from './fsutil.js';

export const CREDENTIAL_DIR = 'antigravity-cli';
export const CREDENTIAL_FILES = ['antigravity-oauth-token', 'antigravity-oauth-token-unified'];

const pathOf = (dir, name) => join(dir, CREDENTIAL_DIR, name);
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const filled = (v) => typeof v === 'string' && v !== '';
const belongsTo = (email) => (file) => file.email.toLowerCase() === email.toLowerCase();

/** What a stored record says: whether it is one at all, whose it is, and whether it holds a token. */
function describe(text) {
  let record;
  try { record = JSON.parse(text); } catch { /* not recognised */ }
  const levels = [record, record?.token].filter(isRecord);
  return {
    parsed: isRecord(record),
    email: levels.map((l) => l.id_token_email).find((v) => typeof v === 'string' && v.includes('@')) || '',
    token: levels.some((l) => filled(l.access_token) || filled(l.refresh_token)),
  };
}

/** The credential files of a profile with their text: for this module only. */
async function load(dir) {
  const files = await Promise.all(CREDENTIAL_FILES.map(async (name) => {
    try {
      const text = await readFile(pathOf(dir, name), 'utf8');
      return { name, text, ...describe(text) };
    } catch (err) {
      // There, but out of reach: a file whose owner is not known, not a missing one.
      return err.code === 'ENOENT' || err.code === 'ENOTDIR' ? null : { name, text: '', ...describe('') };
    }
  }));
  return files.filter(Boolean);
}

/**
 * Who is signed in to a profile.
 *   found     a credential file with a record in it is there
 *   signedIn  one of them holds a sign-in
 *   email     the mailbox they name; '' when none does, or when they name different ones
 *   conflict  they name different mailboxes
 *   files     [{ name, email }] of every credential file there; email '' when it is not recognised
 */
export async function readCredentials(dir) {
  const files = await load(dir);
  const emails = files.map((f) => f.email).filter(Boolean);
  const conflict = emails.some((e) => e.toLowerCase() !== emails[0].toLowerCase());
  return {
    found: files.some((f) => f.parsed),
    signedIn: files.some((f) => f.token || f.email),
    email: conflict ? '' : emails[0] || '',
    conflict,
    files: files.map(({ name, email }) => ({ name, email })),
  };
}

/** The credential files of a profile that do not clearly belong to `email`: a renewal must not replace those. */
export async function foreignCredentials(dir, email) {
  return (await readCredentials(dir)).files.filter((f) => !belongsTo(email)(f));
}

/**
 * Renews the sign-in in `dir` with the one the CLI just wrote into the fresh profile `from`, when
 * both are of the account `email`. Resolves to 'done', or to the reason nothing was changed:
 * 'unrecognised' (no complete sign-in found in `from`), 'other_account' (it is somebody else's) or
 * 'occupied' (`dir` holds a credential file that is not this account's).
 */
export async function renewCredentials(from, dir, email) {
  const mine = belongsTo(email);
  const written = await load(from);
  if (written.some((f) => f.email && !mine(f))) return 'other_account';
  const fresh = written.filter((f) => f.token && mine(f));
  if (!fresh.length) return 'unrecognised';
  const present = await load(dir);
  if (!present.every(mine)) return 'occupied';
  for (const f of fresh) await writeAtomic(pathOf(dir, f.name), f.text);
  // The same account's expired sign-in under the other name goes, and only once the new one is on
  // the disk: the CLI then finds what it wrote itself, whichever name it would have looked at first.
  for (const f of present) {
    if (!fresh.some((x) => x.name === f.name)) await rm(pathOf(dir, f.name), { force: true });
  }
  return 'done';
}
