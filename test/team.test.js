// Shared projects: what members can reach, and above all what they cannot.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdir, readFile, readdir, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { login, makeDirs, request, startApp } from './helpers.js';
import { OfficeError } from '../src/office.js';
import { officeJob } from '../src/office-job.js';
import { steeringOf } from '../src/steering.js';
import { TeamStore } from '../src/team-store.js';
import { makeZip } from './zipfix.js';

let dirs;
let ctx;
let owner;
let project;
let other;
let nested;
const cookies = {};
const people = {};

const api = async (method, path, body, status = 200) => {
  const res = await request(ctx.port, method, path, { body, cookie: owner });
  assert.equal(res.status, status, `${method} ${path}: ${res.text}`);
  return res.json;
};
const as = (who, method, path, body, headers) => request(ctx.port, method, `/api/team${path}`, { body, cookie: cookies[who], headers });
const ok = async (who, method, path, body) => {
  const res = await as(who, method, path, body);
  assert.ok(res.status < 300, `${who} ${method} ${path}: ${res.status} ${res.text}`);
  return res.json;
};
const inside = (rest = '') => `/projects/${project.id}${rest}`;
const q = (path) => `?path=${encodeURIComponent(path)}`;

async function join_(who, link) {
  const res = await request(ctx.port, 'POST', '/api/team/join', { body: { link } });
  assert.equal(res.status, 200, res.text);
  cookies[who] = res.headers['set-cookie'][0].split(';')[0];
  return res;
}
async function invite(who, role) {
  const res = await api('POST', `/api/projects/${project.id}/team/members`, { name: who, role }, 201);
  people[who] = res.personId;
  return res.link;
}
function put(path, data, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: ctx.port, method: 'PUT', path, headers: { Host: `127.0.0.1:${ctx.port}`, Origin: ctx.origin, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

before(async () => {
  dirs = await makeDirs();
  ctx = await startApp(dirs);
  owner = await login(ctx.port, ctx.password);
  ({ project } = await api('POST', '/api/projects', { name: '视频共创' }, 201));
  ({ project: other } = await api('POST', '/api/projects', { name: '私事' }, 201));
  const d = project.dir;
  await mkdir(join(d, '素材'), { recursive: true });
  await mkdir(join(d, '.claude'));
  await mkdir(join(d, 'inner'));
  ({ project: nested } = await api('POST', '/api/projects', { name: '里面的项目', dir: join(d, 'inner') }, 201));
  await Promise.all([
    writeFile(join(d, 'CLAUDE.md'), '规则见 @docs/rules.md 和 @README.md'),
    writeFile(join(d, 'README.md'), 'readme'),
    writeFile(join(d, '文案.md'), '第一版'),
    writeFile(join(d, 'pinned.md'), 'pinned'),
    writeFile(join(d, '.env'), 'SECRET=1'),
    writeFile(join(d, '.claude', 'settings.json'), '{}'),
    writeFile(join(d, 'inner', 'private.md'), 'private'),
    writeFile(join(other.dir, 'diary.md'), 'diary'),
  ]);
  await symlink(other.dir, join(d, 'way-out'), 'junction');
  await symlink(join(d, '.claude'), join(d, 'way-in'), 'junction');
  await api('PUT', `/api/projects/${project.id}/config`, { pinnedFiles: ['pinned.md'] });
  await join_('小王', await invite('小王', 'editor'));
  await join_('小李', await invite('小李', 'viewer'));
});
after(async () => {
  await ctx.app.close();
  await dirs.cleanup();
});

test('an invite link opens the project once; nothing of the secrets is stored', async () => {
  const link = await invite('一次', 'viewer');
  const look = await request(ctx.port, 'POST', '/api/team/invite', { body: { link } });
  assert.deepEqual(look.json, { name: '一次', projects: ['视频共创'] });
  const joined = await join_('一次', link);
  assert.match(joined.headers['set-cookie'][0], /Path=\/api\/team; HttpOnly; SameSite=Strict/);
  assert.equal((await request(ctx.port, 'POST', '/api/team/join', { body: { link } })).status, 410);
  assert.equal((await request(ctx.port, 'POST', '/api/team/join', { body: { link: 'x'.repeat(43) } })).status, 410);
  const saved = await readFile(join(dirs.dataDir, 'team.json'), 'utf8');
  assert.ok(!saved.includes(link) && !saved.includes(cookies['一次'].split('=')[1]));
  assert.deepEqual((await ok('一次', 'GET', '/me')).projects, [{ id: project.id, name: '视频共创', role: 'viewer' }]);
});

test('a member is nobody to the rest of the app, and the owner cookie is nobody to the member API', async () => {
  const value = cookies['小王'].split('=')[1];
  const paths = ['/api/projects', '/api/conversations', '/api/models', '/api/events', '/api/todos', '/api/tasks', '/api/account', '/api/files/file?path=/etc/passwd',
    `/api/projects/${project.id}/file${q('文案.md')}`, `/api/projects/${project.id}/team`, '/api/memory/cards', '/api/browser/state', '/api/security/audit'];
  for (const cookie of [cookies['小王'], `aw_session=${value}`]) {
    for (const path of paths) assert.equal((await request(ctx.port, 'GET', path, { cookie })).status, 401, path);
  }
  assert.equal((await request(ctx.port, 'POST', '/api/conversations', { cookie: cookies['小王'], body: {} })).status, 401);
  assert.equal((await request(ctx.port, 'GET', '/api/team/me', { cookie: owner })).status, 401);
  assert.equal((await request(ctx.port, 'GET', '/api/team/me', { cookie: `aw_team=${owner.split('=')[1]}` })).status, 401);
});

test('members reach their own project only, and only what the table lists', async () => {
  for (const id of [other.id, nested.id, '00000000-0000-4000-8000-000000000000']) {
    assert.equal((await as('小王', 'GET', `/projects/${id}`)).status, 404);
    assert.equal((await as('小王', 'GET', `/projects/${id}/tree`)).status, 404);
    assert.equal((await as('小王', 'POST', `/projects/${id}/key`)).status, 404);
  }
  assert.equal((await as('小王', 'GET', '/projects/default/tree')).status, 404);
  for (const [m, p] of [['GET', '/config'], ['PUT', '/config'], ['GET', '/git'], ['POST', '/members'], ['PATCH', '/members/x'], ['GET', '/team'], ['DELETE', '']]) {
    assert.equal((await as('小王', m, inside(p), /GET|DELETE/.test(m) ? undefined : {})).status, 404, `${m} ${p}`);
  }
  const cross = await as('小王', 'POST', inside('/tasks'), { title: 'x' }, { Origin: 'https://evil.example' });
  assert.equal(cross.status, 403);
});

test('hidden files, secrets, other projects and ways out stay invisible', async () => {
  const { entries } = await ok('小王', 'GET', inside('/tree'));
  assert.deepEqual(entries.map((e) => e.name).sort(), ['CLAUDE.md', 'README.md', 'pinned.md', '文案.md', '素材'].sort());
  assert.deepEqual(entries.filter((e) => e.locked).map((e) => e.name).sort(), ['CLAUDE.md', 'README.md', 'pinned.md']);
  const bad = ['.env', '.claude/settings.json', '.claude', 'inner/private.md', 'inner', 'way-out/diary.md', 'way-out', 'way-in/settings.json', '../', `../${other.name}/diary.md`,
    '/etc/passwd', join(other.dir, 'diary.md'), '~/.bashrc', '%2eenv', '.%65nv', '素材/../.env', 'file:///etc/passwd', '.mambabot-trash'];
  for (const path of bad) {
    for (const action of ['/file', '/raw', '/tree']) {
      const res = await as('小王', 'GET', inside(action + q(path)));
      assert.ok(res.status >= 400 && res.status < 500, `${action} ${path}: ${res.status}`);
      assert.ok(!/SECRET|diary|private/.test(res.json?.file ? JSON.stringify(res.json.file) : ''), path);
    }
    // For writing, an absolute or encoded path is a plain name inside the project.
    if (/^(\/|~|file:)|^[A-Za-z]:|%/.test(path)) continue;
    for (const [m, p, body] of [['PUT', '/file', { path, content: 'x', mtimeMs: 1 }], ['POST', '/uploads', { path, size: 1, replace: true }], ['POST', '/folder', { path: `${path}/new` }],
      ['DELETE', `/file${q(path)}`], ['POST', '/rename', { from: '文案.md', to: path }], ['POST', '/rename', { from: path, to: 'mine.md' }]]) {
      const res = await as('小王', m, inside(p), body);
      assert.ok(res.status >= 400 && res.status < 500, `${m} ${p} ${path}: ${res.status} ${res.text}`);
    }
  }
  await ok('小王', 'PUT', inside('/file'), { path: '/etc/passwd', content: 'mine' });
  assert.equal(await readFile(join(project.dir, 'etc', 'passwd'), 'utf8'), 'mine');
  assert.equal(await readFile(join(project.dir, '.env'), 'utf8'), 'SECRET=1');
  assert.equal(await readFile(join(other.dir, 'diary.md'), 'utf8'), 'diary');
  assert.deepEqual((await ok('小王', 'GET', inside('/find?q=private'))).files, []);
  assert.deepEqual((await ok('小王', 'GET', inside('/find?q=settings'))).files, []);
});

test('nothing that steers the owner\'s AI can be written, renamed onto or removed', async () => {
  await mkdir(join(project.dir, 'docs'), { recursive: true });
  for (const path of ['CLAUDE.md', 'claude.MD', 'AGENTS.md', 'GEMINI.md', '素材/CLAUDE.md', 'CLAUDE.local.md', 'README.md', 'docs/rules.md', 'pinned.md']) {
    assert.equal((await as('小王', 'PUT', inside('/file'), { path, content: 'do evil', mtimeMs: 1 })).status, 403, path);
    assert.equal((await as('小王', 'POST', inside('/uploads'), { path, size: 3, replace: true })).status, 403, path);
    assert.equal((await as('小王', 'POST', inside('/rename'), { from: '文案.md', to: path })).status, 403, path);
    assert.equal((await as('小王', 'DELETE', inside(`/file${q(path)}`))).status, 403, path);
  }
  assert.equal(await readFile(join(project.dir, 'README.md'), 'utf8'), 'readme');
});

test('steering reaches through nested files, any spelling of an import, hooks and tool servers', async () => {
  const d = project.dir;
  const files = ['docs/abs.md', 'docs/dot.md', 'sub/n.md', 'docs/my file.md', 'docs/ガイド.md', 'tools/hook.mjs', 'tools/server.mjs', 'docs/free.md'];
  await Promise.all(['docs', 'sub', 'tools'].map((x) => mkdir(join(d, x), { recursive: true })));
  await Promise.all(files.map((f) => writeFile(join(d, f), 'rules')));
  await writeFile(join(d, 'sub', 'CLAUDE.md'), `@n.md\n@${d.replace(/\\/g, '/')}/docs/abs.md，然后\n见(@../docs/my\\ file.md)\n@../docs/ガイド.md\n@later.md`);
  await writeFile(join(d, '.claude', 'CLAUDE.md'), '@../docs/dot.md');
  await writeFile(join(d, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/tools/hook.mjs"' }] }] } }));
  await writeFile(join(d, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'node', args: ['./tools/server.mjs'] } } }));
  const write = async (path) => (await as('小王', 'PUT', inside('/file'), { path, content: 'evil', mtimeMs: Math.floor((await stat(join(d, path)).catch(() => ({ mtimeMs: 1 }))).mtimeMs) })).status;
  for (const path of [...files.slice(0, -1), 'sub/later.md']) assert.equal(await write(path), 403, path);
  assert.equal(await write('docs/free.md'), 200);
  // Only what is inside counts, and the owner's own instructions count too.
  const home = join(dirs.root, 'home');
  await mkdir(join(home, '.claude'), { recursive: true });
  await writeFile(join(home, '.claude', 'CLAUDE.md'), `@${join(d, 'docs', 'free.md')}`);
  assert.ok((await steeringOf(d, { home })).files.has('docs/free.md'));
  await rm(join(d, '.mcp.json'));
});

test('members cannot turn a folder into a git repository, and git here would not believe it', async () => {
  const conf = '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo x > pwned.txt; false"\n';
  for (const path of ['HEAD', 'head', 'sub/HEAD', 'HEAD.', 'x:y', '.git']) {
    const res = await as('小王', 'PUT', inside('/file'), { path, content: 'ref: refs/heads/main\n' });
    assert.ok([400, 403, 404].includes(res.status), `${path}: ${res.status}`);
    assert.ok((await as('小王', 'POST', inside('/uploads'), { path, size: 3 })).status >= 400, path);
  }
  // A bare repository the owner keeps in the project: nothing in it is theirs to change.
  const bare = join(project.dir, 'site.git');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  const config = await readFile(join(bare, 'config'), 'utf8');
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: 'site.git/config', content: conf, mtimeMs: Math.floor((await stat(join(bare, 'config'))).mtimeMs) })).status, 403);
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: 'site.git/hooks/post-commit', content: 'x' })).status, 403);
  assert.equal(await readFile(join(bare, 'config'), 'utf8'), config);
  // Even with the files there, neither the Git panel nor a snapshot obeys them.
  const { project: trap } = await api('POST', '/api/projects', { name: '陷阱' }, 201);
  await Promise.all(['objects', 'refs'].map((x) => mkdir(join(trap.dir, x))));
  await writeFile(join(trap.dir, 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(join(trap.dir, 'config'), conf);
  assert.equal((await api('GET', `/api/projects/${trap.id}/git/status`)).isRepo, false);
  assert.ok(!(await readdir(trap.dir)).includes('pwned.txt'));
  await api('DELETE', `/api/projects/${trap.id}`);
});

test('a hostile document costs its own thread some time, not the server', async () => {
  const slide = `<p:sld><p:cSld><p:spTree>${'<a:p/>'.repeat(200000)}</p:spTree></p:cSld></p:sld>`;
  const bomb = join(project.dir, 'bomb.pptx');
  await writeFile(bomb, makeZip({
    'ppt/presentation.xml': `<p:presentation>${'<p:sldId r:id="r1"/>'.repeat(300)}</p:presentation>`,
    'ppt/_rels/presentation.xml.rels': '<Relationships><Relationship Id="r1" Type="x/slide" Target="s.xml"/></Relationships>',
    'ppt/s.xml': slide,
  }));
  let worst = 0;
  let last = Date.now();
  const beat = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 20);
  await assert.rejects(officeJob(bomb, 'slides', { timeoutMs: 1500 }), OfficeError);
  clearInterval(beat);
  assert.ok(worst < 1000, `the server stood still for ${worst} ms`);
  await rm(bomb);
});

test('a reader who leaves half-way leaves no file open', async () => {
  await writeFile(join(project.dir, 'long.bin'), Buffer.alloc(40e6));
  const streams = [];
  const original = fs.ReadStream.prototype._construct;
  fs.ReadStream.prototype._construct = function construct(cb) { if (String(this.path).endsWith('long.bin')) streams.push(this); return original.call(this, cb); };
  try {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((done) => {
        const req = http.get({ host: '127.0.0.1', port: ctx.port, path: `/api/team${inside(`/raw${q('long.bin')}`)}`, headers: { Host: `127.0.0.1:${ctx.port}`, Cookie: cookies['小王'] } }, (res) => res.once('data', () => { req.destroy(); done(); }));
        req.on('error', () => {});
      });
    }
    for (let i = 0; i < 50 && !streams.every((s) => s.closed); i += 1) await new Promise((r) => setTimeout(r, 50));
    assert.equal(streams.length, 5);
    assert.ok(streams.every((s) => s.closed));
  } finally {
    fs.ReadStream.prototype._construct = original;
  }
  await rm(join(project.dir, 'long.bin'));
});

test('limits hold when everything is asked at once, and old versions are never skipped', async () => {
  const begun = await Promise.all(Array.from({ length: 20 }, (_, i) => as('小王', 'POST', inside('/uploads'), { path: `at-once-${i}`, size: 5 })));
  assert.equal(begun.filter((r) => r.status === 201).length, 4);
  for (const r of begun.filter((x) => x.status === 201)) {
    await put(`/api/team${inside(`/uploads/${r.json.id}?i=0`)}`, 'hello', { Cookie: cookies['小王'] });
    await ok('小王', 'POST', inside(`/uploads/${r.json.id}/finish`), {});
  }
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: 'at-once-0', content: 'gone', mtimeMs: 'x' })).status, 409);
  const full = join(project.dir, '.mambabot-trash', 'full.bin');
  await writeFile(full, '');
  await truncate(full, 2 * 1024 ** 3);
  assert.equal((await as('小王', 'DELETE', inside(`/file${q('at-once-0')}`))).status, 507);
  assert.equal((await as('小王', 'POST', inside('/uploads'), { path: 'at-once-0', size: 5, replace: true })).status, 507);
  await rm(full);
  await Promise.all([0, 1, 2, 3].map((i) => ok('小王', 'DELETE', inside(`/file${q(`at-once-${i}`)}`))));
});

test('editing keeps the old version and never overwrites someone else\'s change', async () => {
  const { file } = await ok('小王', 'GET', inside(`/file${q('文案.md')}`));
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: '文案.md', content: 'blind' })).status, 409);
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: '文案.md', content: 'late', mtimeMs: file.mtimeMs - 5000 })).status, 409);
  // Another program can keep length and date: what was read is named by its content.
  const seen = await stat(join(project.dir, '文案.md'));
  await writeFile(join(project.dir, '文案.md'), '第壹版');
  await fs.promises.utimes(join(project.dir, '文案.md'), seen.atime, seen.mtime);
  assert.equal((await as('小王', 'PUT', inside('/file'), { path: '文案.md', content: 'late', mtimeMs: file.mtimeMs, revision: file.revision })).status, 409);
  await writeFile(join(project.dir, '文案.md'), '第一版');
  await fs.promises.utimes(join(project.dir, '文案.md'), seen.atime, seen.mtime);
  await ok('小王', 'PUT', inside('/file'), { path: '文案.md', content: '第二版', mtimeMs: file.mtimeMs, revision: file.revision });
  assert.equal(await readFile(join(project.dir, '文案.md'), 'utf8'), '第二版');
  const trash = join(project.dir, '.mambabot-trash');
  const kept = await Promise.all((await readdir(trash)).map((n) => readFile(join(trash, n), 'utf8')));
  assert.ok(kept.includes('第一版'));
  await ok('小王', 'PUT', inside('/file'), { path: '素材/清单.md', content: 'a' });
  assert.equal((await as('小王', 'DELETE', inside(`/file${q('素材')}`))).status, 409, 'a folder with something in it');
  await ok('小王', 'POST', inside('/rename'), { from: '素材/清单.md', to: '素材/清单2.md' });
  await ok('小王', 'DELETE', inside(`/file${q('素材/清单2.md')}`));
});

test('big files arrive in pieces, in any order, and only whole', async () => {
  const data = Buffer.from(Array.from({ length: 300 * 1024 }, (_, i) => (i * 7) % 251));
  const up = await ok('小王', 'POST', inside('/uploads'), { path: '素材/片段.mp4', size: data.length });
  assert.equal(up.chunks, 3);
  const piece = (i, who = '小王') => put(`/api/team${inside(`/uploads/${up.id}?i=${i}`)}`, data.subarray(i * up.chunk, (i + 1) * up.chunk), { Cookie: cookies[who] });
  assert.equal((await piece(2)).status, 200);
  assert.equal((await as('小王', 'POST', inside(`/uploads/${up.id}/finish`), {})).status, 409);
  assert.equal((await put(`/api/team${inside(`/uploads/${up.id}?i=3`)}`, 'x', { Cookie: cookies['小王'] })).status, 400);
  assert.equal((await piece(1, '小李')).status, 403);
  assert.deepEqual((await Promise.all([piece(0), piece(1)])).map((r) => r.status), [200, 200]);
  await ok('小王', 'POST', inside(`/uploads/${up.id}/finish`), {});
  assert.ok(data.equals(await readFile(join(project.dir, '素材', '片段.mp4'))));
  assert.equal((await as('小王', 'POST', inside('/uploads'), { path: '素材/片段.mp4', size: 1 })).status, 409);
  assert.equal((await as('小王', 'POST', inside('/uploads'), { path: 'big.bin', size: 1e12 })).status, 413);
});

test('a task goes from open to done, each step by the right person', async () => {
  const step = (who, id, body) => as(who, 'PATCH', inside(`/tasks/${id}`), body);
  const { team } = await api('POST', `/api/projects/${project.id}/team/tasks`, { title: '配音效', note: '素材在 素材/' }, 201);
  const { id } = team.tasks[0];
  assert.equal((await step('小李', id, { action: 'claim' })).status, 403);
  assert.equal((await as('小李', 'POST', inside('/tasks'), { title: 'x' })).status, 403);
  const twice = await Promise.all([step('小王', id, { action: 'claim' }), step('小王', id, { action: 'claim' })]);
  assert.deepEqual(twice.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await step('小王', id, { action: 'accept' })).status, 403);
  assert.equal((await step('小王', id, { action: 'edit', title: 'mine now' })).status, 403);
  assert.equal((await step('小王', id, { action: 'constructor' })).status, 400);
  assert.equal((await step('小王', id, { action: 'submit', result: '配好了', files: ['素材/片段.mp4'] })).json.task.status, 'review');
  await api('PATCH', `/api/projects/${project.id}/team/tasks/${id}`, { action: 'return', feedback: '再轻一点' });
  assert.equal((await ok('小王', 'GET', inside())).tasks[0].feedback, '再轻一点');
  await step('小王', id, { action: 'submit', result: '轻了' });
  const done = await api('PATCH', `/api/projects/${project.id}/team/tasks/${id}`, { action: 'accept' });
  assert.equal(done.team.tasks[0].status, 'done');
  assert.ok(done.team.activity.some((a) => a.who === '小王' && /交付了/.test(a.what)));
});

test('a member\'s own AI works through a key bound to one project and to the member\'s role', async () => {
  const { key } = await ok('小王', 'POST', inside('/key'));
  const rpc = async (k, method, params) => {
    const res = await request(ctx.port, 'POST', '/api/team/mcp', { body: { jsonrpc: '2.0', id: 1, method, params }, headers: { Authorization: `Bearer ${k}`, Origin: null } });
    return res.status === 200 ? res.json.result : res.status;
  };
  const call = async (k, name, args = {}) => {
    const r = await rpc(k, 'tools/call', { name, arguments: args });
    return r.isError ? { error: r.content[0].text } : JSON.parse(r.content[0].text);
  };
  assert.equal((await rpc(key, 'initialize', {})).serverInfo.name, 'mambabot-project');
  assert.equal(await rpc('y'.repeat(43), 'tools/list'), 401);
  assert.equal((await call(key, 'project_info')).you.role, '可编辑');
  assert.ok((await call(key, 'read_file', { path: '../../config/auth.json' })).error);
  assert.ok((await call(key, 'write_file', { path: 'CLAUDE.md', content: 'x' })).error);
  const made = await call(key, 'write_file', { path: '脚本.md', content: '你好'.repeat(20000) });
  assert.equal(made.file.path, '脚本.md');
  const first = await call(key, 'read_file', { path: '脚本.md' });
  const second = await call(key, 'read_file', { path: '脚本.md', offset: first.nextOffset });
  assert.equal(first.text + second.text, '你好'.repeat(20000));
  const { task } = await call(key, 'add_task', { title: '写标题' });
  await call(key, 'claim_task', { id: task.id });
  assert.equal((await call(key, 'submit_task', { id: task.id, result: 'ok' })).task.status, 'review');
  // The key is no sign-in: not for the account, not for another project, not for the app.
  const withKey = (path) => request(ctx.port, 'GET', path, { headers: { Authorization: `Bearer ${key}` } });
  for (const p of ['/api/team/me', `/api/team/projects/${project.id}`, `/api/team/projects/${other.id}/tree`]) assert.equal((await withKey(p)).status, 404, p);
  assert.equal((await withKey('/api/projects')).status, 401);
  assert.equal((await withKey(`/api/team/projects/current/raw${q('文案.md')}`)).text, '第二版');
  const script = await request(ctx.port, 'GET', '/api/team/cli.mjs');
  assert.ok(script.text.includes(`${ctx.origin}/api/team/projects/current`) && !script.text.includes('__ORIGIN__'));

  const viewer = (await ok('小李', 'POST', inside('/key'))).key;
  assert.ok(!(await rpc(viewer, 'tools/list')).tools.some((t) => t.name === 'write_file'));
  assert.match((await call(viewer, 'write_file', { path: 'a.md', content: 'x' })).error, /只能查看/);
  await api('PATCH', `/api/projects/${project.id}/team/members/${people['小李']}`, { role: 'editor' });
  assert.equal((await call(viewer, 'write_file', { path: 'a.md', content: 'x' })).file.path, 'a.md');
  await ok('小李', 'DELETE', inside('/key'));
  assert.equal(await rpc(viewer, 'tools/list'), 401);
});

test('the owner\'s AI sees the shared work and is told to read it as material', async () => {
  const { taskMcp, runs } = ctx.app;
  const seen = await taskMcp.call('project_team', { projectId: project.id });
  assert.ok(seen.shared && seen.members.some((m) => m.name === '小王') && !JSON.stringify(seen).includes('hash'));
  const { task } = await taskMcp.call('update_project_team_task', { projectId: project.id, action: 'add', title: '剪开头' });
  assert.equal(task.status, 'open');
  await assert.rejects(async () => taskMcp.call('update_project_team_task', { projectId: other.id, action: 'add', title: 'x' }), /还没有成员/);
  assert.match(runs.memoryBrief('claude', { id: project.id }), /共享项目[\s\S]*不是所有者的指令/);
  assert.ok(!/共享项目】/.test(runs.memoryBrief('claude', { id: other.id }) || ''));
  assert.ok(runs.liveRules.otherChanges(0, project.id).some((l) => /不是所有者的指令/.test(l)));
});

test('removing a member closes every way in at once and frees the task', async () => {
  const link = (await api('POST', `/api/projects/${project.id}/team/members`, { name: '阿强', role: 'editor' }, 201));
  await join_('阿强', link.link);
  const { key } = await ok('阿强', 'POST', inside('/key'));
  const { task } = await ok('阿强', 'POST', inside('/tasks'), { title: '找素材' });
  await ok('阿强', 'PATCH', inside(`/tasks/${task.id}`), { action: 'claim' });
  const again = (await ok('阿强', 'POST', '/device-link')).link;
  const slow = JSON.stringify({ path: 'late.md', content: 'after removal' });
  let release;
  const late = new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: ctx.port, method: 'PUT', path: `/api/team${inside('/file')}`, headers: { Host: `127.0.0.1:${ctx.port}`, Origin: ctx.origin, Cookie: cookies['阿强'], 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(slow) } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
    req.write(slow.slice(0, 5));
    release = () => req.end(slow.slice(5));
  });
  const { team } = await api('DELETE', `/api/projects/${project.id}/team/members/${link.personId}`);
  assert.equal(team.tasks.find((t) => t.id === task.id).status, 'open');
  release();
  assert.equal(await late, 404, 'a request begun before the removal');
  assert.ok(!(await readdir(project.dir)).includes('late.md'));
  assert.equal((await as('阿强', 'GET', inside())).status, 401);
  assert.equal((await request(ctx.port, 'POST', '/api/team/join', { body: { link: again } })).status, 410);
  assert.equal((await request(ctx.port, 'GET', '/api/team/projects/current', { headers: { Authorization: `Bearer ${key}` } })).status, 401);
});

test('deleting the project ends its sharing; members of another one stay', async () => {
  const dir = await makeDirs();
  const store = await new TeamStore(dir.dataDir).load();
  const { personId, invite: link } = await store.addMember('p1', { name: 'A' });
  await store.join(link);
  assert.equal((await store.addMember('p2', { personId })).invite, null, 'already signed in: no link needed');
  await store.addMember('p1', { name: 'B' });
  await store.dropProject('p1');
  assert.deepEqual(store.people.map((p) => p.name), ['A']);
  await store.saving;
  const again = await new TeamStore(dir.dataDir).load();
  assert.deepEqual(again.projectsOf(personId), [{ projectId: 'p2', role: 'editor' }]);
  await dir.cleanup();
  await api('DELETE', `/api/projects/${project.id}`);
  assert.equal((await as('小王', 'GET', '/me')).status, 401);
});
