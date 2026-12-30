// A process that looks like a Chromium main process from outside: it starts a child of its own
// program with `--type=renderer`, and listens on loopback ports without naming them. Two show the
// same page, a third is something else, as in Waymark's desktop windows. Prints the ports as JSON.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

if (process.argv.includes('--type=renderer')) {
  process.stdin.resume();
  process.stdin.on('end', () => process.exit(0));
} else {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--type=renderer'], { argv0: process.argv0, stdio: ['pipe', 'ignore', 'ignore'] });
  const devtools = (req, res) => {
    res.end(JSON.stringify(req.url === '/json/version' ? { Browser: 'Chrome/156', webSocketDebuggerUrl: `ws://${req.headers.host}/devtools/browser/x` }
      : [{ type: 'page', id: 'T1', url: 'https://example.test/login', title: 'Sign in' }]));
  };
  const other = (req, res) => { res.writeHead(404); res.end(); };
  const ports = [];
  for (const handler of [devtools, devtools, other]) {
    const server = http.createServer(handler);
    await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
    ports.push(server.address().port);
  }
  console.log(JSON.stringify(ports));
  process.stdin.resume();
  process.stdin.on('end', () => { child.stdin.end(); process.exit(0); });
}
