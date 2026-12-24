#!/usr/bin/env node
// Moves files between this computer and a shared MambaBot project.
//   MAMBABOT_TEAM_KEY=… node mambabot-team.mjs get <project path> [local path]
//   MAMBABOT_TEAM_KEY=… node mambabot-team.mjs put <local file> <project path> [--replace]
import { createWriteStream } from 'node:fs';
import { open, rename, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const BASE = '__ORIGIN__/api/team/projects/current';
const key = process.env.MAMBABOT_TEAM_KEY;
const args = process.argv.slice(2).filter((a) => a !== '--replace');
const [cmd, from, to] = args;

async function call(path, init = {}) {
  for (let tries = 1; ; tries += 1) {
    let res;
    try {
      res = await fetch(BASE + path, { ...init, headers: { Authorization: `Bearer ${key}`, ...init.headers } });
    } catch (err) {
      if (tries >= 4) throw err;
    }
    if (res?.ok) return res;
    if (res && res.status < 500 && res.status !== 429) throw new Error((await res.json().catch(() => ({}))).error || `HTTP ${res.status}`);
    if (tries >= 4) throw new Error(`HTTP ${res?.status}`);
    await new Promise((r) => { setTimeout(r, 700 * tries); });
  }
}
const post = (path, body) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());

async function get() {
  const out = to || basename(from);
  const res = await call(`/raw?download=1&path=${encodeURIComponent(from)}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(`${out}.part`));
  await rename(`${out}.part`, out);
  console.log(`已下载 ${out}`);
}

async function put() {
  const { size } = await stat(from);
  const up = await post('/uploads', { path: to, size, replace: process.argv.includes('--replace') });
  const file = await open(from, 'r');
  let next = 0;
  const lane = async () => {
    while (next < up.chunks) {
      const i = next;
      next += 1;
      const len = Math.min(up.chunk, size - i * up.chunk);
      const { buffer } = await file.read(Buffer.alloc(len), 0, len, i * up.chunk);
      await call(`/uploads/${up.id}?i=${i}`, { method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: buffer });
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
  await file.close();
  await post(`/uploads/${up.id}/finish`, {});
  console.log(`已上传 ${to}`);
}

if (!key || !from || !['get', 'put'].includes(cmd) || (cmd === 'put' && !to)) {
  console.error('用法：先设置环境变量 MAMBABOT_TEAM_KEY，再运行\n  get <项目里的路径> [本地路径]\n  put <本地文件> <项目里的路径> [--replace]');
  process.exit(2);
}
await (cmd === 'get' ? get() : put()).catch((err) => { console.error(`没有完成：${err.message}`); process.exitCode = 1; });
