#!/usr/bin/env node
// ProxyCommand for ssh: the way to MambaBot's SSH server through a WebSocket over HTTPS, for
// networks that cut port 22 (docs/links.md). One file without dependencies, Node 18 or later, to be
// copied to the computer:
//   ssh -o ProxyCommand="node ssh-over-https.mjs https://example.com /path/to/link.key" ...
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const ANSWER_MS = 20 * 1000;
const [site, keyFile] = process.argv.slice(2);
// In the words ssh uses itself, so that whoever reads the log finds the same reasons.
const fail = (why) => { process.stderr.write(`ssh-over-https: ${why}\n`); process.exit(1); };

/** One frame from this side: masked, as the protocol asks of a client. */
function frame(data, opcode = 2) {
  const n = data.length;
  const head = Buffer.alloc(n < 126 ? 6 : n < 65536 ? 8 : 14);
  head[0] = 0x80 | opcode;
  if (n < 126) head[1] = 0x80 | n;
  else if (n < 65536) { head[1] = 0x80 | 126; head.writeUInt16BE(n, 2); } else { head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
  const mask = randomBytes(4);
  mask.copy(head, head.length - 4);
  const body = Buffer.from(data);
  for (let i = 0; i < n; i += 1) body[i] ^= mask[i & 3];
  return Buffer.concat([head, body]);
}

/** Calls `on(opcode, bytes)` with the content of frames as it arrives, whole frames or not. */
function reader(on) {
  let buf = Buffer.alloc(0);
  let opcode = 0;
  let left = 0;
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (left) {
        if (!buf.length) return;
        const part = buf.subarray(0, left);
        buf = buf.subarray(part.length);
        left -= part.length;
        on(opcode, part);
        continue;
      }
      if (buf.length < 2) return;
      const short = buf[1] & 0x7f;
      const size = short === 126 ? 4 : short === 127 ? 10 : 2;
      if (buf.length < size) return;
      opcode = buf[0] & 0x0f;
      left = short === 126 ? buf.readUInt16BE(2) : short === 127 ? Number(buf.readBigUInt64BE(2)) : short;
      buf = buf.subarray(size);
      if (!left) on(opcode, Buffer.alloc(0));
    }
  };
}

const url = new URL('/link', site);
const nonce = randomBytes(16).toString('base64');
const req = (url.protocol === 'http:' ? http : https).request(url, {
  headers: {
    Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': nonce,
    Authorization: `Bearer ${readFileSync(keyFile, 'utf8').trim()}`,
  },
});
const waiting = setTimeout(() => fail('Connection timed out'), ANSWER_MS);
req.on('response', (res) => fail(res.statusCode === 401 ? 'the key is not accepted (HTTP 401)' : `HTTP ${res.statusCode}`));
req.on('error', (err) => fail(err.code === 'ECONNREFUSED' ? 'Connection refused' : err.message));
req.on('upgrade', (res, sock, head) => {
  clearTimeout(waiting);
  const proof = createHash('sha1').update(`${nonce}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  if (res.headers['sec-websocket-accept'] !== proof) fail('not the answer of a WebSocket server');
  sock.setNoDelay(true);
  sock.setTimeout(0);
  // Neither side is read faster than the other takes it.
  const pass = (from, to, data) => { if (!to.write(data)) { from.pause(); to.once('drain', () => from.resume()); } };
  const read = reader((opcode, data) => {
    if (opcode === 8) sock.end();
    else if (opcode === 9) sock.write(frame(data, 10));
    else if (opcode < 3 && data.length) pass(sock, process.stdout, data);
  });
  sock.on('data', read);
  if (head.length) read(head);
  process.stdin.on('data', (data) => pass(process.stdin, sock, frame(data)));
  process.stdin.on('end', () => sock.end(frame(Buffer.alloc(0), 8)));
  process.stdout.on('error', () => process.exit(0)); // ssh has ended
  sock.on('error', () => process.exit(1));
  sock.on('close', () => process.exit(0));
});
req.end();
