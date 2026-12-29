// Linux, from the repository root after building native/upload-refs in release mode.
// Each sample has a fresh Node process. The parent samples its RSS plus any child RSS.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { findMentions } from '../src/upload-refs.js';
import { nativeMentions } from '../src/upload-refs-native.js';

const count = 96;
const ids = Array.from({ length: 2000 }, (_, i) => `c0000000-e750-411e-a105-${String(i).padStart(12, '0')}`);
const file = (i) => `${String(i).padStart(3, '0')}.json`;

async function scan(mode, root) {
  const what = { places: [{ path: root }], ids };
  const start = performance.now();
  const result = await (mode === 'rust' ? nativeMentions(what) : findMentions(what));
  const ms = performance.now() - start;
  assert.ok(result, 'Missing or incompatible scanner');
  assert.deepEqual(result.unread, []);
  assert.deepEqual(result.files, Array.from({ length: count }, (_, i) => [join(root, file(i)), [ids[i], ids[i + 1]]]));
  console.log(ms);
}

function rss(pid) {
  try { return Number(/^VmRSS:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1] || 0); }
  catch { return 0; } // exited between samples
}

async function measure(mode, root) {
  const bin = process.env.AW_UPLOAD_REFS || resolve('native/upload-refs/target/release/mamba-upload-refs');
  const child = spawn(process.execPath, [process.argv[1], mode, root], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, AW_UPLOAD_REFS: mode === 'rust' ? bin : '' },
  });
  let output = '';
  let peak = 0;
  let observed = false;
  child.stdout.on('data', (chunk) => { output += chunk; });
  const timer = setInterval(() => {
    const { pid } = child;
    let children;
    try { children = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').match(/\d+/g) || []; }
    catch { return; }
    const extra = children.reduce((sum, p) => sum + rss(p), 0);
    if (extra) observed = true;
    peak = Math.max(peak, rss(pid) + extra);
  }, 2);
  try {
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.ok(peak > 0 && (mode !== 'rust' || observed), 'missed process in RSS samples');
    console.log(JSON.stringify({ mode, inputMiB: count, ms: Number(output), peakRssKiB: peak }));
  } finally { clearInterval(timer); }
}

if (process.argv[2]) await scan(process.argv[2], process.argv[3]);
else {
  assert.equal(process.platform, 'linux');
  const root = await mkdtemp(join(tmpdir(), 'aw-refs-bench-'));
  try {
    const data = Buffer.alloc(1024 * 1024, '{"output":"Synthetic tool result for test run number 0123456789abcdef."}\n');
    for (let i = 0; i < count; i++) {
      data.write(ids[i], 256 * 1024 - 10);
      data.write(ids[i + 1], data.length - 36);
      await writeFile(join(root, file(i)), data);
    }
    for (const mode of ['worker', 'rust', 'rust', 'worker', 'worker', 'rust']) await measure(mode, root);
  } finally { await rm(root, { recursive: true, force: true }); }
}
