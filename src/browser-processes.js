// Which Chromium browsers run on a computer and which loopback ports each of them listens on, read
// from its processes and its sockets. The command line alone does not say: with
// `--remote-debugging-port=0`, or a switch set in code (Electron), the port is nowhere on it.
// Whether a port is for debugging is asked later, and only of ports found here (takeover-tunnel.js).

const SOCKETS = '@@sockets';
/** What Chromium starts for itself. Only the process that started them can own a debugging port. */
const CHILD = new Set(['renderer', 'gpu-process', 'utility', 'zygote']);
const MAX_PORTS = 40;

// One line per process, `<pid> <parent> <program> [switches]`, then the listening sockets.
const UNIX = `ps -A -ww -o pid= -o ppid= -o args=; echo ${SOCKETS}; ss -ltnpH 2>/dev/null || lsof -nP -iTCP -sTCP:LISTEN -Fpn 2>/dev/null; true`;
// Only the two switches leave the computer, not whole command lines. netstat because the cmdlet for
// the same (Get-NetTCPConnection) takes seconds.
const WINDOWS = [
  'try { [Console]::OutputEncoding = [Text.Encoding]::UTF8 } catch {}',
  'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine | ForEach-Object {',
  '$s = [regex]::Matches([string]$_.CommandLine, \'--(type=[\\w-]+|remote-debugging-port=\\d+)\') | ForEach-Object { $_.Value }',
  '"$($_.ProcessId) $($_.ParentProcessId) $($_.Name) $s" }',
  `'${SOCKETS}'`,
  'netstat -ano -p TCP',
].join('\n');

/** The command that lists both on a computer reached over SSH. */
export const scanCommand = (os) => (os === 'windows'
  ? `powershell -NoProfile -EncodedCommand ${Buffer.from(WINDOWS, 'utf16le').toString('base64')}`
  : `sh -c '${UNIX}'`);
/** The same for this computer, as a program and its arguments. */
export const localScan = (platform = process.platform) => (platform === 'win32'
  ? ['powershell', ['-NoProfile', '-EncodedCommand', Buffer.from(WINDOWS, 'utf16le').toString('base64')]]
  : ['sh', ['-c', UNIX]]);

/** What people call the program: chrome for `/opt/google/chrome/chrome …` and `chrome.exe …`, Google Chrome for `/…/Google Chrome.app/…`. */
function programOf(args) {
  const app = /\/([^/]+)\.app\//.exec(args);
  if (app) return app[1];
  return /^(.+?)\.exe(?:\s|$)/i.exec(args)?.[1] || args.split(/\s/, 1)[0].split('/').at(-1);
}

function processesIn(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    out.push({
      pid: Number(m[1]), parent: Number(m[2]), name: programOf(m[3]),
      type: /\s--type=([\w-]+)/.exec(m[3])?.[1] || '', flag: Number(/\s--remote-debugging-port=(\d{1,5})\b/.exec(m[3])?.[1] || 0),
    });
  }
  return out;
}

// 127.0.0.1 is where the forward ends, so a socket on IPv6 or on one network card only is no use.
const reachable = (address) => address === '*' || address === '0.0.0.0' || address === '[::]' || address.startsWith('127.');

/** pid → the ports it listens on, from `ss -ltnp`, `lsof -Fpn` or `netstat -ano`. */
function listenersIn(text) {
  const ports = new Map();
  const add = (pid, at) => {
    const [, address, port] = /^(.*):(\d+)$/.exec(at) || [];
    if (!port || !reachable(address)) return;
    if (!ports.has(pid)) ports.set(pid, []);
    ports.get(pid).push(Number(port));
  };
  let owner = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    // A listening socket has no other end; its state is a word in the language of the system.
    const netstat = /^TCP\s+(\S+)\s+\S+:0\s+\S+\s+(\d+)$/.exec(line);
    const ss = /^(?:LISTEN\s+)?\d+\s+\d+\s+(\S+:\d+)\s/.exec(line);
    if (netstat) add(Number(netstat[2]), netstat[1]);
    else if (ss) for (const m of line.matchAll(/\bpid=(\d+)/g)) add(Number(m[1]), ss[1]);
    else if (/^p\d+$/.test(line)) owner = Number(line.slice(1));
    else if (owner && line.startsWith('n')) add(owner, line.slice(1));
  }
  return ports;
}

/**
 * @returns [{ pid, name, ports }]: every browser (its main process), the port its command line names
 * first. Ports of other programs are left out, so that nothing else is ever asked anything.
 */
export function browsersIn(text) {
  // On a line of its own: the list of processes holds this very command, with the word in it.
  const [head, tail = ''] = String(text).split(new RegExp(`^${SOCKETS}\\r?$`, 'm'));
  const processes = processesIn(head);
  const listeners = listenersIn(tail);
  const started = new Map(); // parent → names of the Chromium children it has
  for (const p of processes) if (CHILD.has(p.type)) started.set(p.parent, [...(started.get(p.parent) || []), p.name]);
  // `exe` is Chromium on Linux starting itself again as /proc/self/exe.
  const runs = (p) => (started.get(p.pid) || []).some((child) => child === p.name || child === 'exe');
  let left = MAX_PORTS;
  return processes.filter((p) => !p.type && p.pid && (p.flag || runs(p)))
    .sort((a, b) => Boolean(b.flag) - Boolean(a.flag))
    .map((p) => {
      const own = runs(p) ? (listeners.get(p.pid) || []).sort((a, b) => a - b) : [];
      const ports = [...new Set([...(p.flag && p.flag < 65536 ? [p.flag] : []), ...own])].slice(0, left);
      left -= ports.length;
      return { pid: p.pid, name: p.name, ports };
    });
}
