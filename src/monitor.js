import { sshFailure, operationError } from './ssh-diagnostics.js';
import { spawn } from 'node:child_process';
import { lstat, mkdir, readFile } from 'node:fs/promises';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { homedir, hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSshHosts } from './ssh-config.js';

// Device monitor (设备监控): which of the owner's machines are reachable from this server and
// which AI tools are working on each of them, on one page. Read-only: every scan runs one fixed
// script per machine (no input from the page reaches a command line) that lists processes whose
// name looks like an AI tool and the tail of the Claude Code / Codex sessions written in the last
// hour. It never changes anything on a machine.
//
// The server is small, so scanning is slow and lazy: each machine at most once per interval
// (default 2 minutes, AW_MONITOR_INTERVAL in seconds), two at a time, and only while someone has
// had the panel open in the last few minutes. An unreachable machine is retried less often.
//
// Excluded hosts (AW_MONITOR_EXCLUDE, comma-separated SSH aliases) are never connected
// to, under any alias that resolves to the same address, and the page only says they are
// excluded. Leave AW_MONITOR_EXCLUDE empty to monitor every host.
//
// The owner can also hide computers on the page (隐藏, e.g. rented GPU boxes that come and go):
// a hidden one is not connected to or scanned either, and is listed at the bottom to show again.
// The choice is kept in <dataDir>/monitor.json.

const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const VIEW_KEEPALIVE_MS = 6 * 60 * 1000;
const OFFLINE_RETRY_MS = 6 * 60 * 1000;
const SCAN_TIMEOUT_MS = 45 * 1000;
const RESOLVE_TTL_MS = 10 * 60 * 1000;
const MAX_OUTPUT = 2 * 1024 * 1024;
const TAIL_BYTES = 32768;
const SESSION_WINDOW_MIN = 60;
const WORKING_MS = 3 * 60 * 1000;
const CONCURRENCY = 2;
const LOCAL_ID = '@local';

/* ---------------- scan scripts (fixed text; nothing from the page goes in) ---------------- */

const PROC_RE = 'claude|codex|gemini|cursor|windsurf|trae|kiro|chatgpt|ollama|aider|opencode|copilot|qwen|antigravity|agy|lm.?studio|goose';

/** POSIX scan, run as `bash -s` (script on stdin). `codexHomes`/`claudeDirs` are fixed paths. */
export function linuxScript({ claudeDirs = ['$HOME/.claude/projects'], codexHomes = ['$HOME/.codex'] } = {}) {
  const q = (p) => (p.startsWith('$HOME/') ? `"$HOME"/'${p.slice(6).replace(/'/g, '')}'` : `'${p.replace(/'/g, '')}'`);
  return `export LC_ALL=C
now=$(date +%s)
os=$( . /etc/os-release 2>/dev/null; echo "\${PRETTY_NAME:-$(uname -sr)}")
mem=$(awk '/^MemTotal:/{t=$2}/^MemAvailable:/{a=$2}END{printf "%d\\t%d", t/1024, a/1024}' /proc/meminfo 2>/dev/null)
printf '@@H\\t%s\\t%s\\t%s\\t%s\\n' "$(hostname)" "$os" "$(cut -d. -f1 /proc/uptime 2>/dev/null)" "$mem"
ps -eo pid=,ppid=,etimes=,times=,rss=,args= 2>/dev/null | grep -iE '${PROC_RE}' | grep -vE '^ *[0-9]+ +[0-9]+ +[0-9]+ +[0-9]+ +[0-9]+ grep ' | head -400 | while read -r pid ppid et ct rss args; do
  [ "$pid" = "$$" ] && continue
  cwd=$(readlink "/proc/$pid/cwd" 2>/dev/null)
  printf '@@P\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$pid" "$ppid" "$((now-et))" "$rss" "$ct" "$(printf '%s' "$args" | cut -c1-400 | tr '\\t' ' ')" "$cwd"
done
{
${claudeDirs.map((d) => `  find ${q(d)}/ -mindepth 2 -maxdepth 2 -name '*.jsonl' -mmin -${SESSION_WINDOW_MIN} -printf 'claude\\t%T@\\t%s\\t%p\\n'`).join('\n')}
  for d in 0 1; do day=$(date -d "-$d day" +%Y/%m/%d)
${codexHomes.map((d) => `    find ${q(d)}/sessions/"$day" -maxdepth 1 -name '*.jsonl' -mmin -${SESSION_WINDOW_MIN} -printf 'codex\\t%T@\\t%s\\t%p\\n'`).join('\n')}
  done
} 2>/dev/null | sort -t "$(printf '\\t')" -k2 -rn | head -8 | while IFS="$(printf '\\t')" read -r k t s p; do
  printf '@@S\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$k" "\${t%.*}" "$s" "$p" "$(tail -c ${TAIL_BYTES} "$p" | base64 | tr -d '\\n')"
done
echo @@END
`;
}

/** Windows scan, PowerShell 5.1, passed as -EncodedCommand. */
export const WINDOWS_SCRIPT = `$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$os = Get-CimInstance Win32_OperatingSystem
"@@H\`t$env:COMPUTERNAME\`t$($os.Caption)\`t$([int]((Get-Date) - $os.LastBootUpTime).TotalSeconds)\`t$([math]::Round($os.TotalVisibleMemorySize/1024))\`t$([math]::Round($os.FreePhysicalMemory/1024))"
$re = '(?i)${PROC_RE}'
$epoch = [datetime]'1970-01-01Z'
foreach ($p in Get-CimInstance Win32_Process) {
  $cl = [string]$p.CommandLine
  if (("$($p.Name) $cl") -notmatch $re) { continue }
  if ($cl.Length -gt 400) { $cl = $cl.Substring(0, 400) }
  $cl = $cl -replace "[\`t\`r\`n]", ' '
  $st = 0; if ($p.CreationDate) { $st = [long](($p.CreationDate.ToUniversalTime() - $epoch).TotalSeconds) }
  $cpu = [math]::Round(([double]$p.KernelModeTime + [double]$p.UserModeTime) / 1e7, 1)
  "@@P\`t$($p.ProcessId)\`t$($p.ParentProcessId)\`t$st\`t$([long]($p.WorkingSetSize/1024))\`t$cpu\`t$($p.Name)\`t$cl"
}
$since = (Get-Date).AddMinutes(-${SESSION_WINDOW_MIN})
$files = @()
$cp = Join-Path $env:USERPROFILE '.claude\\projects'
if (Test-Path $cp) { $files += Get-ChildItem $cp -Directory | ForEach-Object { Get-ChildItem $_.FullName -Filter *.jsonl -File } | Where-Object { $_.LastWriteTime -gt $since } | ForEach-Object { @{ k = 'claude'; f = $_ } } }
foreach ($d in 0, 1) {
  $dir = Join-Path $env:USERPROFILE ('.codex\\sessions\\' + (Get-Date).AddDays(-$d).ToString('yyyy\\\\MM\\\\dd'))
  if (Test-Path $dir) { $files += Get-ChildItem $dir -Filter *.jsonl -File | Where-Object { $_.LastWriteTime -gt $since } | ForEach-Object { @{ k = 'codex'; f = $_ } } }
}
$files | Sort-Object { $_.f.LastWriteTime } -Descending | Select-Object -First 8 | ForEach-Object {
  $f = $_.f
  $fs = [IO.File]::Open($f.FullName, 'Open', 'Read', 'ReadWrite')
  $n = [math]::Min($fs.Length, ${TAIL_BYTES})
  $null = $fs.Seek(-$n, 'End')
  $buf = New-Object byte[] $n
  $null = $fs.Read($buf, 0, $n)
  $fs.Close()
  "@@S\`t$($_.k)\`t$([long](($f.LastWriteTimeUtc - $epoch).TotalSeconds))\`t$($f.Length)\`t$($f.FullName)\`t$([Convert]::ToBase64String($buf))"
}
"@@END"
`;

export const encodePowerShell = (script) => Buffer.from(script, 'utf16le').toString('base64');

/* ---------------- parsing ---------------- */

/** `[DD-]HH:MM:SS` (ps `times` is plain seconds, but older ps prints `time`). */
const cpuSeconds = (v) => {
  if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
  const m = String(v).match(/^(?:(\d+)-)?(\d+):(\d+):(\d+)$/);
  return m ? (Number(m[1] || 0) * 86400 + Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4])) : 0;
};

/** Output of either scan script: { host, procs, sessions, complete }. */
export function parseScan(text, os) {
  const out = { host: null, procs: [], sessions: [], complete: false };
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (!line.startsWith('@@')) continue;
    const f = line.split('\t');
    if (f[0] === '@@H') {
      out.host = { name: f[1] || '', os: f[2] || '', uptimeSec: Number(f[3]) || null, memTotalMb: Number(f[4]) || null, memFreeMb: Number(f[5]) || null };
    } else if (f[0] === '@@P' && os === 'windows' && f.length >= 8) {
      out.procs.push({ pid: Number(f[1]), ppid: Number(f[2]), start: Number(f[3]) || null, rssKb: Number(f[4]) || 0, cpu: Number(f[5]) || 0, name: f[6], args: f.slice(7).join(' '), cwd: '' });
    } else if (f[0] === '@@P' && f.length >= 8) {
      const args = f[6];
      const argv0 = args.split(' ')[0] || '';
      out.procs.push({ pid: Number(f[1]), ppid: Number(f[2]), start: Number(f[3]) || null, rssKb: Number(f[4]) || 0, cpu: cpuSeconds(f[5]), name: argv0.split('/').pop(), args, cwd: f[7] || '' });
    } else if (f[0] === '@@S' && f.length >= 6) {
      let tail = '';
      try { tail = Buffer.from(f[5], 'base64').toString('utf8'); } catch { /* ignore */ }
      out.sessions.push({ kind: f[1], mtime: Number(f[2]) * 1000, size: Number(f[3]), path: f[4], tail });
    } else if (f[0] === '@@END') {
      out.complete = true;
    }
  }
  return out;
}

/* ---------------- what each process is ---------------- */

const base = (p) => String(p || '').replace(/^"|"$/g, '').split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');
const arg = (args, flag) => {
  const m = String(args).match(new RegExp(`(?:^|\\s)${flag}(?:=|\\s+)("([^"]*)"|(\\S+))`));
  return m ? (m[2] ?? m[3]) : '';
};

// Desktop apps and IDEs: one row per app, however many helper processes it runs.
const APPS = [
  [/^cursor$/, 'Cursor'], [/^windsurf$/, 'Windsurf'], [/^trae( cn)?$/, 'Trae'], [/^kiro$/, 'Kiro'],
  [/^chatgpt$/, 'ChatGPT 桌面版'], [/^antigravity( ide)?$/, 'Antigravity'], [/^lm ?studio$/, 'LM Studio'],
  [/^ollama( app)?$/, 'Ollama'], [/^copilot-runtime$/, 'GitHub Copilot（VS Code）'],
];
// Helper processes of a tool listed elsewhere: never their own row.
const HELPERS = /^(codex-code-mode-host|codex-windows-sandbox-service|codex-chrome-native-host|extension-host|codexconsoleguard|codex-command-runner)$/;

/**
 * What a process is, or null: { tool, kind: 'cli'|'app'|'service', label, mode, session, name,
 * model }. `name` is the executable name as the scan saw it.
 */
export function classify(p) {
  const exe = base(p.name);
  const args = String(p.args || '');
  const lower = args.toLowerCase();
  if (HELPERS.test(exe)) return null;
  for (const [re, label] of APPS) {
    if (re.test(exe)) return { tool: label, kind: 'app', label };
  }
  if (exe === 'agy') return { tool: 'Antigravity', kind: 'app', label: 'Antigravity' };
  const script = (lower.match(/(?:^|\s)"?(\S*?(?:@anthropic-ai[\\/]claude-code|@openai[\\/]codex|@google[\\/]gemini-cli|@qwen-code[\\/]qwen-code|@github[\\/]copilot|opencode-ai)[^\s"]*)/) || [])[1] || '';
  const isNode = /^(node|bun|deno)$/.test(exe);
  // Claude Code (native binary, or the npm package run by node).
  if (exe === 'claude' || (isNode && script.includes('claude-code'))) {
    if (/(?:^|\s)(daemon\s+run|--bg-pty-host|auth\s+(login|logout|status)|mcp\s+serve|update|doctor|--version|-v)(\s|$)/.test(lower)) return null;
    if (/anthropicclaude|windowsapps[\\/]claude|claude\.app[\\/]/.test(lower)) return { tool: 'Claude 桌面版', kind: 'app', label: 'Claude 桌面版' };
    const print = /(?:^|\s)(-p|--print)(\s|$)/.test(args);
    const resume = arg(args, '--resume') || arg(args, '-r');
    const session = arg(args, '--session-id') || (resume.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) || [])[1] || '';
    return {
      tool: 'Claude Code', kind: 'cli', label: 'Claude Code', mode: print ? '非交互' : (/--agent\s/.test(args) ? '子代理' : '交互'),
      session: session.toLowerCase(), name: arg(args, '-n') || arg(args, '--name'), model: arg(args, '--model'),
    };
  }
  if (exe === 'codex' || (isNode && script.includes('openai'))) {
    if (/app-server\s+daemon|(?:^|\s)(login|logout|--version)(\s|$)/.test(lower)) return null;
    if (/app-server/.test(lower)) {
      const where = /\.vscode[\\/]extensions/.test(lower) ? 'VS Code 扩展' : /windowsapps|codex\.app/.test(lower) ? '桌面版' : '后台服务';
      return { tool: `Codex ${where}`, kind: 'service', label: `Codex ${where}` };
    }
    const exec = /(?:^|\s)exec(\s|$)/.test(lower);
    return { tool: 'Codex', kind: 'cli', label: 'Codex', mode: exec ? '非交互' : '交互', model: arg(args, '-m') || arg(args, '--model') };
  }
  if (exe === 'gemini' || (isNode && script.includes('gemini-cli'))) return { tool: 'Gemini CLI', kind: 'cli', label: 'Gemini CLI', model: arg(args, '-m') || arg(args, '--model') };
  if (exe === 'qwen' || (isNode && script.includes('qwen-code'))) return { tool: 'Qwen Code', kind: 'cli', label: 'Qwen Code' };
  if (exe === 'opencode' || (isNode && script.includes('opencode'))) return { tool: 'OpenCode', kind: 'cli', label: 'OpenCode' };
  if (exe === 'copilot' || (isNode && script.includes('copilot'))) return { tool: 'Copilot CLI', kind: 'cli', label: 'Copilot CLI' };
  if (exe === 'aider' || (/^python[\d.]*$/.test(exe) && /(?:^|[\s\\/])aider(\s|$)/.test(lower.split(/\s+/).slice(0, 3).join(' ')))) return { tool: 'Aider', kind: 'cli', label: 'Aider' };
  if (exe === 'goose') return { tool: 'Goose', kind: 'cli', label: 'Goose' };
  return null;
}

/* ---------------- what each session is doing ---------------- */

const SECRET_RES = [
  /\b(sk-(?:ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g,
  /\b((?:pass(?:word|wd)?|token|secret|api[_-]?key|authorization)\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi,
  /(-----BEGIN [A-Z ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
];

/** Masks things that look like credentials, collapses whitespace and shortens. */
export function redact(text, max = 160) {
  let t = String(text ?? '');
  t = t.replace(SECRET_RES[2], '$1 …');
  t = t.replace(SECRET_RES[0], '••••');
  t = t.replace(SECRET_RES[1], '$1••••');
  t = t.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

const isMetaText = (t) => /^\s*<(system-reminder|command-|local-command|task-notification|user-prompt-submit-hook|environment_context|user_instructions|bash-|teammate|session-)/i.test(t) || /^\s*\[Request interrupted/.test(t) || /^Caveat: /.test(t);

const toolBrief = (name, input) => {
  const i = input && typeof input === 'object' ? input : {};
  const v = i.description || i.command || i.cmd || i.file_path || i.path || i.pattern || i.url || i.query || i.prompt || i.skill || '';
  return redact(`${name}${v ? `：${Array.isArray(v) ? v.join(' ') : v}` : ''}`, 120);
};

/** Last state of a Claude Code transcript from its tail. */
export function claudeSession(tail) {
  const r = { cwd: '', prompt: '', action: '', reply: '', waiting: false, at: null, title: '', id: '' };
  const lines = String(tail).split('\n');
  lines.shift(); // probably cut in the middle
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;
    if (e.sessionId) r.id = e.sessionId;
    if (e.type === 'last-prompt' && e.lastPrompt) r.lastPrompt = e.lastPrompt;
    if ((e.type === 'summary' || e.type === 'ai-title' || e.type === 'custom-title') && (e.summary || e.title || e.customTitle)) r.title = e.summary || e.title || e.customTitle;
    if (e.cwd) r.cwd = e.cwd;
    if (e.timestamp) r.at = e.timestamp;
    if (e.isSidechain) continue;
    const c = e.message?.content;
    if (e.type === 'user' && !e.isMeta) {
      const text = typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => b?.type === 'text').map((b) => b.text).join(' ') : '';
      if (text && !isMetaText(text)) { r.prompt = text; r.action = ''; r.reply = ''; r.waiting = false; }
      else if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) r.waiting = false;
    } else if (e.type === 'assistant' && Array.isArray(c)) {
      for (const b of c) {
        if (b?.type === 'tool_use') r.action = toolBrief(b.name, b.input);
        else if (b?.type === 'text' && b.text?.trim()) r.reply = b.text;
      }
      r.waiting = e.message?.stop_reason === 'end_turn';
    }
  }
  if (!r.prompt && r.lastPrompt) r.prompt = r.lastPrompt;
  return { id: r.id, cwd: r.cwd, title: redact(r.title, 80), prompt: redact(r.prompt), action: r.action, reply: redact(r.reply, 140), idle: r.waiting, at: r.at };
}

/** Last state of a Codex rollout file from its tail. */
export function codexSession(tail) {
  const r = { id: '', cwd: '', prompt: '', action: '', reply: '', idle: false, at: null, model: '' };
  const lines = String(tail).split('\n');
  lines.shift();
  for (const line of lines) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    const p = e?.payload;
    if (!p || typeof p !== 'object') continue;
    if (e.timestamp) r.at = e.timestamp;
    if (p.session_id || p.thread_id) r.id = p.session_id || p.thread_id;
    if (p.cwd) r.cwd = p.cwd;
    if (e.type === 'turn_context' && p.model) r.model = p.model;
    if (e.type === 'event_msg') {
      if (p.type === 'user_message' && p.message && !isMetaText(p.message)) { r.prompt = p.message; r.action = ''; r.reply = ''; r.idle = false; }
      else if (p.type === 'task_started') r.idle = false;
      else if (p.type === 'task_complete') { r.idle = true; if (p.last_agent_message) r.reply = p.last_agent_message; }
      else if (p.type === 'agent_message' && p.message) r.reply = p.message;
      else if (p.type === 'exec_command_begin') r.action = toolBrief('shell', { command: Array.isArray(p.command) ? p.command.join(' ') : p.command });
    } else if (e.type === 'response_item') {
      if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
        let input = p.arguments ?? p.input ?? p.action;
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { input = { command: input }; } }
        r.action = toolBrief(p.name || 'shell', input);
      } else if (p.type === 'message' && p.role === 'user' && !r.prompt) {
        const text = (p.content || []).filter((b) => b?.type === 'input_text').map((b) => b.text).join(' ');
        if (text && !isMetaText(text)) r.prompt = text;
      }
    }
  }
  return { id: r.id, cwd: r.cwd, title: '', prompt: redact(r.prompt), action: r.action, reply: redact(r.reply, 140), idle: r.idle, at: r.at, model: r.model };
}

/** A Claude Code project folder name back to a readable path (lossy: `-` stands for / \ : .). */
const projectOfPath = (p) => {
  const parts = String(p).split(/[\\/]/);
  return parts.length > 1 ? parts[parts.length - 2] : '';
};
const sessionIdOfPath = (p) => (String(p).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i) || [])[1]?.toLowerCase() || '';

/* ---------------- one machine's picture ---------------- */

/**
 * Turns one scan into rows: AI tools at work (with their sessions where they can be matched),
 * apps (grouped), and recent sessions that no running process could be matched to.
 * `prev` maps `pid:start` to the previous { cpu, at } to tell busy from idle.
 */
export function summarize(scan, { now = Date.now(), prev = new Map(), localRuns = [], selfPid = null } = {}) {
  const procs = scan.procs.map((p) => ({ ...p, c: classify(p) }));
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const cpuNext = new Map();
  const sessions = scan.sessions.map((s) => {
    const parsed = s.kind === 'codex' ? codexSession(s.tail) : claudeSession(s.tail);
    const id = (parsed.id || sessionIdOfPath(s.path)).toLowerCase();
    return { ...parsed, id, key: id || s.path, kind: s.kind, mtime: s.mtime, project: s.kind === 'claude' ? projectOfPath(s.path) : '' };
  });
  // Newest file per session id (a resumed session can appear twice).
  const sessionById = new Map();
  for (const s of sessions.sort((a, b) => b.mtime - a.mtime)) if (!sessionById.has(s.key)) sessionById.set(s.key, s);
  const usedSessions = new Set();
  const runByPid = new Map(localRuns.map((r) => [r.pid, r]));

  const tools = [];
  const apps = new Map();
  for (const p of procs) {
    if (!p.c) continue;
    const key = `${p.pid}:${p.start}`;
    cpuNext.set(key, { cpu: p.cpu, at: now });
    if (p.c.kind === 'app' || p.c.kind === 'service') {
      const a = apps.get(p.c.label) || { tool: p.c.label, kind: p.c.kind, count: 0, rssKb: 0, start: null, cpuRate: 0 };
      a.count += 1;
      a.rssKb += p.rssKb;
      if (p.start && (!a.start || p.start < a.start)) a.start = p.start;
      const before = prev.get(key);
      if (before && now > before.at) a.cpuRate += Math.max(0, p.cpu - before.cpu) / ((now - before.at) / 1000);
      apps.set(p.c.label, a);
      continue;
    }
    // A wrapper's child (node → codex.exe) or a tool's own sub-process is part of its parent's row.
    let up = byPid.get(p.ppid);
    let nested = false;
    for (let i = 0; up && i < 6; i += 1) {
      if (up.c?.tool === p.c.tool && up.c.kind === 'cli' && !(p.c.tool === 'Claude Code' && p.c.session && up.c.session !== p.c.session)) { nested = true; break; }
      up = byPid.get(up.ppid);
    }
    if (nested) {
      // Count the child's CPU and memory in its top-level row.
      let top = byPid.get(p.ppid);
      while (top && byPid.get(top.ppid)?.c?.tool === p.c.tool) top = byPid.get(top.ppid);
      if (top) { top.extraRss = (top.extraRss || 0) + p.rssKb; top.extraCpu = (top.extraCpu || 0) + p.cpu; top.extraKeys = [...(top.extraKeys || []), key]; }
      continue;
    }
    tools.push(p);
  }

  const rows = tools.map((p) => {
    const cpuTotal = p.cpu + (p.extraCpu || 0);
    const keys = [`${p.pid}:${p.start}`, ...(p.extraKeys || [])];
    let cpuRate = null;
    const before = keys.map((k) => prev.get(k)).filter(Boolean);
    if (before.length) {
      const prevCpu = before.reduce((a, b) => a + b.cpu, 0);
      const dt = (now - before[0].at) / 1000;
      if (dt > 0) cpuRate = Math.max(0, cpuTotal - prevCpu) / dt;
    }
    let session = p.c.session ? sessionById.get(p.c.session) : null;
    // Linux: match by working directory when the command line names no session.
    if (!session && p.cwd) {
      session = [...sessionById.values()].find((s) => !usedSessions.has(s.key) && s.cwd === p.cwd && (s.kind === 'codex') === (p.c.tool === 'Codex'));
    }
    if (session) usedSessions.add(session.key);
    const run = runByPid.get(p.pid) || (selfPid && p.ppid === selfPid ? {} : null);
    const recent = session && now - session.mtime < WORKING_MS;
    const busyCpu = cpuRate !== null && cpuRate > 0.03;
    const state = (session && !session.idle && recent) || busyCpu ? 'working' : (cpuRate === null && !session ? 'unknown' : 'idle');
    return {
      tool: p.c.tool, kind: 'cli', mode: p.c.mode || '', name: p.c.name || '', model: p.c.model || session?.model || '',
      pid: p.pid, start: p.start ? new Date(p.start * 1000).toISOString() : null,
      memMb: Math.round((p.rssKb + (p.extraRss || 0)) / 1024), cpuPct: cpuRate === null ? null : Math.round(cpuRate * 100),
      cwd: session?.cwd || p.cwd || '', state,
      via: run ? `MambaBot 网页${run.title ? `：${redact(run.title, 40)}` : ''}` : '',
      session: session ? sessionView(session) : null,
    };
  });
  rows.sort((a, b) => (a.state === b.state ? (b.session?.mtime || 0) - (a.session?.mtime || 0) : a.state === 'working' ? -1 : b.state === 'working' ? 1 : 0));

  const appRows = [...apps.values()].map((a) => ({
    tool: a.tool, kind: a.kind, count: a.count, memMb: Math.round(a.rssKb / 1024),
    start: a.start ? new Date(a.start * 1000).toISOString() : null,
    cpuPct: prev.size ? Math.round(a.cpuRate * 100) : null,
    state: prev.size ? (a.cpuRate > 0.05 ? 'working' : 'idle') : 'unknown',
  })).sort((a, b) => b.memMb - a.memMb);

  const others = [...sessionById.values()].filter((s) => !usedSessions.has(s.key)).map((s) => ({
    ...sessionView(s), state: !s.idle && now - s.mtime < WORKING_MS ? 'working' : 'idle',
  }));
  return { tools: rows, apps: appRows, sessions: others, cpu: cpuNext };
}

const sessionView = (s) => ({
  kind: s.kind === 'codex' ? 'Codex' : 'Claude Code', id: s.id ? s.id.slice(0, 8) : '', cwd: s.cwd || '', project: s.project || '',
  title: s.title || '', prompt: s.prompt, action: s.action, reply: s.reply, idle: s.idle,
  updatedAt: new Date(s.mtime).toISOString(), mtime: s.mtime, model: s.model || '',
});

/* ---------------- the monitor ---------------- */

export const parseList = (v, fallback = []) => (v === undefined || v === null ? fallback : String(v).split(/[\s,]+/).filter(Boolean));

export class Monitor {
  /**
   * @param opts.localRuns () => [{ pid, title }] of this server's own replies (labelled as such)
   */
  constructor(cfg, log = console, { localRuns = () => [] } = {}) {
    this.cfg = cfg;
    this.log = log;
    this.localRuns = localRuns;
    this.enabled = cfg.monitorEnabled !== false;
    this.intervalMs = Math.max(30, Number(cfg.monitorIntervalSec) || 120) * 1000;
    this.exclude = new Set((cfg.monitorExclude ?? []).map((a) => String(a).toLowerCase()));
    this.only = cfg.monitorHosts?.length ? new Set(cfg.monitorHosts.map((a) => String(a).toLowerCase())) : null;
    this.sshBin = cfg.monitorSshBin || 'ssh';
    this.sshPrefixArgs = cfg.monitorSshPrefixArgs || [];
    this.bashBin = cfg.monitorBashBin || 'bash';
    this.sshConfigPath = cfg.sshConfigPath || join(homedir(), '.ssh', 'config');
    // Short on purpose: a socket path (plus ssh's temporary suffix) must fit in 108 bytes.
    this.ctlDir = cfg.monitorCtlDir || join(tmpdir(), `aw-mon-${process.getuid?.() ?? 'u'}`);
    this.ctlReady = null;
    this.localScript = linuxScript({
      claudeDirs: [...new Set([cfg.claudeProjectsDir || '$HOME/.claude/projects', ...(cfg.claudeAccounts || []).map((a) => a.dir && join(a.dir, 'projects')).filter(Boolean)])],
      codexHomes: [...new Set(['$HOME/.codex', cfg.codexHome, ...(cfg.codexAccounts || []).map((a) => a.dir)].filter(Boolean))],
    });
    this.remoteLinux = linuxScript();
    this.winEncoded = encodePowerShell(WINDOWS_SCRIPT);
    this.state = new Map(); // id → { at, online, error, os, data, cpu, scanning, nextAt }
    this.targets = null;
    this.targetsAt = 0;
    this.lastView = 0;
    this.lastForce = 0;
    this.timer = null;
    this.running = 0;
    this.hiddenFile = cfg.dataDir ? join(cfg.dataDir, 'monitor.json') : null;
    this.hidden = null; // Set of lower-case aliases, loaded on first use
  }

  async loadHidden() {
    if (this.hidden) return this.hidden;
    const data = this.hiddenFile ? await readJson(this.hiddenFile, {}) : {};
    this.hidden = new Set((Array.isArray(data.hidden) ? data.hidden : []).map((a) => String(a).toLowerCase()).filter((a) => ALIAS_RE.test(a)));
    return this.hidden;
  }

  /** Hides a computer (every alias that leads to it) from the panel, or shows it again. */
  async setHidden(id, hidden) {
    if (!ALIAS_RE.test(id)) throw Object.assign(new Error('设备名称不正确'), { status: 400 });
    await this.loadHidden();
    const { machines, hidden: was } = await this.resolveTargets(true);
    const group = [...machines, ...was].find((m) => m.aliases.some((a) => a.toLowerCase() === id.toLowerCase()));
    if (!group) throw Object.assign(new Error('~/.ssh/config 里没有这台设备'), { status: 404 });
    for (const a of group.aliases) {
      if (hidden) this.hidden.add(a.toLowerCase());
      else this.hidden.delete(a.toLowerCase());
    }
    if (this.hiddenFile) await writeJsonAtomic(this.hiddenFile, { hidden: [...this.hidden].sort() });
    if (hidden) this.state.delete(group.id);
    await this.resolveTargets(true);
    if (!hidden) this.tick().catch((err) => this.log.warn('设备监控扫描失败', err));
    return true;
  }

  /** Runs a program; resolves { code, stdout, stderr, timedOut }. */
  exec(bin, args, input = null, timeoutMs = SCAN_TIMEOUT_MS) {
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(bin, args, { stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'], env: { ...process.env, LC_ALL: 'C.UTF-8' } });
      } catch (err) {
        resolve({ code: -1, stdout: '', stderr: err.message });
        return;
      }
      let stdout = '';
      let stderr = '';
      let done = false;
      const finish = (code, timedOut = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      };
      const timer = setTimeout(() => { child.kill('SIGKILL'); finish(-1, true); }, timeoutMs);
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (c) => { if (stdout.length < MAX_OUTPUT) stdout += c; });
      child.stderr.on('data', (c) => { if (stderr.length < 16384) stderr += c; });
      child.on('error', (err) => { stderr += err.message; finish(-1); });
      child.on('close', (code) => finish(code));
      if (input !== null) {
        child.stdin.on('error', () => {});
        child.stdin.end(input);
      }
    });
  }

  sshArgs(alias, extra = []) {
    return [
      ...this.sshPrefixArgs, '-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2',
      ...(this.useCtl ? ['-o', 'ControlMaster=auto', '-o', `ControlPath=${join(this.ctlDir, '%C')}`, '-o', 'ControlPersist=300'] : []),
      ...extra, '--', alias,
    ];
  }

  /**
   * Hosts of ~/.ssh/config grouped by where they lead (`ssh -G`), so two aliases of one computer
   * are one machine and an alias of an excluded computer is excluded too.
   */
  async resolveTargets(force = false) {
    if (this.targets && !force && Date.now() - this.targetsAt < RESOLVE_TTL_MS) return this.targets;
    const hiddenSet = await this.loadHidden();
    let aliases = [];
    try { aliases = await readSshHosts(this.sshConfigPath); } catch { aliases = []; }
    const endpoint = async (alias) => {
      const res = await this.exec(this.sshBin, [...this.sshPrefixArgs, '-G', '--', alias], null, 5000);
      const get = (k) => (res.stdout.match(new RegExp(`^${k} (.+)$`, 'm')) || [])[1]?.trim() || '';
      return res.code === 0 ? `${get('user')}@${get('hostname')}:${get('port')}` : `?${alias}`;
    };
    const groups = new Map();
    for (const alias of aliases) {
      const ep = await endpoint(alias);
      const g = groups.get(ep) || { id: alias, aliases: [], endpoint: ep };
      g.aliases.push(alias);
      groups.set(ep, g);
    }
    const machines = [];
    const excluded = [];
    const hidden = [];
    for (const g of groups.values()) {
      const hit = g.aliases.find((a) => this.exclude.has(a.toLowerCase()));
      if (hit) excluded.push({ id: hit, aliases: g.aliases, reason: 'exclude' });
      else if (this.only && !g.aliases.some((a) => this.only.has(a.toLowerCase()))) continue;
      else if (g.aliases.some((a) => hiddenSet.has(a.toLowerCase()))) hidden.push({ id: g.id, aliases: g.aliases });
      else machines.push({ id: g.id, aliases: g.aliases });
    }
    this.targets = { machines, excluded, hidden };
    this.targetsAt = Date.now();
    return this.targets;
  }

  async scanLocal() {
    const res = await this.exec(this.bashBin, ['-s'], this.localScript);
    return { res, os: 'linux' };
  }

  /** The ControlMaster directory: ours, private, not a link. Without it, no connection reuse. */
  ensureCtlDir() {
    this.ctlReady ||= (async () => {
      await mkdir(this.ctlDir, { recursive: true, mode: 0o700 }).catch(() => {});
      const st = await lstat(this.ctlDir).catch(() => null);
      const uid = process.getuid?.();
      return Boolean(st?.isDirectory() && !st.isSymbolicLink() && (uid === undefined || (st.uid === uid && (st.mode & 0o077) === 0)));
    })();
    return this.ctlReady;
  }

  async scanRemote(id, st) {
    this.useCtl = await this.ensureCtlDir();
    if (!ALIAS_RE.test(id) || this.exclude.has(id.toLowerCase()) || !this.targets?.machines.some((m) => m.id === id)) throw new Error('不在监控范围内');
    if (!st.os) {
      // `uname` answers on Linux/macOS; Windows PowerShell or cmd do not know it.
      const probe = await this.exec(this.sshBin, [...this.sshArgs(id), 'uname -s'], null, 25000);
      if (probe.code === 255 || probe.timedOut || probe.code === -1) return { res: probe, os: null };
      st.os = /^(Linux|Darwin|FreeBSD)/m.test(probe.stdout) ? 'linux' : 'windows';
    }
    if (st.os === 'windows') {
      return { res: await this.exec(this.sshBin, [...this.sshArgs(id, ['-n']), `powershell -NoProfile -NonInteractive -EncodedCommand ${this.winEncoded}`]), os: 'windows' };
    }
    return { res: await this.exec(this.sshBin, [...this.sshArgs(id), 'bash -s'], this.remoteLinux), os: 'linux' };
  }

  async scan(id) {
    const st = this.state.get(id) || { cpu: new Map() };
    this.state.set(id, st);
    if (st.scanning) return;
    st.scanning = true;
    this.running += 1;
    const started = Date.now();
    try {
      const { res, os } = id === LOCAL_ID ? await this.scanLocal() : await this.scanRemote(id, st);
      const scan = parseScan(res.stdout, os);
      if (!scan.complete && !scan.host) {
        const first = (res.stderr || '').split('\n').map((s) => s.trim()).find((s) => s && !/post-quantum|store now|may need to be upgraded|openssh\.com\/pq|^Pseudo-terminal/i.test(s)) || '';
        const failure = id !== LOCAL_ID && sshFailure(res);
        st.online = failure ? false : null;
        st.error = failure?.detail || operationError(res) || (id === LOCAL_ID && first.slice(0, 200)) || `扫描失败（退出码 ${res.code}）`;
        if (res.code !== 255 && !res.timedOut) st.os = null; // maybe guessed the shell wrong
        st.nextAt = Date.now() + Math.max(this.intervalMs, OFFLINE_RETRY_MS);
      } else {
        const now = Date.now();
        const sum = summarize(scan, { now, prev: st.cpu, localRuns: id === LOCAL_ID ? this.localRuns() : [], selfPid: id === LOCAL_ID ? process.pid : null });
        const first = !st.scans;
        st.scans = (st.scans || 0) + 1;
        st.cpu = sum.cpu;
        st.online = true;
        st.error = scan.complete ? '' : '扫描输出不完整';
        st.data = { host: scan.host, tools: sum.tools, apps: sum.apps, sessions: sum.sessions, os };
        // A second look soon after the first tells busy from idle (CPU time between the two).
        st.nextAt = now + (first ? Math.min(this.intervalMs, 30000) : this.intervalMs);
      }
      st.at = Date.now();
      st.tookMs = st.at - started;
    } catch (err) {
      st.online = null;
      st.error = '设备扫描未完成';
      st.at = Date.now();
      st.nextAt = st.at + Math.max(this.intervalMs, OFFLINE_RETRY_MS);
    } finally {
      st.scanning = false;
      this.running -= 1;
    }
  }

  /** Starts the scans that are due, at most CONCURRENCY at a time. */
  async tick({ force = false } = {}) {
    if (!this.enabled) return;
    const { machines } = await this.resolveTargets();
    const ids = [LOCAL_ID, ...machines.map((m) => m.id)];
    const now = Date.now();
    const due = ids.filter((id) => {
      const st = this.state.get(id);
      return !st?.scanning && (force || !st || !st.nextAt || st.nextAt <= now);
    });
    const next = async () => {
      while (due.length) {
        if (this.running >= CONCURRENCY) return;
        await this.scan(due.shift());
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, next));
  }

  /** The page is open: keep scanning for a few minutes more. */
  touch() {
    this.lastView = Date.now();
    if (!this.enabled || this.timer) return;
    this.tick().catch((err) => this.log.warn('设备监控扫描失败', err));
    this.timer = setInterval(() => {
      if (Date.now() - this.lastView > VIEW_KEEPALIVE_MS) { this.stop(); return; }
      this.tick().catch((err) => this.log.warn('设备监控扫描失败', err));
    }, 15000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  /** Rescans everything now (at most every 20 s). */
  async refresh() {
    this.touch();
    if (Date.now() - this.lastForce < 20000) return false;
    this.lastForce = Date.now();
    await this.resolveTargets(true);
    this.tick({ force: true }).catch((err) => this.log.warn('设备监控扫描失败', err));
    return true;
  }

  machineView(id, aliases, local = false) {
    const st = this.state.get(id) || {};
    const d = st.data || {};
    return {
      id, local, aliases: local ? [] : aliases,
      label: local ? '云主机（本机）' : id,
      online: st.online ?? null, error: st.error || '', scanning: Boolean(st.scanning),
      checkedAt: st.at ? new Date(st.at).toISOString() : null, tookMs: st.tookMs || null,
      os: d.os || st.os || null,
      host: d.host || (local ? { name: hostname() } : null),
      tools: !st.online ? [] : (d.tools || []),
      apps: !st.online ? [] : (d.apps || []),
      sessions: !st.online ? [] : (d.sessions || []),
    };
  }

  async snapshot() {
    if (!this.enabled) return { enabled: false, intervalSec: this.intervalMs / 1000, machines: [], excluded: [], hidden: [] };
    const { machines, excluded, hidden } = await this.resolveTargets();
    const list = [this.machineView(LOCAL_ID, [], true), ...machines.map((m) => this.machineView(m.id, m.aliases))];
    // Online machines first, then by how much is going on.
    const weight = (m) => (m.local ? -1e6 : 0) + (m.online === true ? -1000 : m.online === null ? -500 : 0) - m.tools.length * 10 - m.sessions.length;
    list.sort((a, b) => weight(a) - weight(b));
    return {
      enabled: true, intervalSec: this.intervalMs / 1000, scanning: this.running > 0,
      machines: list,
      excluded: excluded.map((e) => ({ id: e.id, aliases: e.aliases })),
      hidden: hidden.map((e) => ({ id: e.id, aliases: e.aliases })),
    };
  }
}
