// Cross-platform child process tree management.
// On POSIX, managed local children spawn in their own process group (`detached: true`) so
// stopping a CLI (e.g. `agy acp` with its `--worker` grandchild, or `claude`) tears down the
// entire group without leaving orphan high-memory workers behind.

import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';

const POSIX = process.platform !== 'win32';

/**
 * Copies `baseEnv` while stripping internal MambaBot control env vars (`AW_*`) so managed
 * local CLIs and web terminal shells never inherit host management secrets or config overrides.
 */
export function sanitizeChildEnv(baseEnv = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || k.startsWith('AW_')) continue;
    env[k] = v;
  }
  for (const [k, v] of Object.entries(extra || {})) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

/** Adds POSIX process-group isolation unless the caller explicitly configured `detached`. */
export function managedSpawnOptions(opts = {}) {
  return POSIX && opts.detached === undefined ? { ...opts, detached: true } : opts;
}

// What the kernel ends first when memory runs out: the more, the sooner. The server itself stays at 0.
const YIELD_MEMORY = '500';

/**
 * Lets the kernel end `child` and all it starts before this server when the machine runs out of
 * memory. What an AI runs is what fills it, but the server, being the largest single process, was
 * what got killed: every reply and page went down for one big job. Linux only; returns the child.
 */
export function yieldMemory(child) {
  if (process.platform === 'linux' && child?.pid) {
    writeFile(`/proc/${child.pid}/oom_score_adj`, YIELD_MEMORY, () => {}); // gone already: nothing to do
  }
  return child;
}

/** Sends `signal` to the child's whole process group on POSIX, falling back to the direct PID. */
export function killProcessTree(child, signal = 'SIGTERM') {
  if (!child) return;
  const pid = child.pid;
  if (POSIX && Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(-pid, signal);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch { /* already exited */ }
}

/**
 * Politely ends stdin, sends SIGTERM to the process tree, and escalates to SIGKILL after `graceMs`.
 * The escalation timer is `.unref()`ed and cleared as soon as the child exits, so it never leaks.
 */
export function closeChildTree(child, { graceMs = 2500, onDone = null } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    onDone?.();
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onDone?.();
      resolve();
    };
    const timer = setTimeout(() => {
      killProcessTree(child, 'SIGKILL');
      finish();
    }, graceMs);
    timer.unref?.();
    child.once('close', finish);
    child.once('exit', finish);
    try { child.stdin?.end(); } catch { /* ignore */ }
    killProcessTree(child, 'SIGTERM');
  });
}

const groupAlive = (pid) => { try { process.kill(-pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; } };
const until = async (done, ms) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((r) => setTimeout(r, 25));
  return done();
};

/**
 * Ends one short-lived program that is out of time, with everything it started (sftp starts an ssh
 * of its own, which outlives a killed sftp). Resolves once they are gone, at the latest after twice
 * `graceMs`. Only this child's tree: on POSIX its own process group (start it with
 * managedSpawnOptions), so a shared ssh master, which leaves the group when it goes to the
 * background, and other transfers are never touched; on Windows `taskkill /T`, which needs the
 * parent to be alive still and so comes first.
 */
export async function reapTree(child, { graceMs = 1000, spawnImpl = spawn } = {}) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!POSIX) {
    await new Promise((resolve) => {
      const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(resolve, graceMs * 2);
      const done = () => { clearTimeout(timer); resolve(); };
      killer.once('error', done);
      killer.once('close', done);
    });
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    return;
  }
  const gone = () => !groupAlive(pid);
  killProcessTree(child, 'SIGTERM');
  killProcessTree(child, 'SIGCONT'); // a copy held back for a chat (lanes.js) must wake up to end
  if (await until(gone, graceMs)) return;
  killProcessTree(child, 'SIGKILL');
  await until(gone, graceMs);
}

/**
 * Calls onLine(text, bytes) for every complete line of a byte stream; `bytes` counts its newline.
 * A line that grows past `max` calls onTooLong() instead.
 */
export function eachLine(stream, onLine, { max = Infinity, onTooLong = () => {} } = {}) {
  // Search only new bytes. A long, fragmented tool response used to copy and
  // rescan the whole partial line on each read. Count wire bytes, not characters.
  const decoder = new StringDecoder('utf8');
  let text = '';
  let bytes = 0;
  stream.on('data', (chunk) => {
    let start = 0;
    for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, start)) {
      if (bytes) {
        const line = text + decoder.end(chunk.subarray(start, nl));
        const size = bytes + nl - start + 1;
        text = '';
        bytes = 0;
        onLine(line, size);
      } else {
        onLine(chunk.toString('utf8', start, nl), nl - start + 1);
      }
      start = nl + 1;
    }
    if (start === chunk.length) return;
    bytes += chunk.length - start;
    if (bytes > max) {
      decoder.end();
      text = '';
      bytes = 0;
      onTooLong();
    } else {
      text += decoder.write(start ? chunk.subarray(start) : chunk);
    }
  });
}
