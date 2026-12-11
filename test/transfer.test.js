import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { login, makeDirs, rawPost, request, startApp } from './helpers.js';
import { Lanes, copyTimeout } from '../src/lanes.js';
import { isAnimated, planImage, renamed, wantsPrep, worthIt } from '../public/image-prep.js';
import { newUploadId, uploadFile } from '../public/upload.js';
import { Speed, etaText, fetchFile } from '../public/download.js';

// Files on their way over a poor connection: attachments, downloads, copies to other computers.

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Sends the first `cut` bytes of a piece, then breaks the connection. */
function brokenPost(port, path, buf, cut, headers) {
  return new Promise((resolve) => {
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, 'Content-Length': buf.length, ...headers },
    });
    req.on('error', () => {});
    req.on('close', resolve);
    req.write(buf.subarray(0, cut), () => setTimeout(() => req.destroy(), 80));
  });
}

async function get(port, path, headers) {
  const chunks = [];
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    }).on('error', reject);
  });
}

test('an upload in pieces goes on after broken connections and a restart, byte for byte', async () => {
  const dirs = await makeDirs();
  let ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const data = randomBytes(700 * 1024);
    const id = randomUUID();
    const headers = { Cookie: cookie, 'Content-Type': 'application/zip', 'X-File-Name': encodeURIComponent('资料.zip') };
    const url = (at, size = data.length) => `/api/uploads?id=${id}&at=${at}&size=${size}`;
    const at = async () => (await request(ctx.port, 'GET', `/api/uploads?id=${id}`, { cookie })).json.at;

    assert.equal(await at(), 0);
    const first = await rawPost(ctx.port, url(0), data.subarray(0, 100 * 1024), headers);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.at, 100 * 1024);

    // A piece that broke off half way: what arrived counts.
    await brokenPost(ctx.port, url(100 * 1024), data.subarray(100 * 1024, 400 * 1024), 150 * 1024, headers);
    const kept = await at();
    assert.ok(kept > 100 * 1024 && kept <= 250 * 1024, `${kept}`);

    // A piece that does not join on is refused, and says where to go on.
    const gap = await rawPost(ctx.port, url(kept + 5), data.subarray(kept + 5, kept + 50), headers);
    assert.equal(gap.status, 409);
    assert.equal(gap.json.at, kept);

    // The page comes back while this end still waits for the rest of a dead connection.
    const stuck = http.request({ host: '127.0.0.1', port: ctx.port, method: 'POST', path: url(kept), headers: { Host: `127.0.0.1:${ctx.port}`, Origin: `http://127.0.0.1:${ctx.port}`, 'Content-Length': 5000, ...headers } });
    stuck.on('error', () => {});
    stuck.write(data.subarray(kept, kept + 1000));
    await sleep(150);
    const held = await at();
    assert.equal(held, kept + 1000);
    const back = await rawPost(ctx.port, url(held), data.subarray(held, held + 2000), headers);
    assert.equal(back.json.at, held + 2000, back.text);

    await ctx.app.close();
    ctx = await startApp(dirs);
    const from = await at();
    assert.equal(from, held + 2000);
    const last = await rawPost(ctx.port, url(from), data.subarray(from), headers);
    assert.equal(last.status, 201, last.text);
    const { attachment } = last.json;
    assert.deepEqual([attachment.id, attachment.name, attachment.type, attachment.size], [id, '资料.zip', 'application/zip', data.length]);
    // The last answer was lost: asking again, either way, gives the same attachment.
    assert.equal((await request(ctx.port, 'GET', `/api/uploads?id=${id}`, { cookie })).json.attachment.id, id);
    assert.equal((await rawPost(ctx.port, url(from), data.subarray(from), headers)).json.attachment.id, id);
    assert.equal(sha((await get(ctx.port, `/api/uploads/${id}?download=1`, { Cookie: cookie })).body), sha(data));
    assert.deepEqual(await readdir(join(dirs.root, 'uploads', '.partial')), []);

    // Not these.
    assert.equal((await rawPost(ctx.port, `/api/uploads?id=../../x&at=0&size=3`, Buffer.from('abc'), headers)).status, 400);
    assert.equal((await rawPost(ctx.port, `/api/uploads?id=${randomUUID()}&at=0&size=3`, Buffer.from('abcd'), headers)).status, 400);
    assert.equal((await rawPost(ctx.port, `/api/uploads?id=${randomUUID()}&at=0&size=${60 * 1024 * 1024}`, Buffer.from('abc'), headers)).status, 400);
    assert.equal((await rawPost(ctx.port, `/api/uploads?id=${randomUUID()}&at=0&size=3`, Buffer.from('abc'), { ...headers, Cookie: '' })).status, 401);
    assert.equal((await rawPost(ctx.port, `/api/uploads?id=${randomUUID()}&at=0&size=3`, Buffer.from('abc'), { ...headers, Origin: 'https://evil.test' })).status, 403);
    // A whole file at once, as pages opened before this version send it.
    assert.equal((await rawPost(ctx.port, '/api/uploads', data, headers)).status, 201);
    // Dropped before it was complete.
    const gone = randomUUID();
    await rawPost(ctx.port, `/api/uploads?id=${gone}&at=0&size=9`, Buffer.from('abc'), headers);
    assert.equal((await request(ctx.port, 'DELETE', `/api/uploads?id=${gone}`, { cookie })).status, 200);
    assert.equal((await request(ctx.port, 'GET', `/api/uploads?id=${gone}`, { cookie })).json.at, 0);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('the page uploads through lost requests, lost answers and a server that is away', async () => {
  const data = randomBytes(3 * 1024 * 1024);
  const file = new Blob([data]);
  let stored = Buffer.alloc(0);
  let n = 0;
  let asked = 0;
  const seen = [];
  const broke = (status = 0) => Object.assign(new Error('x'), { status });
  const attachment = await uploadFile(file, {
    name: '图.webp', type: 'image/webp', piece: 512 * 1024, giveUpMs: 20000,
    onProgress: (p) => seen.push(p),
    ask: async () => { asked += 1; if (asked === 1) throw broke(502); return stored.length === data.length ? { attachment: { id: 'whole' } } : { at: stored.length }; },
    send: async (url, blob) => {
      n += 1;
      const at = Number(new URL(url, 'http://x').searchParams.get('at'));
      assert.equal(Number(new URL(url, 'http://x').searchParams.get('size')), data.length);
      const buf = Buffer.from(await blob.arrayBuffer());
      if (n === 2) { stored = Buffer.concat([stored, buf.subarray(0, 1000)]); throw broke(); }
      if (at !== stored.length) throw Object.assign(broke(409), { data: { at: stored.length } });
      stored = Buffer.concat([stored, buf]);
      if (stored.length === data.length) throw broke(504); // complete, but nobody heard
      return { at: stored.length };
    },
  });
  assert.equal(attachment.id, 'whole');
  assert.equal(sha(stored), sha(data));
  assert.ok(seen.every((p) => p >= 0 && p <= 1));
  // A refusal is final.
  await assert.rejects(uploadFile(file, { name: 'a', type: 'b', send: async () => { throw broke(400); }, ask: async () => ({ at: 0 }) }), { status: 400 });
  // Answers that get nowhere are not asked for over and over.
  let asks = 0;
  await assert.rejects(uploadFile(file, { name: 'a', type: 'b', giveUpMs: 400, send: async () => { asks += 1; return { at: 0 }; }, ask: async () => ({ at: 0 }) }), /没有进展/);
  assert.ok(asks < 5, `${asks}`);
  // Nothing arriving for long enough is given up.
  await assert.rejects(uploadFile(file, { name: 'a', type: 'b', giveUpMs: 50, send: async () => { throw broke(); }, ask: async () => ({ at: 0 }) }), { status: 0 });
  assert.match(newUploadId(), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('pictures are made smaller within reason', () => {
  assert.deepEqual(planImage({ width: 4000, height: 3000 }), { width: 2048, height: 1536 });
  assert.deepEqual(planImage({ width: 800, height: 600 }), { width: 800, height: 600 });
  // A long phone screenshot keeps its width, so the text in it can be read...
  assert.deepEqual(planImage({ width: 1080, height: 6000 }), { width: 1080, height: 6000 });
  assert.deepEqual(planImage({ width: 2160, height: 9000 }), { width: 1080, height: 4500 });
  // ... unless no phone could draw it.
  const huge = planImage({ width: 1080, height: 60000 });
  assert.ok(huge.width * huge.height <= 16e6 + huge.height);

  const kb = 1024;
  assert.equal(wantsPrep({ type: 'image/png', size: 4000 * kb }), true);
  assert.equal(wantsPrep({ type: 'image/png', size: 50 * kb }), false);
  assert.equal(wantsPrep({ type: 'image/heic', size: 50 * kb }), true);
  for (const type of ['image/gif', 'image/svg+xml', 'application/pdf', '']) assert.equal(wantsPrep({ type, size: 9000 * kb }), false, type);
  assert.equal(worthIt({ type: 'image/png', size: 1000 }, { size: 950 }), false);
  assert.equal(worthIt({ type: 'image/png', size: 1000 }, { size: 400 }), true);
  assert.equal(worthIt({ type: 'image/heic', size: 1000 }, { size: 1500 }), true);
  assert.equal(renamed('截图.png', 'image/webp'), '截图.webp');
  assert.equal(renamed('照片', 'image/jpeg'), '照片.jpg');

  const png = (chunks) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.from(chunks)]);
  assert.equal(isAnimated(png('....IHDR....acTL....IDAT')), true);
  assert.equal(isAnimated(png('....IHDR....IDAT...acTL')), false);
  const webp = (flags) => Buffer.concat([Buffer.from('RIFF....WEBPVP8X....'), Buffer.from([flags, 0, 0, 0])]);
  assert.equal(isAnimated(webp(2)), true);
  assert.equal(isAnimated(webp(16)), false);
});

test('a download goes on from the last byte, and starts over when the file has changed', async () => {
  const dirs = await makeDirs();
  const ctx = await startApp(dirs);
  try {
    const cookie = await login(ctx.port, ctx.password);
    const data = randomBytes(300 * 1024);
    const up = await rawPost(ctx.port, '/api/uploads', data, { Cookie: cookie, 'Content-Type': 'application/octet-stream', 'X-File-Name': 'a.bin' });
    const path = `/api/uploads/${up.json.attachment.id}?download=1`;
    const whole = await get(ctx.port, path, { Cookie: cookie });
    assert.equal(whole.status, 200);
    const tag = whole.headers.etag;
    assert.match(tag, /^"[\w-]+"$/);
    const rest = await get(ctx.port, path, { Cookie: cookie, Range: 'bytes=1000-', 'If-Range': tag });
    assert.equal(rest.status, 206);
    assert.deepEqual(rest.body, data.subarray(1000));
    const other = await get(ctx.port, path, { Cookie: cookie, Range: 'bytes=1000-', 'If-Range': '"old"' });
    assert.equal(other.status, 200);
    assert.equal(other.body.length, data.length);
    assert.equal((await get(ctx.port, path, { Cookie: cookie, 'If-None-Match': tag })).status, 304);

    // The page's side, against the real server, through a connection that keeps breaking.
    const breakAfter = [70 * 1024, 120 * 1024, 0];
    let calls = 0;
    const steps = [];
    const flaky = async (url, { headers = {} }) => {
      const cut = breakAfter[calls];
      calls += 1;
      if (calls === 2) return new Response('bad gateway', { status: 502 });
      const res = await fetch(`http://127.0.0.1:${ctx.port}${url}`, { headers: { ...headers, Cookie: cookie } });
      if (!cut) return res;
      const body = Buffer.from(await res.arrayBuffer()).subarray(0, cut);
      return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(body)); setTimeout(() => c.error(new Error('reset')), 20); } }), { status: res.status, headers: res.headers });
    };
    const blob = await fetchFile(path, { get: flaky, onProgress: (p) => steps.push(p) });
    assert.equal(sha(Buffer.from(await blob.arrayBuffer())), sha(data));
    assert.equal(calls, 3);
    assert.ok(steps.every((s) => s.total === data.length && s.got <= s.total), JSON.stringify(steps.slice(0, 3)));

    // The file changed between two attempts: none of the old one is in the result.
    const [a, b] = [Buffer.alloc(5000, 1), Buffer.alloc(6000, 2)];
    let turn = 0;
    const changing = async (_url, { headers }) => {
      turn += 1;
      if (turn > 1) {
        assert.equal(headers['If-Range'], '"a"');
        return new Response(b, { status: 200, headers: { ETag: '"b"', 'Content-Length': b.length } });
      }
      return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(a.subarray(0, 100))); setTimeout(() => c.error(new Error('reset')), 10); } }), { headers: { ETag: '"a"', 'Content-Length': a.length } });
    };
    assert.deepEqual(Buffer.from(await (await fetchFile('/x', { get: changing })).arrayBuffer()), b);

    // Silence is a broken connection too.
    let quiet = 0;
    const silent = async () => {
      quiet += 1;
      if (quiet > 1) return new Response('hello', { headers: { 'Content-Length': 5 } });
      return new Response(new ReadableStream({ start() {} }), { headers: { 'Content-Length': 5 } });
    };
    assert.equal(await (await fetchFile('/x', { get: silent, stallMs: 60 })).text(), 'hello');
    await assert.rejects(fetchFile('/x', { get: async () => new Response('{"error":"附件不存在"}', { status: 404 }) }), /附件不存在/);
    const stop = new AbortController();
    setTimeout(() => stop.abort(), 30);
    await assert.rejects(fetchFile('/x', { signal: stop.signal, get: async () => new Response(new ReadableStream({ start() {} })) }));

    assert.equal(etaText(12.3), '还要 12 秒');
    assert.equal(etaText(600), '还要 10 分钟');
    const speed = new Speed();
    for (const [bytes, now] of [[0, 0], [1000, 1000], [2000, 2000]]) speed.note(bytes, now);
    assert.equal(speed.get(), 1000);
  } finally {
    await ctx.app.close();
    await dirs.cleanup();
  }
});

test('file copies to a computer give way to its chats', () => {
  const child = () => Object.assign(new EventEmitter(), { signals: [], kill(s) { this.signals.push(s); } });
  const lanes = new Lanes();
  assert.deepEqual(lanes.options('pc'), ['-R', '4', '-B', '16384']);
  const copy = child();
  lanes.copy('pc', copy, 5e6);
  const elsewhere = child();
  lanes.copy('laptop', elsewhere, 5e6);

  const [one, two] = [lanes.chat('pc'), lanes.chat('pc')];
  assert.equal(copy.signals.at(-1), 'SIGSTOP');
  assert.deepEqual(elsewhere.signals, []);
  one();
  one();
  assert.equal(copy.signals.at(-1), 'SIGSTOP', 'another chat is still connecting');
  const late = child();
  lanes.copy('pc', late, 5e6);
  assert.deepEqual(late.signals, ['SIGSTOP']);
  two();
  assert.equal(copy.signals.at(-1), 'SIGCONT');
  assert.equal(late.signals.at(-1), 'SIGCONT');

  // A copy that ran without a pause tells how fast the line is, and so how much may be under way.
  const lane = lanes.of('laptop');
  lane.speed = 12 * 1024;
  assert.deepEqual(lanes.options('laptop').slice(0, 2), ['-R', '1']);
  lane.speed = 50e6;
  assert.deepEqual(lanes.options('laptop').slice(0, 2), ['-R', '64']);
  lane.speed = 0;
  elsewhere.emit('close', 1);
  assert.equal(lane.speed, 0, 'a failed copy tells nothing');
  assert.equal(lane.copies.size, 0);
  assert.ok(copyTimeout(5e6) > 5e6 / (12 * 1024) * 1000, 'a slow line gets the time it needs');
});

test('a file wanted twice from another computer is copied once', async () => {
  const dirs = await makeDirs();
  const root = join(dirs.root, 'remote');
  await mkdir(join(root, 'C:', 'docs'), { recursive: true });
  await writeFile(join(root, 'C:', 'docs', 'a.txt'), 'hello');
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n');
  const { MachineStore } = await import('../src/machines.js');
  const { fileURLToPath } = await import('node:url');
  process.env.FAKE_SFTP_ROOT = root;
  const store = new MachineStore({
    dataDir: dirs.dataDir, sshConfigPath: sshConfig, sftpBin: process.execPath, sshBin: null,
    sftpPrefixArgs: [fileURLToPath(new URL('./fixtures/fake-sftp.mjs', import.meta.url))],
  }, { warn() {} });
  try {
    await mkdir(dirs.dataDir, { recursive: true });
    await store.load();
    const m = await store.create({ name: 'PC', host: 'pc1', roots: ['C:\\docs'] });
    let copies = 0;
    const copyIn = store.copyIn.bind(store);
    store.copyIn = (...args) => { copies += 1; return copyIn(...args); };
    const [a, b] = await Promise.all([store.raw(m.id, 'C:\\docs', 'a.txt'), store.raw(m.id, 'C:\\docs', 'a.txt')]);
    assert.equal(await readFile(a.path, 'utf8'), 'hello');
    assert.equal(a.path, b.path);
    assert.equal(copies, 1);
    assert.match(a.etag, /^"[0-9a-f]{40}\.txt"$/);
  } finally {
    delete process.env.FAKE_SFTP_ROOT;
    await dirs.cleanup();
  }
});
