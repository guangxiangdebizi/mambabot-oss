import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { endedByRestart } from '../scripts/running.mjs';
import { makeDirs } from './helpers.js';

test('a deploy waits only for replies that a restart would end', async () => {
  const dirs = await makeDirs();
  const dir = join(dirs.dataDir, 'conversations');
  await mkdir(dir, { recursive: true });
  const put = (id, status, live) => writeFile(join(dir, `${id}.json`), JSON.stringify({ id, messages: [{ id: `${id}-m`, status }], ...(live ? { live: { messageId: `${id}-m` } } : {}) }));
  try {
    await Promise.all([put('a', 'done'), put('b', 'running', true), put('c', 'running'), put('d', 'stopping')]);
    assert.deepEqual(endedByRestart(dirs.dataDir).sort(), ['c', 'd']);
  } finally {
    await dirs.cleanup();
  }
});

test('a test that was only late gets a second run of its own; a broken one still stops the release', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  try {
    await mkdir(join(dirs.root, 'test'));
    const put = (name, body) => writeFile(join(dirs.root, 'test', `${name}.test.js`), `const { test } = require('node:test'); const { existsSync, writeFileSync } = require('node:fs'); test('${name}', () => { ${body} });`);
    const gate = () => spawnSync('bash', [fileURLToPath(new URL('../scripts/test-gate.sh', import.meta.url)), dirs.root, process.execPath], { encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: dirs.root } });
    await put('fine', '');
    assert.deepEqual([gate().status, gate().stdout], [0, '']);
    await put('late', "if (!existsSync('ran')) { writeFileSync('ran', ''); throw new Error('late'); }");
    const late = gate();
    assert.equal(late.status, 0, late.stderr);
    assert.match(late.stdout, /单独重跑 test\/late\.test\.js/);
    assert.doesNotMatch(late.stdout, /fine/);
    await put('broken', "throw new Error('broken');");
    const broken = gate();
    assert.equal(broken.status, 1);
    assert.match(broken.stderr, /not ok .*broken[\s\S]*停止部署/);
  } finally { await dirs.cleanup(); }
});

test('a site that starts slowly is waited for; one that ends right away is not', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  const log = join(dirs.root, 'server.log');
  const wait = (port, seconds) => new Promise((done) => {
    const at = Date.now();
    const p = spawn('bash', [fileURLToPath(new URL('../scripts/wait-healthy.sh', import.meta.url)), String(port), '', log, String(seconds)], { stdio: ['ignore', 'ignore', 'pipe'] });
    let said = '';
    p.stderr.on('data', (d) => { said += d; });
    p.on('close', (code) => done({ code, said, ms: Date.now() - at }));
  });
  const server = createServer((req, res) => res.end('{"ok":true}'));
  try {
    await writeFile(log, 'server exited with code 0\n');
    const free = await new Promise((done) => { const s = createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => done(port)); }); });
    const slow = wait(free, 60);
    setTimeout(() => server.listen(free, '127.0.0.1'), 2500);
    assert.equal((await slow).code, 0);
    server.close();
    const crash = wait(1, 60);
    setTimeout(() => writeFile(log, 'server exited with code 0\nserver exited with code 1\n'), 1500);
    const out = await crash;
    assert.equal(out.code, 1);
    assert.match(out.said, /又退出了/);
    assert.ok(out.ms < 40000, `${out.ms} ms`);
    assert.match((await wait(1, 2)).said, /仍没有应答/);
  } finally { server.close(); await dirs.cleanup(); }
});

const SERVICE_SCRIPTS = ['scripts/serve.sh', 'scripts/deploy.sh', 'scripts/rollback.sh', 'scripts/running.mjs', 'scripts/serve-preview.sh'];

test('every setting the server reads reaches it, and nothing else does', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  try {
    const root = dirs.root;
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'src'));
    await mkdir(join(root, '.config/assistant-web'), { recursive: true });
    await copyFile(new URL('../scripts/serve.sh', import.meta.url), join(root, 'scripts/serve.sh'));
    await writeFile(join(root, 'src/config.js'), 'export const read = (env) => [env.AW_MADE_UP, env.AW_UNSET, env.AW_PORT];');
    await writeFile(join(root, 'src/server.js'), `import('./config.js').then(({ read }) => console.log(JSON.stringify([...read(process.env), process.env['AW_NOT_READ'], process.env.SECRET])));`);
    await writeFile(join(root, 'package.json'), '{ "type": "module" }');
    await writeFile(join(root, '.config/assistant-web/site.env'), `AW_MADE_UP='two words, "quotes", $HOME & co'\nAW_NOT_READ=x\nSECRET=x\n`);
    execFileSync('sh', ['scripts/serve.sh'], { cwd: root, timeout: 8000, env: { HOME: root, PATH: process.env.PATH, NODE: process.execPath, AW_DATA_DIR: dirs.dataDir } });
    const log = await readFile(join(dirs.dataDir, 'logs/server.log'), 'utf8');
    assert.deepEqual(JSON.parse(log.split('\n').find((l) => l.startsWith('['))), ['two words, "quotes", $HOME & co', null, '3400', null, null]);
  } finally { await dirs.cleanup(); }
});

test('the service launcher forwards configured and managed Codex workspaces', { skip: process.platform === 'win32' }, async () => {
  const dirs = await makeDirs();
  try {
    const root = dirs.root;
    await mkdir(join(root, 'scripts'));
    await mkdir(join(root, 'src'));
    await copyFile(new URL('../scripts/serve.sh', import.meta.url), join(root, 'scripts/serve.sh'));
    await writeFile(join(root, 'src/server.js'), 'console.log(process.env.AW_CODEX_ACCOUNTS, process.env.AW_CODEX_PROFILES_DIR)');
    execFileSync('sh', ['scripts/serve.sh'], { cwd: root, timeout: 8000, env: {
      HOME: root, PATH: process.env.PATH, NODE: process.execPath, AW_DATA_DIR: dirs.dataDir,
      AW_CODEX_ACCOUNTS: 'Team|/team one', AW_CODEX_PROFILES_DIR: '/managed spaces',
    } });
    assert.match(await readFile(join(dirs.dataDir, 'logs/server.log'), 'utf8'), /^Team\|\/team one \/managed spaces/m);
  } finally { await dirs.cleanup(); }
});

test('the service scripts stay executable in git, or the deploy cannot start serve.sh', (t) => {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-s', '--', ...SERVICE_SCRIPTS], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch { return t.skip('not a git checkout'); }
  if (!out.trim()) return t.skip('scripts not tracked here');
  const modes = Object.fromEntries(out.trim().split('\n').map((line) => [line.split('\t')[1], line.split(' ')[0]]));
  for (const f of SERVICE_SCRIPTS) assert.equal(modes[f], '100755', `${f} must be committed as executable (git update-index --chmod=+x ${f})`);
});
