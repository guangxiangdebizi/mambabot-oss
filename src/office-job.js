// Turns an Office file into reader data on a thread of its own. The file may come from anyone, and
// a small one can hold hours of work: here it costs that thread a limited time and memory, and
// the server goes on answering everybody else.
import { readFile } from 'node:fs/promises';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { OfficeError, officePreview } from './office.js';

const LANES = 2;
const TIMEOUT_MS = 20000;
const MAX_HEAP_MB = 512;

if (!isMainThread && workerData?.officeJob) {
  const { path, kind, sheet } = workerData.officeJob;
  try {
    parentPort.postMessage({ data: officePreview(await readFile(path), kind, { sheet }) });
  } catch (err) {
    parentPort.postMessage(err instanceof OfficeError ? { refused: err.message } : { failed: err.message });
  }
}

let running = 0;
const waiting = [];
async function lane(fn) {
  if (running >= LANES) await new Promise((go) => { waiting.push(go); });
  else running += 1;
  try {
    return await fn();
  } finally {
    if (waiting.length) waiting.shift()(); // hands its place on
    else running -= 1;
  }
}

export function officeJob(path, kind, { sheet = 0, timeoutMs = TIMEOUT_MS } = {}) {
  return lane(() => new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { officeJob: { path, kind, sheet } }, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: MAX_HEAP_MB },
    });
    let over = false; // the first answer counts; ending the thread is an 'exit' as well
    const end = (settle, value) => {
      if (over) return;
      over = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {}).then(() => settle(value));
    };
    const timer = setTimeout(() => end(reject, new OfficeError('文档过于复杂，无法在网页里预览，请下载查看')), timeoutMs);
    worker.once('message', (m) => (m.data ? end(resolve, m.data) : end(reject, m.refused ? new OfficeError(m.refused) : new Error(m.failed))));
    worker.once('error', (err) => end(reject, err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? new OfficeError('文档过大，无法在网页里预览，请下载查看') : err));
    worker.once('exit', () => end(reject, new Error('文档预览意外中断')));
  }));
}
