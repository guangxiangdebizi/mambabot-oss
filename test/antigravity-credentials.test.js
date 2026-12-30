// Antigravity's stored sign-in in every form (mambabot-oss#76): recognised by one module, listed,
// added and renewed through the web page, and never shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CREDENTIAL_FILES, foreignCredentials, readCredentials, renewCredentials } from '../src/antigravity-credentials.js';
import { scanProfiles } from '../src/gemini-accounts.js';
import { GeminiService } from '../src/gemini.js';
import { SECRET_FILE } from '../src/hostfiles.js';
import { hiddenName } from '../src/remote-paths.js';
import { LEGACY, UNIFIED, writeCredentials } from './fixtures/agy-credentials.mjs';
import { finalStatus, login, makeDirs, readEvents, request, startApp, until } from './helpers.js';

const fixture = fileURLToPath(new URL('./fixtures/fake-gemini.mjs', import.meta.url));
const LOGIN = 'gemini-accounts/login';
const stored = (dir) => Object.fromEntries(readdirSync(join(dir, 'antigravity-cli')).filter((n) => /token|session/.test(n))
  .map((n) => [n, readFileSync(join(dir, 'antigravity-cli', n), 'utf8')]));

/** An app on `primary` with its log kept, and the page's way of signing in. */
async function open(dirs, primary, geminiAccounts = []) {
  const logged = [];
  const note = (...args) => logged.push(args.map(String).join(' '));
  const ctx = await startApp(dirs, { geminiBin: process.execPath, geminiPrefixArgs: [fixture], geminiDir: primary, geminiAccounts,
    log: { info: note, warn: note, error: note } });
  const cookie = await login(ctx.port, ctx.password);
  const texts = [];
  const api = async (path, body, method = body ? 'POST' : 'GET') => {
    const res = await request(ctx.port, method, `/api/${path}`, { body, cookie });
    texts.push(res.text);
    return res;
  };
  const list = async () => (await api('gemini-accounts')).json;
  /** One sign-in from the button to its end; `during` runs while Google's page is open. */
  const signIn = async (body, { email, form = 'legacy', code = 'good-code', during = () => {} }) => {
    Object.assign(process.env, { FAKE_AGY_LOGIN_EMAIL: email, FAKE_AGY_LOGIN_FORM: form });
    try {
      const started = await api(LOGIN, body);
      assert.equal(started.status, 200, started.text);
      await until(async () => (await list()).login.phase === 'awaiting_code', 'the sign-in address');
      await during();
      await api(LOGIN, { action: 'code', code });
      return await until(async () => {
        const view = (await list()).login;
        return ['done', 'failed'].includes(view.phase) && view;
      }, 'the end of the sign-in');
    } finally {
      delete process.env.FAKE_AGY_LOGIN_EMAIL;
      delete process.env.FAKE_AGY_LOGIN_FORM;
    }
  };
  const nothingLeaked = () => assert.doesNotMatch(texts.concat(logged).join('\n'), /secret-|good-code|network-down/);
  const runtimes = async () => (await api('models')).json.runtimes.filter((r) => r.provider === 'gemini').map((r) => r.id);
  return { ...ctx, cookie, api, list, signIn, nothingLeaked, runtimes, logged, close: () => ctx.app.close() };
}

test('every form of the stored sign-in is recognised, and what is told of it holds no token', async () => {
  const dirs = await makeDirs();
  const at = (name) => join(dirs.root, name);
  try {
    for (const form of ['legacy', 'nested', 'unified', 'nested-email']) {
      writeCredentials(at(form), 'one@example.test', form);
      const seen = await readCredentials(at(form));
      assert.deepEqual([seen.found, seen.signedIn, seen.email, seen.conflict], [true, true, 'one@example.test', false], form);
      assert.doesNotMatch(JSON.stringify(seen), /secret-/);
    }
    writeCredentials(at('nameless'), '', 'nameless');
    assert.deepEqual([(await readCredentials(at('nameless'))).signedIn, (await readCredentials(at('nameless'))).email], [true, '']);
    for (const form of ['strange', 'renamed']) {
      writeCredentials(at(form), 'one@example.test', form);
      assert.equal((await readCredentials(at(form))).signedIn, false, form);
    }
    writeFileSync(writeCredentials(at('broken'), 'one@example.test'), '{"access_token":"secret-half');
    assert.deepEqual(await readCredentials(at('broken')), { found: false, signedIn: false, email: '', conflict: false, files: [{ name: LEGACY, email: '' }] });
    assert.deepEqual((await readCredentials(at('nobody'))).files, []);

    // Two files: the same mailbox in other letters is one account, another mailbox is a conflict.
    writeCredentials(at('both'), 'one@example.test', 'legacy');
    writeCredentials(at('both'), 'One@Example.test', 'unified');
    assert.deepEqual([(await readCredentials(at('both'))).email, (await readCredentials(at('both'))).conflict], ['one@example.test', false]);
    writeCredentials(at('both'), 'two@example.test', 'unified');
    const two = await readCredentials(at('both'));
    assert.deepEqual([two.signedIn, two.email, two.conflict], [true, '', true]);
    assert.deepEqual(two.files, [{ name: LEGACY, email: 'one@example.test' }, { name: UNIFIED, email: 'two@example.test' }]);
    assert.deepEqual(await foreignCredentials(at('both'), 'one@example.test'), [{ name: UNIFIED, email: 'two@example.test' }]);
  } finally { await dirs.cleanup(); }
});

test('a renewal leaves exactly what the CLI wrote, or nothing changed', async () => {
  const dirs = await makeDirs();
  let n = 0;
  const profile = (...forms) => {
    const dir = join(dirs.root, `p${n += 1}`);
    for (const [form, email = 'one@example.test'] of forms) writeCredentials(dir, email, form, `secret-${n}`);
    return dir;
  };
  try {
    for (const [before, written] of [
      [['legacy'], ['legacy']], [['legacy'], ['nested']], [['legacy'], ['unified']], [['unified'], ['unified']], [['unified'], ['legacy']],
      [['legacy', 'unified'], ['unified']], [['legacy', 'unified'], ['legacy']], [['legacy', 'unified'], ['legacy', 'unified']],
    ]) {
      const home = profile(...before.map((f) => [f]));
      const fresh = profile(...written.map((f) => [f, 'One@example.test']));
      assert.equal(await renewCredentials(fresh, home, 'one@example.test'), 'done', `${before} <- ${written}`);
      assert.deepEqual(stored(home), stored(fresh), `${before} <- ${written}`);
    }
    for (const [before, written, outcome] of [
      [[['legacy']], [['unified', 'two@example.test']], 'other_account'],
      [[['legacy']], [['legacy'], ['unified', 'two@example.test']], 'other_account'],
      [[['legacy']], [['strange']], 'unrecognised'],
      [[['legacy']], [['nameless']], 'unrecognised'],
      [[['legacy']], [], 'unrecognised'],
      [[['legacy'], ['unified', 'two@example.test']], [['unified']], 'occupied'],
      [[['legacy'], ['nameless']], [['unified']], 'occupied'],
      [[['legacy'], ['strange']], [['unified']], 'occupied'],
    ]) {
      const home = profile(...before);
      const kept = stored(home);
      assert.equal(await renewCredentials(profile(...written), home, 'one@example.test'), outcome, JSON.stringify([before, written]));
      assert.deepEqual(stored(home), kept);
    }
  } finally { await dirs.cleanup(); }
});

test('unified accounts are listed like the others: primary, configured, managed at the start and while running', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  const spare = join(dirs.root, 'spare');
  const managed = (name) => join(`${primary}-profiles`, name);
  writeCredentials(primary, 'main@example.test', 'unified');
  writeCredentials(spare, 'spare@example.test', 'unified');
  writeCredentials(managed('p-new'), 'managed@example.test', 'unified');
  writeCredentials(managed('p-old'), 'control@example.test', 'legacy');
  writeCredentials(managed('p-odd'), 'odd@example.test', 'strange');
  const app = await open(dirs, primary, [{ dir: spare, id: 'S', name: 'Spare' }]);
  try {
    assert.deepEqual(await scanProfiles(`${primary}-profiles`), [managed('p-new'), managed('p-old')]);
    const { accounts } = await app.list();
    assert.deepEqual(accounts.map((a) => [a.id, a.email, a.canRenew, a.notice]), [
      ['', 'main@example.test', true, ''], ['S', 'spare@example.test', true, ''],
      [managed('p-new'), 'managed@example.test', true, ''], [managed('p-old'), 'control@example.test', true, ''],
    ]);
    assert.deepEqual(await app.runtimes(), ['gemini', 'gemini:S', `gemini:${managed('p-new')}`, `gemini:${managed('p-old')}`]);
    assert.equal((await app.api('prefs', { geminiAccount: 'S' }, 'PUT')).status, 200);
    assert.equal((await app.list()).accounts.find((a) => a.active).email, 'spare@example.test');

    // The primary account, known by its unified file alone, can be renewed.
    const view = await app.signIn({ action: 'renew', account: '' }, { email: 'main@example.test', form: 'unified' });
    assert.equal(view.phase, 'done', view.message);

    writeCredentials(managed('p-later'), 'later@example.test', 'unified');
    await new Promise((r) => setTimeout(r, 5200));
    assert.ok((await app.list()).accounts.some((a) => a.email === 'later@example.test'), 'found while running');
    app.nothingLeaked();
  } finally { await app.close(); await dirs.cleanup(); }
});

test('adding an account whose CLI writes the unified file; it is still there after a restart', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  writeCredentials(primary, 'main@example.test');
  let app = await open(dirs, primary);
  try {
    const view = await app.signIn({ action: 'start' }, { email: 'added@example.test', form: 'unified' });
    assert.deepEqual([view.phase, view.email], ['done', 'added@example.test'], view.message);
    const added = (await app.list()).accounts[1];
    assert.equal(added.email, 'added@example.test');
    assert.deepEqual(await app.runtimes(), ['gemini', `gemini:${added.id}`]);
    const again = await app.signIn({ action: 'start' }, { email: 'added@example.test', form: 'legacy' });
    assert.match(again.message, /已经在列表里/, 'one account, whatever the form');
    assert.equal(readdirSync(`${primary}-profiles`).length, 1);
    app.nothingLeaked();
    await app.close();
    app = await open(dirs, primary);
    assert.deepEqual((await app.list()).accounts.map((a) => [a.id, a.email]), [['', 'main@example.test'], [added.id, 'added@example.test']]);
  } finally { await app.close(); await dirs.cleanup(); }
});

test('renewing keeps the account id and its chats, across forms and a restart', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  const spare = join(dirs.root, 'spare');
  const configured = [{ dir: spare, id: 'S', name: 'Spare' }];
  writeCredentials(primary, 'main@example.test');
  writeCredentials(spare, 'spare@example.test', 'legacy', 'secret-old');
  let app = await open(dirs, primary, configured);
  const say = async (conv, text) => {
    const turn = await app.api(`conversations/${conv}/messages`, { text });
    assert.equal(turn.status, 201, turn.text);
    return finalStatus((await readEvents(app.port, `/api/conversations/${conv}/events?run=${turn.json.run.id}&after=0`, app.cookie)).events);
  };
  try {
    const conv = (await app.api('conversations', { runtime: 'gemini:S' })).json.conversation.id;
    assert.equal(await say(conv, 'before'), 'done');
    // The old file name with nested tokens, then the new file, then the new file over itself, then back.
    for (const [form, file] of [['nested', LEGACY], ['unified', UNIFIED], ['nested-email', UNIFIED], ['legacy', LEGACY], ['unified', UNIFIED]]) {
      const view = await app.signIn({ action: 'renew', account: 'S' }, { email: 'spare@example.test', form });
      assert.deepEqual([view.phase, view.email], ['done', 'spare@example.test'], `${form}: ${view.message}`);
      assert.deepEqual(Object.keys(stored(spare)), [file], form);
      assert.match(stored(spare)[file], /secret-new/);
      assert.deepEqual((await app.list()).accounts.map((a) => [a.id, a.email]), [['', 'main@example.test'], ['S', 'spare@example.test']]);
    }
    assert.equal(await say(conv, 'after'), 'done');
    assert.deepEqual(readdirSync(`${primary}-profiles`), [], 'the temporary profiles are gone');
    app.nothingLeaked();
    await app.close();
    app = await open(dirs, primary, configured);
    assert.deepEqual((await app.list()).accounts.map((a) => [a.id, a.email, a.canRenew]), [['', 'main@example.test', true], ['S', 'spare@example.test', true]]);
    assert.equal(await say(conv, 'after the restart'), 'done');
  } finally { await app.close(); await dirs.cleanup(); }
});

test('a failed CLI, a form that is not recognised and another mailbox are told apart, without code or token', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  writeCredentials(primary, 'main@example.test');
  const kept = stored(primary);
  const app = await open(dirs, primary);
  const renew = { action: 'renew', account: '' };
  try {
    const seen = new Map();
    for (const [name, body, how, message] of [
      ['wrong code', { action: 'start' }, { code: 'stale' }, /invalid authorization code/],
      ['failed CLI', { action: 'start' }, { code: 'network-down' }, /CLI 报告登录失败/],
      ['failed CLI, renewal', renew, { code: 'network-down' }, /CLI 报告登录失败/],
      ['unrecognised', { action: 'start' }, { form: 'strange' }, /认不出.*请先更新 MambaBot/],
      ['new file name', { action: 'start' }, { form: 'renamed' }, /认不出.*请先更新 MambaBot/],
      ['unrecognised, renewal', renew, { form: 'strange' }, /认不出.*原账号没有更改/],
      ['no mailbox, renewal', renew, { form: 'nameless' }, /认不出.*原账号没有更改/],
      ['another mailbox', renew, { email: 'other@example.test', form: 'unified' }, /不是 main@example\.test，原账号没有更改/],
      ['another mailbox, nested', renew, { email: 'other@example.test', form: 'nested' }, /不是 main@example\.test，原账号没有更改/],
    ]) {
      const view = await app.signIn(body, { email: 'main@example.test', ...how });
      assert.equal(view.phase, 'failed', name);
      assert.match(view.message, message, name);
      seen.set(name, view.message);
      assert.deepEqual(stored(primary), kept, name);
      assert.deepEqual(readdirSync(`${primary}-profiles`), [], name);
    }
    assert.equal(new Set(['wrong code', 'failed CLI', 'unrecognised', 'another mailbox'].map((k) => seen.get(k))).size, 4);
    assert.ok(app.logged.some((l) => l.includes('antigravity-session-v9')), 'the log names the file nobody knows yet');
    app.nothingLeaked();
  } finally { await app.close(); await dirs.cleanup(); }
});

test('two files that name different accounts: said on the page, nothing overwritten, and over once one is moved away', async () => {
  const dirs = await makeDirs();
  const primary = join(dirs.root, 'agy');
  const spare = join(dirs.root, 'spare');
  writeCredentials(primary, 'main@example.test');
  writeCredentials(primary, 'other@example.test', 'unified');
  writeCredentials(spare, 'spare@example.test');
  const app = await open(dirs, primary, [{ dir: spare, id: 'S', name: 'Spare' }]);
  try {
    let [main] = (await app.list()).accounts;
    assert.deepEqual([main.email, main.canRenew], [null, false], 'which one the CLI uses is not known');
    for (const said of [LEGACY, UNIFIED, 'main@example.test', 'other@example.test', join(primary, 'antigravity-cli')]) assert.ok(main.notice.includes(said), said);
    const kept = stored(primary);
    const refused = await app.api(LOGIN, { action: 'renew', account: '' });
    assert.equal(refused.status, 400);
    assert.equal(refused.json.error, main.notice);
    assert.deepEqual(stored(primary), kept);

    // The other account's file comes while Google's page is open: noticed before anything is written.
    const before = stored(spare)[LEGACY];
    const view = await app.signIn({ action: 'renew', account: 'S' }, { email: 'spare@example.test', form: 'unified',
      during: () => writeCredentials(spare, 'late@example.test', 'unified', 'secret-late') });
    assert.equal(view.phase, 'failed');
    assert.match(view.message, /原账号没有更改.*antigravity-oauth-token-unified（late@example\.test）/);
    assert.equal(stored(spare)[LEGACY], before);
    assert.match(stored(spare)[UNIFIED], /secret-late/);

    // A second file of nobody in particular stops it before the trip to Google.
    writeCredentials(spare, '', 'nameless');
    await app.list();
    const unclear = await app.api(LOGIN, { action: 'renew', account: 'S' });
    assert.equal(unclear.status, 400);
    assert.match(unclear.json.error, /认不出是哪个账号/);

    renameSync(join(primary, 'antigravity-cli', LEGACY), join(dirs.root, 'moved-away'));
    [main] = (await app.list()).accounts;
    assert.deepEqual([main.email, main.canRenew, main.notice], ['other@example.test', true, '']);
    app.nothingLeaked();
  } finally { await app.close(); await dirs.cleanup(); }
});

test('Gemini CLI in a directory it shares with Antigravity goes by its own files', async () => {
  const dirs = await makeDirs();
  try {
    writeCredentials(dirs.root, 'agy@example.test', 'unified');
    writeFileSync(join(dirs.root, 'google_accounts.json'), JSON.stringify({ active: 'gcli@example.test' }));
    const who = async (geminiFlavor) => {
      const svc = new GeminiService({ ...dirs, geminiBin: process.execPath, geminiDir: dirs.root, geminiFlavor });
      await svc.readAccount();
      return [svc.authState, svc.email];
    };
    assert.deepEqual(await who('gemini-cli'), ['ready', 'gcli@example.test']);
    assert.deepEqual(await who('agy'), ['ready', 'agy@example.test']);
    unlinkSync(join(dirs.root, 'antigravity-cli', UNIFIED));
    assert.deepEqual(await who('agy'), ['ready', 'gcli@example.test'], 'as before without a sign-in of its own');
  } finally { await dirs.cleanup(); }
});

test('the guards against showing credentials know every credential file, here and on other computers', () => {
  for (const name of [...CREDENTIAL_FILES, ...CREDENTIAL_FILES.map((n) => `${n}.0a1b2c3d.tmp`)]) {
    assert.match(name, SECRET_FILE);
    assert.equal(hiddenName(name, 'file'), true, name);
  }
  assert.equal(hiddenName('settings.json', 'file'), false);
});
