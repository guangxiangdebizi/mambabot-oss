// Cross-platform child process tree management.
// On POSIX, managed local children spawn in their own process group (`detached: true`) so
// stopping a CLI (e.g. `agy acp` with its `--worker` grandchild, or `claude`) tears down the
// entire group without leaving orphan high-memory workers behind.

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

/**
 * Calls onLine(text, bytes) for every complete line of a byte stream; `bytes` counts its newline.
 * A line that grows past `max` calls onTooLong() instead.
 */
export function eachLine(stream, onLine, { max = Infinity, onTooLong = () => {} } = {}) {
  let rest = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    rest = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (let nl = rest.indexOf(10); nl >= 0; nl = rest.indexOf(10, start)) {
      onLine(rest.toString('utf8', start, nl), nl + 1 - start);
      start = nl + 1;
    }
    rest = rest.subarray(start);
    if (rest.length > max) { rest = Buffer.alloc(0); onTooLong(); }
  });
}
