#!/usr/bin/env node
// Prepare an independent native tree. Never edit sources, activate a service, or publish a profile.
import { cp, lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NativeMemoryStore } from '../src/memory-store.js';
import { cardHash, MemoryHub } from '../src/memory-hub.js';
import { SystemKernelStore } from '../src/system-kernel.js';

async function copyFiles(from, to, excludeIndex = false) {
  if (!(await lstat(from)).isDirectory()) throw Error('Expected a directory, not a symbolic link');
  await mkdir(to, { mode: 0o700 });
  for (const file of await readdir(from, { withFileTypes: true })) {
    if (file.isSymbolicLink()) throw Error('Refusing symlink: ' + file.name);
    if (excludeIndex && file.name.toLowerCase() === 'memory.md') continue;
    if (file.isDirectory()) await copyFiles(join(from, file.name), join(to, file.name));
    else if (file.isFile()) await cp(join(from, file.name), join(to, file.name), { force: false, errorOnExist: true, preserveTimestamps: true });
    else throw Error('Unexpected entry: ' + file.name);
  }
}

export async function stage(dataDir, nativeDir, out, profile = null) {
  const destination = await realpath(dirname(resolve(out)));
  for (const path of [dataDir, nativeDir]) {
    const source = await realpath(path);
    if (!(await lstat(path)).isDirectory() || destination === source || destination.startsWith(source + sep)) throw Error('Use an independent output directory');
  }
  await mkdir(out, { mode: 0o700 });
  const backup = join(out, 'backup');
  const next = join(out, 'native');
  await mkdir(backup, { mode: 0o700 });
  await copyFiles(nativeDir, join(backup, 'native'));
  await copyFiles(join(dataDir, 'memory'), join(backup, 'memory'));
  await copyFiles(join(backup, 'native'), next, true);
  const store = new NativeMemoryStore(next, cardHash);
  const cards = store.scan(new Map());
  const staging = join(out, 'staging');
  await mkdir(staging, { mode: 0o700 });
  await copyFiles(join(backup, 'memory'), join(staging, 'memory'));
  const source = new MemoryHub(staging);
  await source.load();
  const report = { native: cards.size, existing: source.cards.size, imported: 0, duplicate: [], conflicts: [] };
  for (const card of source.cards.values()) {
    const copy = structuredClone(card);
    if (cards.has(card.id) || card.id === 'memory') {
      const old = cards.get(card.id);
      if (old?.rev === card.rev && old.status === card.status) {
        report.duplicate.push(card.id);
        continue;
      }
      copy.id = 'candidate-' + card.id.slice(0, 39) + '-' + card.rev.slice(0, 10);
      if (cards.has(copy.id)) throw Error('Duplicate candidate: ' + copy.id);
      copy.status = 'candidate';
      copy.links = [card.id];
      copy.tags = [...new Set([...(card.tags || []), 'conflict'])];
      copy.pinned = false;
      report.conflicts.push([card.id, copy.id]);
    }
    cards.set(copy.id, copy);
    store.write(copy, cards);
    report.imported++;
  }
  store.updateIndex(cards);
  const verified = new NativeMemoryStore(next, cardHash).scan(new Map());
  for (const [id, c] of cards) {
    if (verified.get(id)?.rev !== c.rev || verified.get(id).status !== c.status) throw Error('Verification failed: ' + id);
  }
  const index = await readFile(join(next, 'MEMORY.md'), 'utf8');
  report.indexBytes = Buffer.byteLength(index);
  report.lines = index.trim().split('\n').length;
  if (report.indexBytes > 12288 || report.lines > 100) throw Error('Index exceeds budget');
  if (profile) {
    const kernel = new SystemKernelStore(dataDir);
    await kernel.load();
    const preview = kernel.buildPromptMeta();
    if (preview.omittedBlocks.length || preview.truncatedBlocks.length) throw Error('Kernel projection would be incomplete');
    const previous = await readFile(profile, 'utf8');
    const section = /<!-- kernel:start -->[\s\S]*?<!-- kernel:end -->/;
    const block = '<!-- kernel:start -->\n' + preview.text + '\n<!-- kernel:end -->';
    const draft = section.test(previous) ? previous.replace(section, () => block) : previous.trimEnd() + '\n\n' + block + '\n';
    if (Buffer.byteLength(draft) > 8192) throw Error('Profile exceeds 8 KiB; shorten the source draft first');
    await writeFile(join(out, 'profile-draft.md'), draft, { flag: 'wx', mode: 0o600 });
  }
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length < 5) throw Error('Usage: node scripts/memory-stage.mjs DATA_DIR NATIVE_DIR NEW_OUTPUT [PROFILE_DRAFT]');
  console.log(JSON.stringify(await stage(...process.argv.slice(2))));
}
