// Daily snapshots of the data directory, next to it (`<dataDir>-snapshots/<YYYY-MM-DD>`), so that a
// damaged file or a conversation deleted by mistake can be taken back. Until now data was copied
// only when a new version was deployed.
//
// Conversations are always replaced by a new file, never written into (writeJsonAtomic), so a
// snapshot links to the present file instead of copying it: a day costs what changed that day.
// Everything else is small and may be appended to, so it is copied. This guards against mistakes
// and bugs, not against losing the disk.
import { constants } from 'node:fs';
import { copyFile, cp, link, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';

const LINKED = 'conversations';
// Rebuilt by themselves, or belonging to a process that runs right now.
const LEFT_OUT = new Set(['checkpoints', 'logs', 'browser', 'browser-profile', 'run-host', 'run-mcp', 'ssh-ctl', 'machine-cache', 'remote-files', 'remote-images']);
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const CHECK_MS = 60 * 60 * 1000;
const FIRST_CHECK_MS = 5 * 60 * 1000;

const dayOf = (at) => `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;

async function linkOrCopy(from, to) {
  try { await link(from, to); } catch (err) {
    if (err.code === 'ENOENT') return; // deleted since the directory was read
    if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOTSUP'].includes(err.code)) throw err;
    await copyFile(from, to, constants.COPYFILE_FICLONE);
  }
}

async function linkTree(from, to) {
  const entries = await readdir(from, { withFileTypes: true }).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
  if (entries.length) await mkdir(to, { recursive: true, mode: 0o700 });
  for (const e of entries) {
    if (e.isDirectory()) await linkTree(join(from, e.name), join(to, e.name));
    else if (e.isFile()) await linkOrCopy(join(from, e.name), join(to, e.name));
  }
}

export class Snapshots {
  /**
   * @param keepDays  how many daily snapshots stay; 0 turns them off
   * @param linked  { name: directory } kept elsewhere whose files never change once written
   */
  constructor({ dataDir, keepDays = 7, linked = {}, notifications = null, log = console, now = () => new Date() }) {
    Object.assign(this, { dataDir, keepDays, linked, notifications, log, now });
    this.root = `${dataDir}-snapshots`;
    this.timers = [];
    this.running = null;
    this.failed = '';
  }

  start() {
    if (!this.keepDays) return this;
    const run = () => { this.tick().catch(() => {}); };
    this.timers = [setTimeout(run, FIRST_CHECK_MS), setInterval(run, CHECK_MS)];
    for (const t of this.timers) t.unref();
    return this;
  }

  stop() { for (const t of this.timers) clearTimeout(t); }

  async days() {
    const names = await readdir(this.root).catch((err) => { if (err.code === 'ENOENT') return []; throw err; });
    return names.filter((n) => DAY_RE.test(n)).sort();
  }

  /** Takes today's snapshot if there is none yet. */
  tick() {
    this.running ||= this.#tick().finally(() => { this.running = null; });
    return this.running;
  }

  async #tick() {
    const day = dayOf(this.now());
    try {
      if ((await this.days()).includes(day)) return null;
      const files = await this.#take(day);
      await this.#prune();
      this.failed = '';
      this.log.info(`每日快照完成 ${day}，${files} 个对话`);
      return day;
    } catch (err) {
      this.log.error('每日快照失败', err.message);
      if (this.failed !== day) {
        this.failed = day; // once a day; it is tried again every hour
        this.notifications?.dispatch({
          kind: 'snapshot_failed', severity: 'high', title: '今天的数据快照没有做成',
          body: `${err.code === 'ENOSPC' ? '服务器磁盘满了' : err.message}。对话本身不受影响，每小时会再试一次。`,
        }).catch(() => {});
      }
      throw err;
    }
  }

  async #take(day) {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const tmp = join(this.root, `.${day}.partial`);
    await rm(tmp, { recursive: true, force: true });
    await mkdir(join(tmp, LINKED), { recursive: true, mode: 0o700 });
    const names = (await readdir(join(this.dataDir, LINKED))).filter((n) => n.endsWith('.json'));
    for (const name of names) await linkOrCopy(join(this.dataDir, LINKED, name), join(tmp, LINKED, name));
    for (const entry of await readdir(this.dataDir, { withFileTypes: true })) {
      if (entry.name === LINKED || LEFT_OUT.has(entry.name) || entry.name.endsWith('.tmp') || !(entry.isFile() || entry.isDirectory())) continue;
      await cp(join(this.dataDir, entry.name), join(tmp, entry.name), {
        recursive: true, preserveTimestamps: true, mode: constants.COPYFILE_FICLONE, filter: (from) => !/\.(sock|tmp)$/.test(from),
      }).catch((err) => { if (err.code !== 'ENOENT') throw err; });
    }
    for (const [name, dir] of Object.entries(this.linked)) await linkTree(dir, join(tmp, name));
    await rename(tmp, join(this.root, day)); // a name without a dot is a complete one
    return names.length;
  }

  async #prune() {
    const old = (await this.days()).slice(0, -this.keepDays);
    for (const day of old) await rm(join(this.root, day), { recursive: true, force: true });
  }
}
