// What the service knows about its own health and tells the owner: that it was ended and came back,
// and that a conversation file cannot be read. Without this a crash showed only as replies that
// stalled and pages that went blank for a moment, for no visible reason.

import { statfs } from 'node:fs/promises';

const STABLE_MS = 60 * 1000; // a start that lasts this long is one that worked

/**
 * How the last server process ended, as serve.sh passes it on: `<exit code>x<times in a row>`.
 * Null after a normal stop (a deploy) or a reboot.
 */
export function parseLastExit(value) {
  const m = /^(\d{1,3})x(\d{1,6})$/.exec(String(value || ''));
  const code = Number(m?.[1]);
  return code ? { code, times: Number(m[2]) || 1 } : null;
}

export function exitNotice({ code, times }) {
  // 137 = SIGKILL. Nobody sends that to the service by hand; the system does when memory runs out.
  const why = code === 137 ? '被系统强制结束，多半是服务器内存不够' : `意外退出（代码 ${code}）`;
  return {
    kind: 'service_restarted', severity: 'high', title: '服务中断过，已自动恢复',
    body: `MambaBot ${why}${times > 1 ? `，连续 ${times} 次` : ''}。现在运行正常，当时在进行的回复会接着跑。${code === 137 ? '如果反复出现，请少开几个同时进行的大任务。' : ''}`,
  };
}

/** Tells the owner once this start has proved itself, so a series of crashes is one message. */
export function watchHealth({ lastExit, damaged = [], notifications, log = console, stableMs = STABLE_MS }) {
  if (damaged.length) {
    const back = damaged.filter((d) => d.from);
    const gone = damaged.filter((d) => !d.from);
    const names = (list) => list.slice(0, 3).map((d) => d.name).join('、') + (list.length > 3 ? ` 等 ${list.length} 个` : '');
    log.error('数据文件损坏', JSON.stringify(damaged));
    notifications.dispatch({
      kind: 'data_damaged', severity: 'high', title: `${damaged.length} 个数据文件损坏，已处理`,
      body: [
        back.length ? `已用每日快照恢复（${back[0].from}）：${names(back)}。` : '', gone.length ? `没有可用的快照，按初始状态继续：${names(gone)}。` : '',
        '损坏的原文件留在服务器上，名字里带 damaged。',
      ].filter(Boolean).join(''),
    }).catch(() => {});
  }
  const last = parseLastExit(lastExit);
  if (!last) return { stop() {} };
  log.warn(`上一次服务异常结束 代码=${last.code} 连续=${last.times}`);
  const timer = setTimeout(() => { notifications.dispatch(exitNotice(last)).catch(() => {}); }, stableMs);
  timer.unref();
  return { stop: () => clearTimeout(timer) };
}

/** What the store reports about writing conversations: told when it stops working and when it works again. */
export function savingNotice(notifications) {
  return (err) => {
    notifications.dispatch(err ? {
      kind: 'save_failed', severity: 'urgent', title: '对话暂时存不进磁盘',
      body: `${err.code === 'ENOSPC' ? '服务器磁盘满了，请先清出一些空间' : err.message}。内容还在内存里，会一直重试；在恢复之前请不要重启服务。`,
    } : { kind: 'save_ok', severity: 'normal', title: '对话已恢复正常保存', body: '刚才没存下来的内容都已经写进磁盘。' }).catch(() => {});
  };
}

const GB = 1024 ** 3;
const DISK_CHECK_MS = 30 * 60 * 1000;

/** Tells the owner before the disk is full, once each time it gets there. */
export function watchDisk({ dir, notifications, log = console, stat = statfs, everyMs = DISK_CHECK_MS }) {
  let told = false;
  const check = async () => {
    const s = await stat(dir);
    const free = s.bavail * s.bsize;
    // What shared projects keep free as well (team-files.js); a tenth of a small disk.
    const low = free < Math.min(3 * GB, s.blocks * s.bsize * 0.1);
    if (low && !told) {
      log.warn(`磁盘快满了 剩余=${(free / GB).toFixed(1)}GB`);
      await notifications.dispatch({ kind: 'disk_low', severity: 'high', title: `服务器磁盘只剩 ${(free / GB).toFixed(1)} GB`, body: '写满以后对话和文件会存不进去。请清理不用的大文件，或扩容磁盘。' });
    }
    told = low;
  };
  const run = () => { check().catch(() => {}); };
  const timer = setInterval(run, everyMs);
  timer.unref();
  run();
  return { check, stop: () => clearInterval(timer) };
}

const pad = (n, width = 2) => String(n).padStart(width, '0');

/** Local time with its offset, as `date -Is` writes it in serve.sh's own lines of the same file. */
export function logStamp(at = new Date()) {
  const offset = -at.getTimezoneOffset();
  const abs = Math.abs(offset);
  return `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
    + `${offset < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The server's log: every entry says when. */
export function stampedLog(out = console) {
  const line = (write) => (...args) => write(logStamp(), ...args);
  return {
    info: line((...a) => out.log(...a)), warn: line((...a) => out.warn(...a)), error: line((...a) => out.error(...a)),
  };
}
