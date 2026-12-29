// One read-only Rust process per busy store. One file in flight, even when
// several searches overlap. The process exits when the queue drains. A
// native miss (null) and "please read it in JS" (undefined) are distinct.
import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';

const MAX_REQUEST = 64 * 1024;
const MAX_REPLY = 8 * 1024 * 1024;
const TIMEOUT_MS = 15000;

function validHit(hit) {
  return hit === null || (typeof hit?.titleMatched === 'boolean'
    && Number.isSafeInteger(hit.matchCount) && hit.matchCount >= 0
    && (hit.matchedMessageId === null || typeof hit.matchedMessageId === 'string')
    && (hit.snippet === null || typeof hit.snippet === 'string'));
}

async function response(chunks) {
  const parts = [];
  let total = 0;
  for (;;) {
    const { done, value } = await chunks.next();
    if (done) throw new Error();
    total += value.length;
    if (total > MAX_REPLY + 1) throw new Error();
    parts.push(value);
    const nl = value.indexOf(10);
    if (nl < 0) continue;
    if (nl !== value.length - 1) throw new Error();
    return JSON.parse(Buffer.concat(parts, total).toString('utf8'));
  }
}

export function conversationReader(dir, binary, log, timeout = TIMEOUT_MS) {
  if (!binary || !isAbsolute(binary)) return null;
  let child;
  let chunks;
  let disabled = false;
  let idle;
  let queue = Promise.resolve();

  function close() {
    const proc = child;
    child = chunks = null;
    proc?.stdin?.end();
    if (proc?.pid && proc.exitCode === null && !proc.signalCode) {
      const stop = setTimeout(() => {
        proc.stdout?.destroy();
        proc.kill('SIGKILL');
      }, 1000).unref();
      proc.once('close', () => clearTimeout(stop));
    }
  }

  async function request(id, terms) {
    if (disabled || terms?.some((word) => !word.isWellFormed())) return undefined;
    const line = JSON.stringify({ v: 1, id, terms }) + '\n';
    if (Buffer.byteLength(line) > MAX_REQUEST) return undefined;
    clearImmediate(idle);
    let timer;
    try {
      if (!child) {
        child = spawn(binary, [], { cwd: dir, env: {}, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
        const proc = child;
        // Spawn failure or a broken pipe must also end a pending read.
        proc.on('error', () => proc.stdout?.destroy());
        if (!proc.stdin || !proc.stdout) throw new Error();
        proc.stdin.on('error', () => proc.stdout.destroy());
        chunks = proc.stdout[Symbol.asyncIterator]();
      }
      // Stop waiting even if a descendant still holds the pipe.
      timer = setTimeout(() => child.stdout.destroy(), timeout);
      child.stdin.write(line);
      const reply = await response(chunks);
      if (reply?.v !== 1 || reply.id !== id) throw new Error();
      if (reply.fallback === true) return undefined;
      if (terms && validHit(reply.hit)) return reply.hit;
      if (!terms && reply.light?.id === id && reply.light.version === 2 && !reply.light.live
          && Array.isArray(reply.light.messages)
          && reply.light.messages.every((m) => m && m.status !== 'running' && m.status !== 'stopping'
            && (m.role !== 'assistant' || Array.isArray(m.parts)))) return reply.light;
      throw new Error();
    } catch {
      if (child?.pid) child.kill('SIGKILL');
      disabled = true;
      log.warn?.('Rust 对话读取器不可用，已切回 Node.js');
      return undefined;
    } finally {
      clearTimeout(timer);
      idle = setImmediate(close);
    }
  }

  return (id, terms) => {
    const result = queue.then(() => request(id, terms));
    queue = result.then(() => {}); // never retain the last projection
    return result;
  };
}
