// Finding the browsers of a computer by what runs and listens there, not by what the command line says.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
import net from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { browsersIn, scanCommand } from '../src/browser-processes.js';
import { Tunnels } from '../src/takeover-tunnel.js';

const found = (text) => browsersIn(text).map((b) => [b.name, ...b.ports]);

// What the Windows script prints: the program and its two switches, then netstat, whose words
// follow the language of Windows.
const WINDOWS = `0 0 System Idle Process 
4 0 System 
900 700 sshd.exe 
5000 700 electron.exe --remote-debugging-port=0
5010 5000 electron.exe --type=gpu-process --remote-debugging-port=0
5020 5000 electron.exe --type=renderer --remote-debugging-port=0
6000 700 electron.exe 
6010 6000 electron.exe --type=renderer
7000 700 chrome.exe --remote-debugging-port=9222
7010 7000 chrome.exe --type=renderer
7500 700 msedge.exe 
7510 7500 msedge.exe --type=crashpad-handler
7520 7500 msedge.exe --type=utility
8000 700 node.exe 
@@sockets

Aktive Verbindungen

  Proto  Lokale Adresse         Remoteadresse          Status           PID
  TCP    0.0.0.0:22             0.0.0.0:0              ABHÖREN         900
  TCP    127.0.0.1:9222         0.0.0.0:0              ABHÖREN         7000
  TCP    127.0.0.1:9792         0.0.0.0:0              ABHÖREN         5000
  TCP    127.0.0.1:41480        0.0.0.0:0              ABHÖREN         5000
  TCP    127.0.0.1:41999        127.0.0.1:9792         HERGESTELLT     5000
  TCP    192.168.1.5:41500      0.0.0.0:0              ABHÖREN         5000
  TCP    127.0.0.1:9564         0.0.0.0:0              ABHÖREN         6000
  TCP    127.0.0.1:3000         0.0.0.0:0              ABHÖREN         8000
  TCP    [::1]:5001             [::]:0                 ABHÖREN         5000
`.replaceAll('\n', '\r\n');

test('Windows: port 0 and no switch at all are found by the ports the main process listens on', () => {
  assert.deepEqual(found(WINDOWS), [
    ['chrome', 9222], // the port that was named comes first, and once
    ['electron', 9792, 41480], // not the outgoing connection, nor what only the network card hears
    ['electron', 9564],
    ['msedge'], // seen, without a port
  ]);
});

test('Linux: ss tells the ports; other programs that listen are left alone', () => {
  assert.deepEqual(found(`      1       0 /sbin/init
    300       1 /usr/sbin/sshd -D
    400       1 /opt/waymark/electron /srv/waymark/app --remote-debugging-port=0 --lang=zh-CN
    410     400 /opt/waymark/electron --type=zygote --no-sandbox
    420     400 /proc/self/exe --type=utility --utility-sub-type=network
    430     410 /opt/waymark/electron --type=renderer
    500       1 /opt/google/chrome/chrome --remote-debugging-port=9333 --user-data-dir=/tmp/x
    510     500 /opt/google/chrome/chrome --type=gpu-process
    600       1 bash -c exec chrome --remote-debugging-port=9444
    700       1 kubectl patch --type=merge
    710     300 python3 tool.py --type=renderer
@@sockets
LISTEN 0      128          0.0.0.0:22         0.0.0.0:*    users:(("sshd",pid=300,fd=3))
LISTEN 0      10         127.0.0.1:36001      0.0.0.0:*    users:(("electron",pid=400,fd=44))
LISTEN 0      511                *:36002            *:*    users:(("electron",pid=400,fd=51),("electron",pid=410,fd=51))
LISTEN 0      10             [::1]:36003         [::]:*    users:(("electron",pid=400,fd=52))
0      5          127.0.0.1:36004      0.0.0.0:*    users:(("electron",pid=400,fd=53))
LISTEN 0      5          127.0.0.1:8000       0.0.0.0:*    users:(("bash",pid=600,fd=5))
`), [
    ['chrome', 9333], // named, though its socket is hidden from us
    ['bash', 9444], // a launcher: only the port it names
    ['electron', 36001, 36002, 36004], // some versions leave the state out
  ]);
});

test('macOS: lsof tells the ports', () => {
  assert.deepEqual(found(`  80     1 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=0
  81    80 /Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper --type=gpu-process
@@sockets
p80
f33
n127.0.0.1:50123
p99
f5
n*:7000
`), [['Google Chrome', 50123]]);
});

test('the scan finds itself among the processes and does not stop there', () => {
  assert.deepEqual(browsersIn(`  10     1 /opt/chrome/chrome
  11    10 /opt/chrome/chrome --type=renderer
  12     1 ${scanCommand('linux')}
@@sockets
LISTEN 0 5 127.0.0.1:50123 0.0.0.0:* users:(("chrome",pid=10,fd=3))
`), [{ pid: 10, name: 'chrome', ports: [50123] }]);
});

test('the commands are plain enough for whatever shell answers the SSH login', () => {
  assert.match(scanCommand('windows'), /^powershell -NoProfile -EncodedCommand [\w+/=]+$/);
  assert.ok(scanCommand('windows').length < 8000, 'cmd.exe takes 8191 characters');
  assert.match(scanCommand('linux'), /^sh -c '[^']+'$/);
});

for (const flag of [['--remote-debugging-port=0'], []]) {
  test(`a real process ${flag.length ? 'with port 0' : 'without the switch'}: found on this computer, its page offered once`, async (t) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/fake-browser.mjs', import.meta.url)), ...flag], { argv0: '/opt/fake/browser', stdio: ['pipe', 'pipe', 'inherit'] });
    t.after(() => child.stdin.end());
    const ports = JSON.parse(String((await once(child.stdout, 'data'))[0]));
    const tunnels = new Tunnels({ ssh: {} });
    const browser = (await tunnels.discover(null)).find((b) => b.pid === child.pid);
    assert.deepEqual(browser?.ports, [...ports].sort((a, b) => a - b));
    tunnels.discover = async () => [browser]; // nobody else's browser is asked in a test
    const reach = await tunnels.reach(null);
    assert.deepEqual(reach.doors.map((d) => d.port).sort(), ports.slice(0, 2).sort(), 'the port that is no debugging port is dropped');
    assert.deepEqual((await reach.pages()).map((p) => p.url), ['https://example.test/login']);
  });
}

/* ---------- another computer ---------- */

/** ssh as far as this needs it: `-L` forwards that end with the process, and one command's output. */
function fakeSsh(output, { delay = 0 } = {}) {
  const spawned = [];
  const spawnImpl = (bin, args) => {
    const child = new EventEmitter();
    const servers = [];
    const sockets = new Set();
    const listen = () => {
      for (const [i, a] of args.entries()) if (a === '-L') {
        const [, from, , to] = args[i + 1].split(':').map(Number);
        const server = net.createServer((s) => {
          const far = net.connect(to, '127.0.0.1');
          for (const x of [s, far]) { sockets.add(x); x.on('error', () => {}); }
          far.on('close', () => s.destroy());
          s.on('close', () => far.destroy());
          s.pipe(far).pipe(s);
        });
        server.listen(from, '127.0.0.1');
        servers.push(server);
      }
    };
    setTimeout(listen, delay);
    child.kill = () => { for (const s of servers) s.close(); for (const s of sockets) s.destroy(); child.emit('exit', 0); };
    spawned.push({ args, child });
    return child;
  };
  const execImpl = (bin, args, opts, done) => done(null, output);
  return { spawned, tunnels: new Tunnels({ ssh: { bin: 'ssh', prefixArgs: [], osOf: () => 'linux' }, spawnImpl, execImpl }) };
}
const serve = async (t, handler) => {
  const seen = [];
  const server = http.createServer((req, res) => { seen.push(req.url); handler(req, res); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return { port: server.address().port, seen };
};
const debug = (id, url = `https://example.test/${id}`) => (req, res) => res.end(JSON.stringify(
  req.url === '/json/version' ? { Browser: 'Chrome/156', webSocketDebuggerUrl: 'ws://x' } : [{ type: 'page', id, url, title: id }, { type: 'worker', id: 'w', url }],
));
const socket = (port, pid) => `LISTEN 0 10 127.0.0.1:${port} 0.0.0.0:* users:(("x",pid=${pid},fd=4))`;

test('another computer: one connection for all ports, only ports of browsers are asked, each page once', async (t) => {
  const [twin1, twin2, own, mute, stranger] = await Promise.all([debug('A'), debug('A'), debug('B'), () => {}, debug('C')].map((h) => serve(t, h)));
  const { tunnels, spawned } = fakeSsh(`10 1 /opt/electron
11 10 /opt/electron --type=renderer
20 1 /opt/chrome --remote-debugging-port=${own.port}
21 20 /opt/chrome --type=renderer
30 1 /usr/bin/node server.js
@@sockets
${socket(twin1.port, 10)}
${socket(twin2.port, 10)}
${socket(mute.port, 10)}
${socket(stranger.port, 30)}
`, { delay: 300 });
  const reach = await tunnels.reach('pc');
  t.after(() => reach.close());
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].args.filter((a) => a === '-L').length, 4);
  assert.deepEqual((await reach.pages()).map((p) => p.id).sort(), ['A', 'B']);
  assert.deepEqual(stranger.seen, [], 'a program that is no browser is not asked anything');
  assert.match(reach.describe(), new RegExp(`chrome（端口 ${own.port}）、electron（端口 \\d+、\\d+）`));
  // What became of a page: closed, open, or not to be known.
  const page = (await reach.pages()).find((p) => p.id === 'B');
  assert.equal(await reach.pageState(page.door, 'B'), 'open');
  assert.equal(await reach.pageState(page.door, 'gone'), 'closed');
  spawned[0].child.kill();
  assert.equal(await reach.pageState(page.door, 'B'), 'unknown', 'a broken connection says nothing about the page');
});

test('nothing found: which browsers were seen, and that a port can be given', async (t) => {
  const plain = await serve(t, (req, res) => { res.writeHead(404); res.end(); });
  const seen = fakeSsh(`10 1 /opt/chrome
11 10 /opt/chrome --type=renderer
20 1 /opt/electron
21 20 /opt/electron --type=renderer
@@sockets
${socket(plain.port, 20)}
`);
  await assert.rejects(seen.tunnels.reach('pc'), /「pc」上看到了 chrome、electron，都没有能用的调试端口。知道端口就用 port 指定/);
  const none = fakeSsh('10 1 /usr/bin/node x\n@@sockets\n');
  await assert.rejects(none.tunnels.reach('pc'), /「pc」上没有看到正在运行的浏览器。知道调试端口就用 port 指定/);
  assert.equal(none.spawned.length, 0, 'no connection for nothing');
});

test('a port that is named is used as it is, and a wrong one is said to be wrong', async (t) => {
  const own = await serve(t, debug('A'));
  const { tunnels } = fakeSsh('must not be asked');
  tunnels.discover = () => assert.fail('no search when the port is known');
  const reach = await tunnels.reach('pc', own.port);
  assert.deepEqual((await reach.pages()).map((p) => p.id), ['A']);
  reach.close();
  const free = net.createServer().listen(0, '127.0.0.1');
  await once(free, 'listening');
  const { port } = free.address();
  await new Promise((r) => { free.close(r); });
  await assert.rejects(tunnels.reach('pc', port), new RegExp(`「pc」的 ${port} 端口上没有开着调试的浏览器`));
});
