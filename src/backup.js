// Zero-dependency portable data backup generator (tar.gz) for MambaBot dataDir.
// Packages conversations, projects, tasks, todos, memory, planner, ui-config, policy, and
// notify-config (explicitly excluding auth credentials, sessions, sockets, and ephemeral caches).
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { join } from 'node:path';

const INCLUDE_CANDIDATES = [
  'conversations',
  'memory',
  'planner',
  'project-configs',
  'projects.json',
  'tasks.json',
  'task-runs.jsonl',
  'todos.json',
  'ui-config.json',
  'prefs.json',
  'policy.json',
  'notify-config.json',
  'notifications.json',
  'audit.jsonl',
];

export async function listBackupEntries(dataDir) {
  const present = [];
  for (const name of INCLUDE_CANDIDATES) {
    const ok = await access(join(dataDir, name)).then(() => true, () => false);
    if (ok) present.push(name);
  }
  return present;
}

/** Streams a gzipped tar archive of user data directly to an HTTP response. */
export async function streamBackupArchive(dataDir, res) {
  const entries = await listBackupEntries(dataDir);
  const stamp = new Date().toISOString().replace(/[:.T]/g, '-').slice(0, 19);
  res.writeHead(200, {
    'Content-Type': 'application/gzip',
    'Content-Disposition': `attachment; filename="mambabot-backup-${stamp}.tar.gz"`,
    'Cache-Control': 'no-store',
  });
  if (!entries.length) {
    // Empty valid tar.gz
    const child = spawn('tar', ['-czf', '-', '-T', '/dev/null']);
    child.stdout.pipe(res);
    return new Promise((resolve) => child.on('close', resolve));
  }
  const child = spawn('tar', ['--exclude=*.sock', '--exclude=*.tmp', '-czf', '-', '-C', dataDir, ...entries], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(res);
  res.on('close', () => { try { child.kill('SIGTERM'); } catch { /* gone */ } });
  return new Promise((resolve) => {
    child.on('close', () => {
      if (!res.writableEnded) res.end();
      resolve();
    });
    child.on('error', () => {
      if (!res.writableEnded) res.end();
      resolve();
    });
  });
}
