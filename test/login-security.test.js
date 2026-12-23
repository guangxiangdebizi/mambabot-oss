import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { SessionStore, passwordWeakness } from '../src/auth.js';
import { LoginGuard, issueDevice, networkOf, readDevice } from '../src/login-guard.js';
import { SECOND_FACTOR_FILE, TwoFactor, base32, totpAt } from '../src/two-factor.js';
import { login, makeDirs, request, startApp, until } from './helpers.js';

const MIN = 60 * 1000;
const cookiesOf = (res) => Object.fromEntries((res.headers['set-cookie'] || []).map((c) => c.split(';')[0].split(/=(.*)/s).slice(0, 2)));
const codeNow = (secret, shift = 0) => totpAt(secret, Math.floor(Date.now() / 30000) + shift);

test('guard: a network is locked after five wrong keys, for twice as long each time', () => {
  let t = 1e12;
  const g = new LoginGuard({ now: () => t });
  const wrong = (ip) => g.attempt({ ip }).done(false).lockedMs;
  const locks = [];
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < 4; i += 1) assert.equal(wrong('1.2.3.4'), 0);
    locks.push(wrong('1.2.3.4') / MIN);
    assert.equal(g.attempt({ ip: '1.2.3.4' }).allowed, false);
    t += locks.at(-1) * MIN + 1;
  }
  assert.deepEqual(locks, [15, 30, 60]);
});

test('guard: attempts in parallel are counted before the key is checked', () => {
  const g = new LoginGuard({ maxInFlight: 100 });
  const open = Array.from({ length: 50 }, () => g.attempt({ ip: '1.2.3.4' })).filter((a) => a.allowed);
  assert.equal(open.length, 5);
});

test('guard: strangers on many addresses hit a ceiling; a browser that signed in before does not', () => {
  let t = 1e12;
  const g = new LoginGuard({ now: () => t });
  let flooded = 0;
  for (let i = 0; i < 40; i += 1) {
    const a = g.attempt({ ip: `10.0.0.${i}` });
    if (a.allowed && a.done(false).flooded) flooded += 1;
  }
  assert.equal(g.strangers.length, 20);
  assert.equal(flooded, 1, 'reported once');
  assert.equal(g.attempt({ ip: '9.9.9.9' }).allowed, false);
  const mine = g.attempt({ ip: '9.9.9.9', known: 'device:a' });
  assert.equal(mine.allowed, true, 'the owner is not locked out by others');
  mine.done(true);
  t += 15 * MIN + 1;
  assert.equal(g.attempt({ ip: '9.9.9.9' }).allowed, true);
});

test('guard: IPv6 counts per /64, mapped IPv4 as IPv4', () => {
  assert.equal(networkOf('2001:db8:1:2:aaaa::1'), networkOf('2001:0db8:1:2:bbbb:1:2:3'));
  assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:3::1'));
  assert.equal(networkOf('::ffff:1.2.3.4'), '1.2.3.4');
  assert.equal(networkOf('::1'), '0:0:0:0::/64');
});

test('device cookies: only genuine ones count, and a new login key voids them', () => {
  const record = { hash: Buffer.from('a'.repeat(64)).toString('base64') };
  const cookie = issueDevice(record);
  assert.ok(readDevice(cookie, record));
  assert.equal(readDevice(`${cookie}x`, record), null);
  assert.equal(readDevice(`forged.${cookie.split('.')[1]}`, record), null);
  assert.equal(readDevice(cookie, { hash: Buffer.from('b'.repeat(64)).toString('base64') }), null);
  assert.equal(readDevice(undefined, record), null);
});

test('TOTP matches the RFC 6238 vectors; codes and recovery codes work once', async () => {
  const secret = base32(Buffer.from('12345678901234567890'));
  for (const [sec, code] of [[59, '287082'], [1111111109, '081804'], [1234567890, '005924'], [20000000000, '353130']]) {
    assert.equal(totpAt(secret, Math.floor(sec / 30)), code);
  }
  const dirs = await makeDirs();
  try {
    let t = 1.8e12;
    const tf = new TwoFactor(dirs.configDir, { now: () => t });
    const step = () => Math.floor(t / 30000);
    const s = tf.begin('mambabot.example').secret;
    assert.equal(await tf.enable('000000x'), false);
    const codes = await tf.enable(totpAt(s, step()));
    assert.equal(codes.length, 8);
    assert.equal(await tf.verify(totpAt(s, step())), null, 'the setup code is spent');
    t += 30000;
    const code = totpAt(s, step());
    assert.deepEqual(await Promise.all([tf.verify(code), tf.verify(code)]), ['totp', null]);
    t += 5 * MIN;
    assert.equal(await tf.verify(code), null, 'too old');
    assert.equal(await tf.verify(codes[0].toLowerCase()), 'recovery');
    assert.equal(await tf.verify(codes[0]), null);
    const again = await new TwoFactor(dirs.configDir, { now: () => t }).load();
    assert.equal(again.status().recoveryLeft, 7);
    const raw = await readFile(join(dirs.configDir, SECOND_FACTOR_FILE), 'utf8');
    assert.ok(!raw.includes(codes[1].replaceAll('-', '')), 'recovery codes are stored hashed');
    tf.begin();
    t += 11 * MIN;
    assert.equal(await tf.enable('123456'), null, 'setup expires');
  } finally { await dirs.cleanup(); }
});

test('weak login keys are named; sessions left unused end', async () => {
  for (const bad of ['short', '123456789012345', 'aaaaaaaaaaaaaaa', 'password123456', '']) assert.ok(passwordWeakness(bad), bad);
  for (const good of ['correct horse battery', 'new-strong-password-123', 'q7Rk2mZx90Lt']) assert.equal(passwordWeakness(good), null, good);
  const dirs = await makeDirs();
  try {
    const store = new SessionStore(join(dirs.dataDir, 's.json'), 1000 * MIN, 10 * MIN);
    const token = await store.create();
    assert.equal(store.validate(token), true);
    [...store.sessions.values()][0].lastSeenAt -= 11 * MIN;
    assert.equal(store.validate(token), false);
  } finally { await dirs.cleanup(); }
});

test('login: guessing locks out the stranger, not the owner\'s browser; both are on record', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  const post = (password, cookie) => request(ctx.port, 'POST', '/api/login', { body: { password }, cookie });
  try {
    const first = await post(ctx.password);
    const jar = cookiesOf(first);
    assert.ok(jar.aw_session && jar.aw_device);
    assert.match(first.headers['set-cookie'][1], /HttpOnly; SameSite=Strict/);
    for (let i = 0; i < 5; i += 1) assert.equal((await post(`wrong${i}`)).status, 401);
    assert.equal((await post(ctx.password)).status, 429, 'the stranger waits even with the right key');
    const back = await post(ctx.password, `aw_device=${jar.aw_device}`);
    assert.equal(back.status, 200, 'the known browser signs in meanwhile');
    assert.equal(cookiesOf(back).aw_device, undefined, 'and keeps its cookie');
    assert.equal((await post(ctx.password, 'aw_device=%')).status, 429, 'a broken cookie is no cookie');
    const cookie = `aw_session=${jar.aw_session}`;
    const audit = (await request(ctx.port, 'GET', '/api/security/audit', { cookie })).json.items;
    assert.equal(audit.filter((x) => x.action === 'login_failed').length, 5);
    assert.match(audit.find((x) => x.action === 'login_failed').summary, /暂停 15 分钟/);
    assert.ok(!JSON.stringify(audit).includes('wrong0'), 'tried keys are not written down');
    const alerts = async () => (await request(ctx.port, 'GET', '/api/notifications', { cookie })).json.items.filter((x) => x.kind === 'security').map((x) => x.title);
    assert.deepEqual(await alerts(), ['有人在反复试登录密钥'], 'the first login of an installation and known browsers are no news');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('a browser that was never here before is reported', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    await login(ctx.port, ctx.password);
    const cookie = await login(ctx.port, ctx.password);
    const items = (await request(ctx.port, 'GET', '/api/notifications', { cookie })).json.items;
    assert.deepEqual(items.map((x) => [x.title, x.severity]), [['有新的浏览器登录了', 'high']]);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('a session from before device cookies gets one on the next page load', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const res = await request(ctx.port, 'GET', '/api/session', { cookie });
    const device = cookiesOf(res).aw_device;
    assert.ok(device);
    const again = await request(ctx.port, 'GET', '/api/session', { cookie: `${cookie}; aw_device=${device}` });
    assert.equal(again.headers['set-cookie'], undefined);
    assert.equal((await request(ctx.port, 'GET', '/api/session')).headers['set-cookie'], undefined, 'strangers get none');
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('two-step login end to end: set up, sign in, recovery code, switch off', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const other = await login(ctx.port, ctx.password);
    const api = (method, path, body) => request(ctx.port, method, path, { body, cookie });
    const signIn = (body) => request(ctx.port, 'POST', '/api/login', { body });
    assert.equal((await request(ctx.port, 'POST', '/api/auth/2fa/begin', { body: {} })).status, 401);
    assert.equal((await api('POST', '/api/auth/2fa/begin', { currentPassword: 'nope' })).status, 403);
    const { secret, uri } = (await api('POST', '/api/auth/2fa/begin', { currentPassword: ctx.password })).json;
    assert.match(uri, /^otpauth:\/\/totp\/MambaBot:127\.0\.0\.1\?secret=[A-Z2-7]{32}&issuer=MambaBot$/);
    assert.equal((await signIn({ password: ctx.password })).status, 200, 'nothing changes before a code is confirmed');
    const on = await api('POST', '/api/auth/2fa/enable', { code: codeNow(secret, -1) });
    assert.equal(on.status, 200);
    assert.equal(on.json.twoFactor.enabled, true);
    assert.equal((await request(ctx.port, 'GET', '/api/todos', { cookie: other })).status, 401, 'other browsers are signed out');

    const half = await signIn({ password: ctx.password });
    assert.deepEqual([half.status, half.json.needCode, half.headers['set-cookie']], [401, true, undefined]);
    assert.equal((await signIn({ password: 'nope', code: codeNow(secret) })).json.needCode, undefined, 'a wrong key says nothing about the code');
    const bad = await signIn({ password: ctx.password, code: 'AAAA-AAAA-AAAA-AAAA' });
    assert.deepEqual([bad.status, bad.json.needCode], [401, true]);
    const code = codeNow(secret, 0);
    assert.equal((await signIn({ password: ctx.password, code })).status, 200);
    assert.equal((await signIn({ password: ctx.password, code })).status, 401, 'no replay');
    assert.equal((await signIn({ password: ctx.password, code: on.json.recoveryCodes[0] })).status, 200);
    const status = (await api('GET', '/api/auth/sessions')).json;
    assert.equal(status.twoFactor.recoveryLeft, 7);
    assert.equal(JSON.stringify(status).includes(secret), false);
    const inbox = (await api('GET', '/api/notifications')).json.items;
    assert.ok(inbox.some((x) => x.title.includes('输对了登录密钥')));

    assert.equal((await api('POST', '/api/auth/2fa/disable', { currentPassword: 'nope' })).status, 403);
    assert.equal((await api('POST', '/api/auth/2fa/disable', { currentPassword: ctx.password })).json.twoFactor.enabled, false);
    assert.equal((await signIn({ password: ctx.password })).status, 200);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('asking for the key again inside a session is limited too, without ending the session', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const change = (currentPassword, newPassword = 'q7Rk2mZx90Lt') => request(ctx.port, 'POST', '/api/auth/password', { cookie, body: { currentPassword, newPassword } });
    assert.equal((await change(ctx.password, 'short')).status, 400);
    for (let i = 0; i < 5; i += 1) assert.equal((await change(`nope${i}`)).status, 403);
    assert.equal((await change(ctx.password)).status, 429);
    assert.equal((await request(ctx.port, 'GET', '/api/todos', { cookie })).status, 200);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});

test('signing a browser out ends its open connections, not only its next request', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const mine = await login(ctx.port, ctx.password);
    const theirs = await login(ctx.port, ctx.password);
    const open = (cookie) => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: ctx.port, path: '/api/events', headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookie } }, (res) => {
        const state = { closed: false };
        res.on('data', () => {});
        res.on('error', () => {});
        res.on('close', () => { state.closed = true; });
        resolve(state);
      }).on('error', reject);
    });
    const [a, b] = [await open(mine), await open(theirs)];
    const res = await request(ctx.port, 'POST', '/api/auth/sessions/revoke-others', { cookie: mine, body: {} });
    assert.equal(res.json.revoked, 1);
    await until(() => b.closed, 'the other browser\'s stream closed', 3000);
    assert.equal(a.closed, false);
    assert.equal((await request(ctx.port, 'POST', '/api/logout', { cookie: mine, body: {} })).status, 200, 'logout still answers');
    await until(() => a.closed, 'own stream closed', 3000);
  } finally { await ctx.app.close(); await dirs.cleanup(); }
});
