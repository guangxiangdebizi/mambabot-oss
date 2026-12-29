import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { eachLine } from '../src/proc.js';
import runHost from '../src/run-host.cjs';
import { HOST_CODE, HOST_VERSION } from '../src/run-link.js';
import { makeDirs } from './helpers.js';

const { FrameReader, frame, connectHost } = runHost;

test('CLI line boundaries and recovery offsets are independent of transport fragmentation', () => {
  const input = Buffer.concat([Buffer.from('半🧩行\r\n\n尾\n'), Buffer.from([0xe2, 0x82, 10]), Buffer.from('no newline')]);
  const expected = [['半🧩行\r', 12], ['', 1], ['尾', 4], ['�', 3]];
  for (let size = 1; size <= input.length; size++) {
    const stream = new EventEmitter();
    const lines = [];
    eachLine(stream, (...args) => lines.push(args));
    for (let i = 0; i < input.length; i += size) stream.emit('data', input.subarray(i, i + size));
    assert.deepEqual(lines, expected);
  }
});

test('a rejected partial line leaves no partial code point for the next read', () => {
  const stream = new EventEmitter();
  const events = [];
  eachLine(stream, (...args) => events.push(args), { max: 3, onTooLong: () => events.push('limit') });
  stream.emit('data', Buffer.from('abc'));
  stream.emit('data', Buffer.from([0xe2]));
  stream.emit('data', Buffer.from('x\n'));
  assert.deepEqual(events, ['limit', ['x', 2]]);
});

test('host decodes split headers, binary payloads and adjacent frames at every byte boundary', () => {
  const block = Buffer.from([0, 10, 255, 1, 10]);
  const bytes = Buffer.concat([frame({ op: 'open', id: '对话🧩' }), frame({ op: 'out', at: 0 }, block), frame({ op: 'exit' })]);
  for (let size = 1; size <= bytes.length; size++) {
    const got = [];
    const reader = new FrameReader((...pair) => got.push(pair));
    for (let i = 0; i < bytes.length; i += size) reader.push(bytes.subarray(i, i + size));
    assert.deepEqual(got, [[{ op: 'open', id: '对话🧩' }, null], [{ op: 'out', at: 0, n: block.length }, block], [{ op: 'exit' }, null]]);
  }
  assert.throws(() => new FrameReader(() => {}).push(frame({ op: 'out', n: -1 })), /frame size/);
});

test('replaying a run from inside an unacknowledged chunk, then from its end', { timeout: 20000 }, async (t) => {
  const dirs = await makeDirs();
  t.after(() => dirs.cleanup());
  const opts = { dir: dirs.dataDir, version: HOST_VERSION, code: HOST_CODE };
  const expected = Buffer.from('abc中文🧩'.repeat(25000));
  const read = async (from, spec) => {
    const sock = await connectHost({ ...opts, start: Boolean(spec) });
    const chunks = [];
    let offset = from;
    try {
      const done = new Promise((resolve, reject) => {
        const reader = new FrameReader((header, payload) => {
          if (header.op === 'out') {
            assert.equal(header.at, offset);
            chunks.push(payload);
            offset += payload.length;
          } else if (header.op === 'exit') resolve();
          else if (header.op === 'fail') reject(new Error(header.text));
        });
        sock.on('error', reject);
        sock.on('close', () => reject(new Error('host closed before exit')));
        sock.on('data', (chunk) => { try { reader.push(chunk); } catch (err) { reject(err); } });
      });
      sock.write(frame({ op: 'open', id: 'replay', from, spec }));
      await done;
      assert.deepEqual(Buffer.concat(chunks), expected.subarray(from));
      sock.end(frame(from === expected.length ? { op: 'close' } : { op: 'ack', at: from ? expected.length : 1 }));
      await new Promise((resolve) => sock.once('close', resolve));
    } finally { sock.destroy(); }
  };
  await read(0, { direct: true, bin: process.execPath, cwd: dirs.root, args: ['-e', "process.stdout.write('abc中文🧩'.repeat(25000))"] });
  await read(4);
  await read(expected.length);
});
