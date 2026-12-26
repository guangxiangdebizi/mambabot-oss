// Safe, zero-dependency Git CLI service for local project workspaces:
// status (branch, ahead/behind, staged/unstaged/untracked), unified diff, stage/unstage,
// discard file change, commit, recent log, and branch listing.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sanitizeChildEnv } from './proc.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT = 15000;
const MAX_DIFF_BYTES = 180 * 1024;

export class GitError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// For every git the server starts by itself. A folder is a repository only through its .git: git would
// otherwise take any folder with HEAD, objects and refs for one and obey the config beside them.
// And no config may name a program to ask which files changed. File names come as they are: in git's
// octal quoting a Chinese one can neither be read nor handed back.
export const GIT_SAFE = ['-c', 'safe.bareRepository=explicit', '-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false'];

async function runGit(cwd, args, { allowFail = false, envExtra = {} } = {}) {
  try {
    const res = await execFileAsync('git', [...GIT_SAFE, ...args], {
      cwd,
      timeout: GIT_TIMEOUT,
      maxBuffer: 4 * 1024 * 1024,
      env: sanitizeChildEnv(process.env, { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...envExtra }),
    });
    return { ok: true, stdout: res.stdout, stderr: res.stderr };
  } catch (err) {
    if (allowFail) return { ok: false, stdout: err.stdout || '', stderr: err.stderr || err.message, code: err.code };
    const msg = String(err.stderr || err.message || 'git 命令失败').trim();
    throw new GitError(400, msg.slice(0, 300));
  }
}

function cleanPaths(paths) {
  if (!Array.isArray(paths) || !paths.length) throw new GitError(400, '缺少文件路径');
  return paths.map((p) => {
    const s = String(p || '').trim();
    if (!s || s.startsWith('-') || s.includes('\0') || s.includes('..')) throw new GitError(400, `无效文件路径：${s}`);
    return s;
  }).slice(0, 100);
}

export async function isGitRepo(dir) {
  const r = await runGit(dir, ['rev-parse', '--is-inside-work-tree'], { allowFail: true });
  return r.ok && r.stdout.trim() === 'true';
}

export async function gitStatus(dir) {
  if (!(await isGitRepo(dir))) return { isRepo: false };
  const [st, logRes, brRes] = await Promise.all([
    runGit(dir, ['status', '--porcelain=v1', '-b', '-uall'], { allowFail: true }),
    runGit(dir, ['log', '-n', '15', '--pretty=format:%H%x1f%h%x1f%s%x1f%an%x1f%aI'], { allowFail: true }),
    runGit(dir, ['branch', '--format=%(refname:short)%x1f%(HEAD)'], { allowFail: true }),
  ]);
  const lines = (st.stdout || '').split('\n').filter(Boolean);
  let branch = 'HEAD';
  let ahead = 0;
  let behind = 0;
  const staged = [];
  const unstaged = [];
  const untracked = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      const head = line.slice(3);
      const bm = head.match(/^([^\s.]+)(?:\.\.\.[^\s]+)?(?:\s+\[(.+)\])?/);
      if (bm) {
        branch = bm[1] === 'No' ? '(初始提交前)' : bm[1];
        const ab = bm[2] || '';
        const am = ab.match(/ahead (\d+)/);
        const dm = ab.match(/behind (\d+)/);
        if (am) ahead = Number(am[1]);
        if (dm) behind = Number(dm[1]);
      }
      continue;
    }
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    let path = line.slice(3).trim();
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (x === '?' && y === '?') {
      untracked.push({ path, status: '?' });
      continue;
    }
    if (x !== ' ' && x !== '?') staged.push({ path, status: x });
    if (y !== ' ' && y !== '?') unstaged.push({ path, status: y });
  }

  const commits = (logRes.ok ? logRes.stdout.split('\n').filter(Boolean) : []).map((l) => {
    const [hash, short, subject, author, date] = l.split('\x1f');
    return { hash, short, subject, author, date };
  });
  const branches = (brRes.ok ? brRes.stdout.split('\n').filter(Boolean) : []).map((l) => {
    const [name, cur] = l.split('\x1f');
    return { name, current: cur === '*' };
  });
  return {
    isRepo: true,
    branch,
    ahead,
    behind,
    clean: !staged.length && !unstaged.length && !untracked.length,
    staged,
    unstaged,
    untracked,
    commits,
    branches,
  };
}

export async function gitDiff(dir, { path = '', staged = false } = {}) {
  if (!(await isGitRepo(dir))) throw new GitError(400, '当前项目目录不是 Git 仓库');
  const args = ['diff', '--no-color'];
  if (staged) args.push('--cached');
  if (path) {
    const [clean] = cleanPaths([path]);
    args.push('--', clean);
  }
  const r = await runGit(dir, args);
  const truncated = r.stdout.length > MAX_DIFF_BYTES;
  return {
    diff: truncated ? `${r.stdout.slice(0, MAX_DIFF_BYTES)}\n... (diff 已截断)` : r.stdout,
    truncated,
  };
}

export async function gitStage(dir, paths) {
  if (!(await isGitRepo(dir))) throw new GitError(400, '不是 Git 仓库');
  const args = paths === 'all' ? ['add', '-A'] : ['add', '--', ...cleanPaths(paths)];
  await runGit(dir, args);
  return gitStatus(dir);
}

export async function gitUnstage(dir, paths) {
  if (!(await isGitRepo(dir))) throw new GitError(400, '不是 Git 仓库');
  const args = paths === 'all' ? ['reset', 'HEAD'] : ['reset', 'HEAD', '--', ...cleanPaths(paths)];
  await runGit(dir, args, { allowFail: true });
  return gitStatus(dir);
}

export async function gitDiscard(dir, path) {
  if (!(await isGitRepo(dir))) throw new GitError(400, '不是 Git 仓库');
  const [clean] = cleanPaths([path]);
  await runGit(dir, ['checkout', '--', clean]);
  return gitStatus(dir);
}

export async function gitCommit(dir, message) {
  if (!(await isGitRepo(dir))) throw new GitError(400, '不是 Git 仓库');
  const msg = String(message || '').trim();
  if (!msg || msg.length > 1000) throw new GitError(400, '提交说明不能为空（最多 1000 字）');
  const st = await gitStatus(dir);
  if (!st.staged.length) throw new GitError(400, '暂存区为空，请先暂存要提交的文件');
  const r = await runGit(dir, ['commit', '-m', msg]);
  return { output: r.stdout.trim(), status: await gitStatus(dir) };
}
