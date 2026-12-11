// Cross-platform child process tree management.
// On POSIX, managed local children spawn in their own process group (`detached: true`) so
// stopping a CLI (e.g. `agy acp` with its `--worker` grandchild, or `claude`) tears down the
// entire group without leaving orphan high-memory workers behind.

const POSIX = process.platform !== 'win32';

/** Adds POSIX process-group isolation unless the caller explicitly configured `detached`. */
export function managedSpawnOptions(opts = {}) {
  return POSIX && opts.detached === undefined ? { ...opts, detached: true } : opts;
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
