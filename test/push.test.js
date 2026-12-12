import assert from 'node:assert/strict';
import test from 'node:test';
import http from 'node:http';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify } from 'node:crypto';
import { NotificationHub } from '../src/notify.js';
import { WebPush, encryptPayload, vapidAuthorization } from '../src/webpush.js';
import { snapshot } from '../public/offline-cache.js';
import { login, makeDirs, request, startApp } from './helpers.js';

const NL = String.fromCharCode(10);
const b = (s) => Buffer.from(s.replace(/\s+/g, ''), 'base64url');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

// RFC 8291 §5 and Appendix A.
const RFC = {
  plaintext: b('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24'),
  asPrivate: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: b('q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94'),
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: b('DGv6ra1nlYgDCS1FRnbzlw'),
  header: b(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z 9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
    mlMoZIIgDll6e3vCYLocInmYWAmS6Tlz AC8wEqKK6PBru3jl7A8`),
  ciphertext: b(`8pfeW0KbunFT06SuDKoJH9Ql87S1QUrd irN6GcG7sFz1y1sqLgVi1VhjVkHsUoEs
    bI_0LpXMuGvnzQ`),
  message: b(`DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
    mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
    pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`),
};

/** What a browser does with a push message: aes128gcm decryption with its own private key. */
function decrypt(body, uaEcdh, authSecret) {
  const salt = body.subarray(0, 16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const prkKey = hmac(authSecret, uaEcdh.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from('WebPush: info\0'), uaEcdh.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const d = createDecipheriv('aes-128-gcm', hmac(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16),
    hmac(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12));
  d.setAuthTag(ct.subarray(-16));
  const out = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  let i = out.length - 1;
  while (out[i] === 0) i -= 1;
  assert.equal(out[i], 2, 'last record delimiter');
  return out.subarray(0, i);
}

function subscriber(endpoint) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return { ecdh, auth, sub: { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } } };
}

/** Checks `Authorization: vapid t=…, k=…` the way a push service does; returns the JWT claims. */
function checkVapid(header, publicKey) {
  const m = /^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/.exec(header);
  assert.ok(m, header);
  assert.equal(m[4], publicKey);
  const pub = b(m[4]);
  const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') }, format: 'jwk' });
  assert.ok(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: 'ieee-p1363' }, b(m[3])), 'ES256 signature');
  assert.deepEqual(JSON.parse(b(m[1])), { typ: 'JWT', alg: 'ES256' });
  return JSON.parse(b(m[2]));
}

test('webpush: RFC 8291 Appendix A test vector, byte for byte', () => {
  const out = encryptPayload(RFC.plaintext, { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: RFC.salt, asPrivate: RFC.asPrivate });
  assert.equal(out.length, 144);
  assert.deepEqual(out.subarray(0, 86), RFC.header);
  assert.deepEqual(out.subarray(86), RFC.ciphertext);
  assert.deepEqual(out, RFC.message);
  const ua = createECDH('prime256v1');
  ua.setPrivateKey(RFC.uaPrivate);
  assert.equal(decrypt(out, ua, b(RFC.auth)).toString(), 'When I grow up, I want to be a watermelon');
});

test('webpush: fresh keys and salt every time, decryptable by the subscriber only', () => {
  const s = subscriber('https://push.example.net/x');
  const a = encryptPayload('你好', s.sub.keys);
  const c = encryptPayload('你好', s.sub.keys);
  assert.notDeepEqual(a.subarray(0, 86), c.subarray(0, 86));
  assert.equal(decrypt(a, s.ecdh, s.auth).toString(), '你好');
  const other = subscriber('https://push.example.net/y');
  assert.throws(() => decrypt(a, other.ecdh, s.auth));
});

test('webpush: VAPID keys persisted 0600 and stable, ES256 JWT, subscription checks and replacement', async () => {
  const dirs = await makeDirs();
  try {
    const wp = await new WebPush({ dataDir: dirs.dataDir }).load();
    const key = wp.publicKey;
    assert.equal(b(key).length, 65);
    assert.equal((await stat(join(dirs.dataDir, 'vapid.json'))).mode & 0o777, 0o600);
    assert.equal((await new WebPush({ dataDir: dirs.dataDir }).load()).publicKey, key, 'same key after restart');
    await writeFile(join(dirs.dataDir, 'push-subscriptions.json'), '{not json');
    const broken = await new WebPush({ dataDir: dirs.dataDir }).load();
    assert.equal(broken.count(), 0, 'an unreadable list does not stop the server');

    const now = Date.UTC(2026, 11, 12, 8);
    const claims = checkVapid(vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', wp.vapid, { now }), key);
    assert.equal(claims.aud, 'https://fcm.googleapis.com');
    assert.equal(claims.exp, now / 1000 + 12 * 3600);
    assert.match(claims.sub, /^https:\/\//);

    const s = subscriber('https://web.push.apple.com/abc');
    await assert.rejects(wp.subscribe({ ...s.sub, endpoint: 'http://evil.example/x' }), { status: 400 });
    await assert.rejects(wp.subscribe({ ...s.sub, keys: { ...s.sub.keys, auth: 'AAAA' } }), { status: 400 });
    assert.equal((await wp.subscribe(s.sub, { label: 'iPhone' })).devices, 1);
    assert.equal((await wp.subscribe(s.sub)).devices, 1, 'same browser again is one device');
    const renewed = subscriber('https://web.push.apple.com/def');
    assert.equal((await wp.subscribe(renewed.sub, { replaces: s.sub.endpoint })).devices, 1);
    const again = await new WebPush({ dataDir: dirs.dataDir }).load();
    assert.deepEqual(again.subs.map((x) => [x.endpoint, x.label]), [['https://web.push.apple.com/def', 'iPhone']]);
    assert.equal((await stat(join(dirs.dataDir, 'push-subscriptions.json'))).mode & 0o777, 0o600);
    await writeFile(join(dirs.dataDir, 'vapid.json'), '{"publicKey":"AAAA","privateKey":"BBBB"}');
    const rekeyed = await new WebPush({ dataDir: dirs.dataDir }).load();
    assert.equal(b(rekeyed.publicKey).length, 65, 'a damaged key file is replaced, not fatal');
  } finally {
    await dirs.cleanup();
  }
});

test('webpush: a first-class outbound channel — levels, quiet hours, urgent bypass', async () => {
  const dirs = await makeDirs();
  try {
    const sent = [];
    const fetchImpl = async (url, init) => { sent.push({ url, init }); return { ok: true, status: 201 }; };
    const hub = await new NotificationHub({ dataDir: dirs.dataDir, fetchImpl, now: () => new Date(2026, 11, 12, 23, 30) }).load();
    const s = subscriber('https://updates.push.services.mozilla.com/wpush/v2/abc');
    await hub.webPush.subscribe(s.sub);
    assert.equal(hub.publicConfig().pushDevices, 1);

    await hub.dispatch({ kind: 'run_done', severity: 'normal', title: '回复已完成' });
    await hub.updateConfig({ quietHours: { enabled: true, start: '23:00', end: '08:00' } });
    await hub.dispatch({ kind: 'run_error', severity: 'high', title: '回复出错' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 0, 'below the level, or quiet hours');

    await hub.dispatch({ kind: 'approval_required', severity: 'urgent', title: '等待授权：部署', body: 'Bash · npm run deploy', convId: 'c-42' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, s.sub.endpoint);
    assert.equal(sent[0].init.headers.Urgency, 'high');
    assert.equal(sent[0].init.headers['Content-Encoding'], 'aes128gcm');
    const msg = JSON.parse(decrypt(sent[0].init.body, s.ecdh, s.auth));
    assert.deepEqual([msg.title, msg.body, msg.convId, msg.severity], ['等待授权：部署', 'Bash · npm run deploy', 'c-42', 'urgent']);
    assert.equal(msg.id, hub.list().items[0].id, 'same tag as the in-page notification');

    await hub.updateConfig({ enabled: false });
    await hub.dispatch({ kind: 'approval_required', severity: 'urgent', title: 'x' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 1, 'master switch off');
  } finally {
    await dirs.cleanup();
  }
});

test('webpush: end to end — routes, a local push endpoint decrypts it, gone endpoints dropped', async () => {
  const dirs = await makeDirs();
  const got = [];
  let reply = 201;
  const mock = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks) }); res.writeHead(reply).end(); });
  });
  await new Promise((r) => mock.listen(0, '127.0.0.1', r));
  const pushOrigin = `http://127.0.0.1:${mock.address().port}`;
  const { app, port, password } = await startApp(dirs);
  try {
    assert.equal((await request(port, 'GET', '/api/notifications/vapid-key')).status, 401);
    const cookie = await login(port, password);
    const { publicKey } = (await request(port, 'GET', '/api/notifications/vapid-key', { cookie })).json;
    const s = subscriber(`${pushOrigin}/push/device-1`);

    const bad = await request(port, 'POST', '/api/notifications/push-sub', { cookie, body: { subscription: { endpoint: 'ftp://x' } } });
    assert.equal(bad.status, 400);
    const ok = await request(port, 'POST', '/api/notifications/push-sub', { cookie, body: { subscription: s.sub, label: 'Edge · Windows' } });
    assert.deepEqual(ok.json, { ok: true, devices: 1 });
    const cfg = await request(port, 'GET', '/api/notifications/config', { cookie });
    assert.equal(cfg.json.config.pushDevices, 1);

    const t = await request(port, 'POST', '/api/notifications/push-test', { cookie, body: { endpoint: s.sub.endpoint } });
    assert.equal(t.json.result.ok, true);
    assert.equal(got.length, 1);
    assert.equal(got[0].url, '/push/device-1');
    assert.equal(got[0].headers['content-encoding'], 'aes128gcm');
    assert.equal(got[0].headers.ttl, '43200');
    assert.equal(checkVapid(got[0].headers.authorization, publicKey).aud, pushOrigin);
    assert.equal(JSON.parse(decrypt(got[0].body, s.ecdh, s.auth)).title, '测试通知');

    // An approval while the page is closed: the hub's own dispatch reaches the device.
    await app.notifications.dispatch({ kind: 'approval_required', severity: 'urgent', title: '等待授权：发版', body: 'Bash · git push', convId: 'conv-9' });
    for (let i = 0; i < 50 && got.length < 2; i += 1) await new Promise((r) => setTimeout(r, 20));
    const msg = JSON.parse(decrypt(got[1].body, s.ecdh, s.auth));
    assert.deepEqual([msg.title, msg.convId], ['等待授权：发版', 'conv-9']);

    // The push service forgot the browser: dropped on the next send.
    reply = 410;
    await app.notifications.dispatch({ kind: 'human_help_required', severity: 'urgent', title: '需要你在浏览器中协助' });
    for (let i = 0; i < 50 && app.notifications.webPush.count(); i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(app.notifications.webPush.count(), 0);

    reply = 201;
    await request(port, 'POST', '/api/notifications/push-sub', { cookie, body: { subscription: s.sub } });
    // (node's client sends a DELETE body only with an explicit length; browsers always do)
    const delBody = { endpoint: s.sub.endpoint };
    const del = await request(port, 'DELETE', '/api/notifications/push-sub', {
      cookie, body: delBody, headers: { 'Content-Length': Buffer.byteLength(JSON.stringify(delBody)) },
    });
    assert.deepEqual(del.json, { ok: true, devices: 0 });
    const gone = await request(port, 'POST', '/api/notifications/push-test', { cookie, body: { endpoint: s.sub.endpoint } });
    assert.equal(gone.status, 404);
  } finally {
    await app.close();
    mock.close();
    await dirs.cleanup();
  }
});

test('offline cache: a kept conversation has no credentials or live run, and stays readable', () => {
  const conv = {
    id: 'c1', title: '部署脚本', updatedAt: '2026-12-12T08:00:00Z', leafId: 'm2',
    run: { id: 'r1', messageId: 'm2', seq: 7 },
    settings: { model: 'opus', apiKey: 'sk-live-123' },
    messages: [
      { id: 'm1', role: 'user', parts: [{ type: 'text', text: '用 `curl "https://x.dev/a?token=abc"` 部署' }] },
      { id: 'm2', role: 'assistant', usage: { inputTokens: 10 }, parts: [
        { type: 'text', text: '```sh' + NL + 'export TOKEN=abc' + NL + '```' },
        { type: 'image', url: '/api/uploads/u1?token=s3cr3t&w=200', token: 'zzz' },
        { type: 'tool', tool: 'Bash', detail: 'x'.repeat(10), deferredDetail: false },
      ] },
    ],
  };
  const s = snapshot(conv);
  assert.equal(s.run, undefined);
  assert.equal(s.settings.apiKey, undefined);
  assert.equal(s.settings.model, 'opus');
  assert.equal(s.messages[0].parts[0].text, conv.messages[0].parts[0].text, 'what was said is kept as said');
  assert.equal(s.messages[1].parts[0].text, '```sh' + NL + 'export TOKEN=abc' + NL + '```');
  assert.equal(s.messages[1].parts[1].url, '/api/uploads/u1?token=&w=200');
  assert.equal(s.messages[1].parts[1].token, undefined);
  assert.equal(s.messages[1].usage.inputTokens, 10);
  assert.equal(s.messages[1].parts[2].detail, 'xxxxxxxxxx', 'small tool output kept');
  assert.equal(conv.run.id, 'r1', 'the open conversation itself is untouched');
  const big = snapshot({ ...conv, messages: [{ id: 'm', parts: [{ type: 'tool', detail: 'y'.repeat(3 * 1024 * 1024) }] }] });
  assert.equal(big.messages[0].parts[0].detail, undefined);
  assert.equal(big.messages[0].parts[0].deferredDetail, true);
});
