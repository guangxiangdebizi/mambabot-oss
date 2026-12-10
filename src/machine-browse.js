import { posix } from 'node:path';
import {
  LIST_TTL_MS, MAX_ENTRIES, MachineError, displayPath, hasHiddenSegment, hiddenName, isDiskRoot, isHiddenDir,
  isWindowsPath, joinRemote, parseLsLine, quote, remotePath, unescapeSftp,
} from './remote-paths.js';

// Explorer-style folder picking on an owner's computer for new remote projects. Unlike the file
// panel this is not bound to the configured roots: it lists folder names from the drive list
// down, so a project can live anywhere except a whole drive or a credential location. The
// project's own folder then joins the machine's scope through MachineStore.extraRootsOf.

/** The directory an sftp `pwd` reported, from one output section. */
const pwdOf = (sec) => unescapeSftp((sec?.lines.find((l) => l.startsWith('Remote working directory: ')) || '').slice('Remote working directory: '.length));

/**
 * Explorer-style folder browser for picking a project directory on the remote computer.
 * Lists drives/folders read-only (never file contents), still blocking sensitive directories
 * and symlinks. Whole disk roots (`/` or `E:\`) can be opened to pick a subfolder inside them,
 * but are marked `selectable: false` so a whole drive cannot become a project directory.
 */
export async function browseDir(store, id, rawPath = '') {
  const m = store.get(id);
  if (!m) throw new MachineError(404, '远程机器不存在');
  const trimmed = String(rawPath ?? '').trim();
  const target = trimmed ? remotePath(trimmed) : '';
  if (target && hasHiddenSegment(target)) throw new MachineError(403, '这个位置可能含有凭据，不能在网页上查看');
  const key = `${id}|${target}`;
  const hit = store.browses.get(key);
  if (hit && Date.now() - hit.at < LIST_TTL_MS) return hit.value;

  const machineInfo = { id: m.id, name: m.name, host: m.host };
  let value;

  if (!target || target === '/') {
    const res = await store.sftp(m, ['pwd', 'ls -lna /']);
    if (res.code !== 0) throw store.fail(m, res);
    store.status.set(m.id, { online: true, at: Date.now() });
    const secs = store.constructor.sections(res.stdout);
    const homeRaw = pwdOf(secs[0]);
    const home = homeRaw && !hasHiddenSegment(homeRaw) ? remotePath(homeRaw) : '';
    const rawEntries = (secs[1]?.lines || []).map((l) => parseLsLine(l)).filter(Boolean);
    const drives = rawEntries
      .map((e) => e.name.match(/^\/?([A-Za-z]):$/))
      .filter(Boolean)
      .map((match) => match[1].toUpperCase())
      .sort();
    if (drives.length) {
      value = {
        machine: machineInfo,
        path: '',
        display: '此电脑',
        parent: null,
        parentDisplay: null,
        selectable: false,
        isComputer: true,
        isWindows: true,
        home,
        homeDisplay: home ? displayPath(home) : '',
        entries: drives.map((d) => ({ name: `${d}:\\`, path: `/${d}:`, display: `${d}:\\`, type: 'drive', size: null, mtime: null }))
          .map((e) => ({ ...e, path: `${e.path}/` })),
        truncated: false,
      };
    } else {
      const dirs = rawEntries
        .filter((e) => e.type === 'dir' && e.name !== '.' && e.name !== '..' && !e.name.includes('/') && !isHiddenDir(e.name))
        .map((e) => ({ name: e.name, path: `/${e.name}`, display: `/${e.name}`, type: 'dir', size: null, mtime: e.mtime }))
        .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      value = {
        machine: machineInfo,
        path: '/',
        display: '/',
        parent: null,
        parentDisplay: null,
        selectable: false,
        isComputer: false,
        isWindows: false,
        home,
        homeDisplay: home ? displayPath(home) : '',
        entries: dirs.slice(0, MAX_ENTRIES),
        truncated: dirs.length > MAX_ENTRIES,
      };
    }
  } else {
    const res = await store.sftp(m, [`cd ${quote(target)}`, 'pwd', 'ls -lna']);
    if (res.code !== 0) throw store.fail(m, res);
    store.status.set(m.id, { online: true, at: Date.now() });
    const secs = store.constructor.sections(res.stdout);
    const dirRaw = pwdOf(secs[1]);
    if (!dirRaw) throw new MachineError(502, '远程机器的回应无法识别');
    const dirReal = remotePath(dirRaw);
    if (hasHiddenSegment(dirReal)) throw new MachineError(403, '这个位置可能含有凭据，不能在网页上查看');
    const win = isWindowsPath(dirReal);
    let parent = null;
    let parentDisplay = null;
    if (win) {
      if (isDiskRoot(dirReal)) {
        parent = '';
        parentDisplay = '此电脑';
      } else {
        const up = posix.dirname(dirReal);
        parent = /^\/[A-Za-z]:$/.test(up) ? `${up}/` : up;
        parentDisplay = displayPath(parent);
      }
    } else if (dirReal !== '/') {
      parent = posix.dirname(dirReal);
      parentDisplay = displayPath(parent);
    }
    const shown = [];
    for (const line of secs[2]?.lines || []) {
      const e = parseLsLine(line);
      if (!e || e.name === '.' || e.name === '..' || e.name.includes('/')) continue;
      if ((e.type !== 'dir' && e.type !== 'file') || hiddenName(e.name, e.type)) continue;
      const entryPath = joinRemote(dirReal, e.name);
      shown.push({
        name: e.name,
        path: entryPath,
        display: displayPath(entryPath),
        type: e.type,
        size: e.type === 'file' ? e.size : null,
        mtime: e.mtime,
      });
    }
    shown.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name, 'zh-CN') : (a.type === 'dir' ? -1 : 1)));
    value = {
      machine: machineInfo,
      path: dirReal,
      display: displayPath(dirReal),
      parent,
      parentDisplay,
      selectable: !isDiskRoot(dirReal),
      isComputer: false,
      isWindows: win,
      entries: shown.slice(0, MAX_ENTRIES),
      truncated: shown.length > MAX_ENTRIES,
    };
  }

  store.browses.set(key, { at: Date.now(), value });
  if (store.browses.size > 200) store.browses.delete(store.browses.keys().next().value);
  return value;
}

/**
 * Validates a folder chosen for a remote project: must exist on the remote machine, must not
 * be a whole disk root, and must not sit inside a credential/system directory.
 */
export async function resolveProjectDir(store, id, rawPath) {
  const m = store.get(id);
  if (!m) throw new MachineError(404, '远程机器不存在');
  const target = remotePath(rawPath);
  if (isDiskRoot(target)) throw new MachineError(400, '不能把整个磁盘设为项目目录，请选一个具体的文件夹');
  if (hasHiddenSegment(target)) throw new MachineError(403, '这个位置可能含有凭据，不能作为项目目录');
  const res = await store.sftp(m, [`cd ${quote(target)}`, 'pwd']);
  if (res.code !== 0) throw store.fail(m, res);
  store.status.set(m.id, { online: true, at: Date.now() });
  const secs = store.constructor.sections(res.stdout);
  const dirRaw = pwdOf(secs[1]);
  if (!dirRaw) throw new MachineError(502, '远程机器的回应无法识别');
  const dirReal = remotePath(dirRaw);
  if (isDiskRoot(dirReal)) throw new MachineError(400, '不能把整个磁盘设为项目目录，请选一个具体的文件夹');
  if (hasHiddenSegment(dirReal)) throw new MachineError(403, '这个位置可能含有凭据，不能作为项目目录');
  return { path: dirReal, display: displayPath(dirReal) };
}
