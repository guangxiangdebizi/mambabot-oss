// Turn-level Workspace Checkpoints & 1-Click Revert:
// - Git repositories: snapshots the working tree via a temporary GIT_INDEX_FILE into an isolated
//   ref (`refs/mambabot/turn-<id>`) using `git write-tree` + `git commit-tree` — ZERO pollution of
//   the user's staging index, HEAD, or commit log!
// - Non-Git directories: snapshots up to 300 text/small files (< 2 MB each, skipping secrets and
//   node_modules/.git) into content-addressed blobs under `<dataDir>/checkpoints/<convId>/`.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';
import { HIDDEN_DIRS, SECRET_FILE } from './hostfiles.js';
import { sanitizeChildEnv } from './proc.js';
import { GIT_SAFE, isGitRepo } from './project-git.js';

const execFileAsync = promisify(execFile);
const MAX_CHECKPOINTS_PER_CONV = 30;
const MAX_SNAPSHOT_FILES = 300;
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024;
const SKIP_DIRS = new Set([...HIDDEN_DIRS, 'node_modules', '.mambabot-trash', 'dist', 'build', '.next', '__pycache__']);

async function git(cwd, args, extraEnv = {}) {
  // Snapshots are taken behind the owner's back, so they do not set off the project's hooks.
  const res = await execFileAsync('git', [...GIT_SAFE, '-c', 'core.hooksPath=/dev/null', ...args], {
    cwd,
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    env: sanitizeChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...extraEnv }),
  });
  return res.stdout.trim();
}

export class CheckpointStore {
  constructor(dataDir) {
    this.root = join(dataDir, 'checkpoints');
    this.blobsDir = join(this.root, 'blobs');
    this.inFlight = new Set();
    this.closed = false;
  }

  async flush() {
    this.closed = true;
    await Promise.allSettled([...this.inFlight]);
  }

  async init() {
    await ensurePrivateDir(this.root);
    await ensurePrivateDir(this.blobsDir);
  }

  indexPath(convId) {
    return join(this.root, `${convId}.json`);
  }

  async list(convId) {
    const data = await readJson(this.indexPath(convId), { items: [] });
    // A full one from before `partial` was recorded left files out too, as far as anyone knows.
    return (Array.isArray(data?.items) ? data.items : []).map((x) => (x.kind === 'fs' && x.fileCount >= MAX_SNAPSHOT_FILES ? { ...x, partial: true } : x));
  }

  async saveList(convId, items) {
    await ensurePrivateDir(this.root);
    await writeJsonAtomic(this.indexPath(convId), { items: items.slice(-MAX_CHECKPOINTS_PER_CONV) });
  }

  /** Creates a non-polluting workspace snapshot tied to a conversation turn (`msgId`). */
  async capture({ convId, msgId, cwd, label = '' }) {
    if (this.closed || !convId || !msgId || !cwd) return null;
    const p = this._capture({ convId, msgId, cwd, label });
    this.inFlight.add(p);
    try { return await p; } finally { this.inFlight.delete(p); }
  }

  async _capture({ convId, msgId, cwd, label = '' }) {
    if (this.closed) return null;
    await this.init();
    const okDir = await stat(cwd).then((s) => s.isDirectory(), () => false);
    if (!okDir || this.closed) return null;

    const gitMode = await isGitRepo(cwd);
    if (this.closed) return null;
    let rec;
    if (gitMode) {
      rec = await this.captureGit({ convId, msgId, cwd, label });
    } else {
      rec = await this.captureFs({ convId, msgId, cwd, label });
    }
    if (!rec || this.closed) return null;
    const list = (await this.list(convId)).filter((x) => x.msgId !== msgId);
    list.push(rec);
    await this.saveList(convId, list);
    return rec;
  }

  async captureGit({ convId, msgId, cwd, label }) {
    const tmp = await mkdtemp(join(tmpdir(), 'mb-idx-'));
    const idxFile = join(tmp, 'index');
    try {
      const env = {
        GIT_INDEX_FILE: idxFile,
        GIT_AUTHOR_NAME: 'MambaBot Checkpoint',
        GIT_AUTHOR_EMAIL: 'checkpoint@mambabot.local',
        GIT_COMMITTER_NAME: 'MambaBot Checkpoint',
        GIT_COMMITTER_EMAIL: 'checkpoint@mambabot.local',
      };
      await git(cwd, ['add', '-A'], env);
      const tree = await git(cwd, ['write-tree'], env);
      const commit = await git(cwd, ['commit-tree', tree, '-m', `MambaBot turn ${msgId}: ${label.slice(0, 60)}`], env);
      const refName = `refs/mambabot/turn-${msgId.replace(/[^A-Za-z0-9._-]/g, '')}`;
      await git(cwd, ['update-ref', refName, commit], env);
      return {
        msgId, convId, cwd, kind: 'git', ref: refName, commit, tree,
        label: String(label || '').slice(0, 80), createdAt: new Date().toISOString(),
      };
    } catch {
      return null;
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  async captureFs({ convId, msgId, cwd, label }) {
    const files = {};
    let count = 0;
    let partial = false; // there was more than a snapshot holds
    const walk = async (dir) => {
      if (count >= MAX_SNAPSHOT_FILES) partial = true;
      if (this.closed || partial) return;
      const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const e of entries) {
        if (count >= MAX_SNAPSHOT_FILES) partial = true;
        if (this.closed || partial) break;
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          await walk(join(dir, e.name));
        } else if (e.isFile()) {
          if (SECRET_FILE.test(e.name)) continue;
          const full = join(dir, e.name);
          const st = await stat(full).catch(() => null);
          if (!st || st.size > MAX_SNAPSHOT_FILE_BYTES) continue;
          const buf = await readFile(full).catch(() => null);
          if (!buf) continue;
          const hash = createHash('sha256').update(buf).digest('hex');
          const blob = join(this.blobsDir, hash);
          await stat(blob).catch(() => writeFile(blob, buf, { mode: 0o600 }));
          files[relative(cwd, full).replace(/\\/g, '/')] = hash;
          count += 1;
        }
      }
    };
    await walk(cwd);
    return {
      msgId, convId, cwd, kind: 'fs', fileCount: count, ...(partial ? { partial } : {}), files,
      label: String(label || '').slice(0, 80), createdAt: new Date().toISOString(),
    };
  }

  /** Shows what changed in the workspace since checkpoint `msgId`. */
  async diff(convId, msgId) {
    const cp = (await this.list(convId)).find((x) => x.msgId === msgId);
    if (!cp) throw Object.assign(new Error('找不到该轮次的文件快照'), { status: 404 });
    if (cp.kind === 'git') {
      const tmp = await mkdtemp(join(tmpdir(), 'mb-diff-'));
      try {
        const env = { GIT_INDEX_FILE: join(tmp, 'index') };
        await git(cp.cwd, ['add', '-A'], env);
        const curTree = await git(cp.cwd, ['write-tree'], env);
        const diffText = await git(cp.cwd, ['diff', '--no-color', cp.tree, curTree], env);
        return { checkpoint: cp, diff: diffText.slice(0, 120000), truncated: diffText.length > 120000 };
      } finally {
        await rm(tmp, { recursive: true, force: true }).catch(() => {});
      }
    }
    const changed = [];
    for (const [rel, hash] of Object.entries(cp.files || {})) {
      const cur = await readFile(join(cp.cwd, rel)).catch(() => null);
      if (!cur) changed.push(`D ${rel}`);
      else if (createHash('sha256').update(cur).digest('hex') !== hash) changed.push(`M ${rel}`);
    }
    return { checkpoint: cp, diff: changed.join('\n') || '（工作区文件与该快照一致）', truncated: false };
  }

  /** Reverts the workspace back to checkpoint `msgId` after saving a safety pre-revert snapshot. */
  async revert(convId, msgId) {
    const cp = (await this.list(convId)).find((x) => x.msgId === msgId);
    if (!cp) throw Object.assign(new Error('找不到该轮次的文件快照'), { status: 404 });
    // Safety net before reverting so the revert itself is reversible.
    await this.capture({ convId, msgId: `pre-revert-${Date.now()}`, cwd: cp.cwd, label: `回滚前自动备份 (${cp.msgId.slice(0, 8)})` });
    if (cp.kind === 'git') {
      await git(cp.cwd, ['read-tree', '--reset', '-u', cp.tree]);
      return { ok: true, restored: cp.msgId, kind: 'git' };
    }
    let restoredFiles = 0;
    for (const [rel, hash] of Object.entries(cp.files || {})) {
      const buf = await readFile(join(this.blobsDir, hash)).catch(() => null);
      if (!buf) continue;
      const target = join(cp.cwd, rel);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, buf);
      restoredFiles += 1;
    }
    return { ok: true, restored: cp.msgId, kind: 'fs', restoredFiles, partial: Boolean(cp.partial) };
  }
}
