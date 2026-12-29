import { sshFailure, connectionMessage, operationError } from './ssh-diagnostics.js';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rm } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { copyTimeout } from './lanes.js';
import { displayPath, hasHiddenSegment, hiddenName, parseLsLine, quote, remotePath } from './remote-paths.js';
import { MAX_UPLOAD } from './uploads.js';

// show_file in a reply that runs on one of the owner's other computers (assistant-media through
// the run's tunnel): the file is over there, so it is first copied to this server by SFTP and then
// shown like any other (media.js). Credentials are refused there as they are here.

const LIST_TIMEOUT_MS = 30 * 1000;

/** `raw` (absolute, or relative to the run's working directory `cwd`) in the form SFTP uses there. */
export function remoteFilePath(raw, cwd) {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('缺少 path');
  const absolute = /^([A-Za-z]:([\\/]|$)|[\\/])/.test(text);
  try {
    return remotePath(absolute ? text : `${String(cwd || '').replace(/[\\/]+$/, '')}/${text}`);
  } catch {
    throw new Error(`路径格式不正确：${text}`);
  }
}

/**
 * The file at `raw` on the computer of `remote` (a run's: host, name, cwd), copied into a new
 * directory under `dir`. Resolves to { path, size, cleanup, host, staged, from }; throws with the reason to tell the AI.
 */
export async function fetchRemoteFile(hosts, remote, raw, dir) {
  const p = remoteFilePath(raw, remote.cwd);
  const name = posix.basename(p);
  const shown = displayPath(p);
  if (hasHiddenSegment(p) || hiddenName(name, 'file')) throw new Error('这个位置的文件含有凭据，不能展示');
  const why = (res, fallback) => {
    const failure = sshFailure(res);
    return failure ? connectionMessage(remote.name || remote.host, failure) : operationError(res) || fallback;
  };
  const list = await hosts.sftp(remote.host, [`cd ${quote(posix.dirname(p))}`, 'ls -lna'], LIST_TIMEOUT_MS, 0);
  if (list.code !== 0) {
    if (!sshFailure(list) && /no such file|not found|canonicalize|not a directory/i.test(list.stderr)) throw new Error(`文件不存在：${shown}`);
    throw new Error(why(list, `在「${remote.name || remote.host}」上读取 ${shown} 失败`));
  }
  const entries = String(list.stdout).split('\n').map((line) => parseLsLine(line.trim())).filter(Boolean);
  // Windows: names match whatever their case.
  const entry = entries.find((e) => e.name === name) || (/^\/[A-Za-z]:/.test(p) && entries.find((e) => e.name.toLowerCase() === name.toLowerCase()));
  if (!entry) throw new Error(`文件不存在：${shown}`);
  if (entry.type === 'dir') throw new Error('只能展示文件，不能展示目录');
  if (entry.type !== 'file') throw new Error('只能展示普通文件');
  if (!entry.size) throw new Error('文件是空的');
  if (entry.size > MAX_UPLOAD) throw new Error(`文件超过 ${MAX_UPLOAD / 1024 / 1024} MB 上限`);
  const box = join(dir, randomUUID());
  await mkdir(box, { recursive: true, mode: 0o700 });
  const cleanup = () => rm(box, { recursive: true, force: true });
  const local = join(box, entry.name);
  const res = await hosts.sftp(remote.host, [`get ${quote(p)} ${quote(local)}`], copyTimeout(entry.size), entry.size, 'get');
  const downloaded = res.code === 0 ? await lstat(local).catch(() => null) : null;
  if (!downloaded?.isFile() || !downloaded.size) {
    await cleanup();
    throw new Error(why(res, `从「${remote.name || remote.host}」取回 ${shown} 失败`));
  }
  return { path: local, size: downloaded.size, cleanup, host: remote.host, staged: downloaded.nlink === 1, from: { path: shown, machine: remote.name || remote.host } };
}

/** For MediaMcp: a run's file when it runs on another computer, null when it runs here. */
export function fetchRunFile(hosts, remote, raw) {
  if (!remote?.host) return Promise.resolve(null);
  return fetchRemoteFile(hosts, remote, raw, join(hosts.cfg.dataDir, 'remote-files'));
}
