#!/usr/bin/env node
// Which running replies a restart of MambaBot would end. One whose conversation file carries a
// checkpoint (src/run-recovery.js) goes on by itself and does not count.
//   node scripts/running.mjs <data dir>   prints how many; exits 1 when there are any

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const LIVE = new Set(['running', 'stopping']);

export function endedByRestart(dataDir) {
  const dir = join(dataDir, 'conversations');
  const out = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json'))) {
    let conv;
    try { conv = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { continue; }
    for (const m of conv.messages || []) {
      if (LIVE.has(m.status) && conv.live?.messageId !== m.id) out.push(conv.id);
    }
  }
  return out;
}

if (process.argv[1]?.endsWith('running.mjs')) {
  const n = endedByRestart(process.argv[2]).length;
  console.log(n);
  process.exit(n ? 1 : 0);
}
