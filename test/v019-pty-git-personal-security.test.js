import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PtySessionManager } from '../src/pty-session.js';
import { CheckpointStore } from '../src/checkpoints.js';
import { PolicyStore } from '../src/policy.js';
import { MemoryHub } from '../src/memory-hub.js';
import { login, makeDirs, request, startApp } from './helpers.js';

test('v0.19 PTY: real interactive python3 PTY keeps shell state across commands and resizes cleanly', async () => {
  const dirs = await makeDirs();
  const pty = new PtySessionManager({ log: { info() {}, warn() {}, error() {} } });
  try {
    const ses = await pty.create({ rootKey: 'default', cwd: dirs.root, cols: 90, rows: 24 });
    assert.equal(ses.alive, true);
    let captured = '';
    const detach = pty.attach(ses.id, (ev) => { if (ev.type === 'out') captured += ev.data; });

    // Set an environment variable in one command, read it in a second command (impossible in stateless bash -c!)
    pty.write(ses.id, 'export MB_PTY_TEST_VAR=hello_pty_42\n');
    pty.resize(ses.id, 110, 30);
    pty.write(ses.id, 'echo "VAL=$MB_PTY_TEST_VAR"\n');

    const deadline = Date.now() + 5000;
    while (!captured.includes('VAL=hello_pty_42') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(captured.includes('VAL=hello_pty_42'), `expected persisted env var in PTY output, got: ${captured.slice(-200)}`);
    detach();
    assert.equal(pty.close(ses.id), true);
  } finally {
    pty.shutdown();
    await dirs.cleanup();
  }
});

test('v0.19 PolicyStore: scoped precedence (project > global) and deny > ask > allow', async () => {
  const dirs = await makeDirs();
  try {
    const policy = new PolicyStore(dirs.dataDir);
    await policy.load();
    await policy.replace([
      { scope: 'global', tool: 'Bash', pattern: '*npm test*', effect: 'allow' },
      { scope: 'global', tool: 'Bash', pattern: '*rm -rf*', effect: 'deny' },
      { scope: 'proj-1', tool: 'Bash', pattern: '*npm test*', effect: 'ask' },
    ]);
    assert.equal(policy.evaluate({ tool: 'Bash', detail: 'npm test -- --watch' }).effect, 'allow');
    assert.equal(policy.evaluate({ tool: 'Bash', detail: 'rm -rf /tmp/x && npm test' }).effect, 'deny');
    assert.equal(policy.evaluate({ tool: 'Bash', detail: 'npm test', projectId: 'proj-1' }).effect, 'ask');
    assert.equal(policy.evaluate({ tool: 'Read', detail: 'README.md' }), null);
  } finally {
    await dirs.cleanup();
  }
});

test('v0.19 MemoryHub: CJK bigram search, body snapshot rollback, conflict 3-way resolve, injection budget & non-archived cap', async () => {
  const dirs = await makeDirs();
  try {
    const hub = new MemoryHub(dirs.dataDir);
    await hub.load();
    // Create 5 pinned cards (exceeds 4-card cap) + one long body (>220 chars)
    for (let i = 1; i <= 5; i += 1) {
      await hub.upsert({
        id: `pin-${i}`, title: `核心规范 ${i}`, kind: 'profile', scope: 'shared', pinned: true,
        body: i === 5 ? `微信扫码登录注意事项：${'长内容'.repeat(120)}` : `规则条目 ${i}`,
      });
    }
    // CJK bigram query "微信登录" matches "微信扫码登录" even though non-contiguous
    const hits = hub.search('微信登录');
    assert.ok(hits.some((c) => c.id === 'pin-5'), 'CJK bigram search must find non-contiguous Chinese phrase');

    // Every pinned card is injected; only a real lack of room leaves one out
    const meta = hub.buildHandoffBriefMeta();
    assert.equal(meta.injectedCards.filter((x) => x.mode === 'pinned').length, 5);
    assert.equal(meta.omittedPinned.length, 0);
    assert.ok(hub.buildHandoffBriefMeta({ maxChars: 460 }).omittedPinned.length >= 1);
    assert.equal(meta.truncatedCards.length, 1);

    // Update pin-2 then 1-click rollback to v1
    await hub.upsert({ id: 'pin-2', body: '已改坏的版本 v2' });
    assert.equal(hub.get('pin-2').body, '已改坏的版本 v2');
    await hub.rollback('pin-2', 1);
    assert.equal(hub.get('pin-2').body, '规则条目 2');

    // Conflict sync & resolve (accept_conflict)
    const pushed = await hub.syncPush({
      device: 'thinkpad',
      cards: [{ id: 'pin-3', title: '核心规范 3', body: '来自 ThinkPad 的更新版', baseRev: 'stale-rev' }],
    });
    assert.equal(pushed.conflicts.length, 1);
    const conflictId = pushed.conflicts[0].conflictCardId;
    await hub.resolveConflict(conflictId, { mode: 'accept_conflict' });
    assert.equal(hub.get('pin-3').body, '来自 ThinkPad 的更新版');
    assert.equal(hub.get(conflictId).status, 'archived');
  } finally {
    await dirs.cleanup();
  }
});

test('v0.19 Checkpoints: non-polluting Git ref snapshot/diff/revert AND non-Git FS fallback', async () => {
  const dirs = await makeDirs();
  try {
    const repoDir = join(dirs.root, 'git-repo');
    await mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    await writeFile(join(repoDir, 'a.txt'), 'v1\n');
    execFileSync('git', ['add', '-A'], { cwd: repoDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir });

    const cps = new CheckpointStore(dirs.dataDir);
    const cp1 = await cps.capture({ convId: 'conv-git', msgId: 'msg-1', cwd: repoDir, label: 'before edit' });
    assert.equal(cp1.kind, 'git');
    // Verify user git log & status are 100% unpolluted
    assert.equal(execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim(), '1');
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim(), '');

    // Mutate file, verify diff, then revert!
    await writeFile(join(repoDir, 'a.txt'), 'v2 broken\n');
    const diffRes = await cps.diff('conv-git', 'msg-1');
    assert.ok(diffRes.diff.includes('v2 broken'));
    await cps.revert('conv-git', 'msg-1');
    assert.equal(await readFile(join(repoDir, 'a.txt'), 'utf8'), 'v1\n');
    // Pre-revert safety snapshot also recorded
    assert.ok((await cps.list('conv-git')).length >= 2);

    // Non-Git directory fallback
    const fsDir = join(dirs.root, 'plain-dir');
    await mkdir(fsDir, { recursive: true });
    await writeFile(join(fsDir, 'doc.md'), 'original\n');
    const cpFs = await cps.capture({ convId: 'conv-fs', msgId: 'm1', cwd: fsDir, label: 'fs snap' });
    assert.equal(cpFs.kind, 'fs');
    await writeFile(join(fsDir, 'doc.md'), 'corrupted\n');
    await cps.revert('conv-fs', 'm1');
    assert.equal(await readFile(join(fsDir, 'doc.md'), 'utf8'), 'original\n');
  } finally {
    await dirs.cleanup();
  }
});

test('v0.19 HTTP integration: LocalPlanner, ProjectConfig+Git, Auth password/sessions, Policy/Audit & Backup archive', async () => {
  const dirs = await makeDirs();
  const { app, port, password } = await startApp(dirs, { localPlanner: true });
  try {
    const cookie1 = await login(port, password);
    const cookie2 = await login(port, password);

    // 1. Built-in LocalPlanner works out-of-the-box without AW_PLANNER_URL
    const d0 = await request(port, 'GET', '/api/daily', { cookie: cookie1 });
    assert.equal(d0.status, 200);
    assert.equal(d0.json.enabled, true);
    assert.equal(d0.json.mode, 'local');
    const addBlk = await request(port, 'POST', '/api/daily/blocks', {
      cookie: cookie1, body: { start: '10:00', end: '11:30', title: '深度编码', tasks: ['写测试'] },
    });
    assert.equal(addBlk.status, 201);
    const taskId = addBlk.json.day.blocks[0].tasks[0].id;
    const chk = await request(port, 'POST', '/api/daily/checkin', {
      cookie: cookie1, body: { date: addBlk.json.date, taskId, status: 'done', note: '完成' },
    });
    assert.equal(chk.status, 200);
    assert.equal(chk.json.day.blocks[0].tasks[0].status, 'done');

    // 2. Upgraded TodoStore fields (priority, tags)
    const td = await request(port, 'POST', '/api/todos', {
      cookie: cookie1, body: { text: '修复生产告警', priority: 'high', tags: ['ops'] },
    });
    assert.equal(td.status, 201);
    assert.equal(td.json.todo.priority, 'high');
    assert.deepEqual(td.json.todo.tags, ['ops']);

    // 3. Project Config + Git HTTP routes
    const gitProjDir = join(dirs.root, 'proj-git');
    await mkdir(gitProjDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: gitProjDir });
    execFileSync('git', ['config', 'user.email', 'a@b.c'], { cwd: gitProjDir });
    execFileSync('git', ['config', 'user.name', 'A'], { cwd: gitProjDir });
    await writeFile(join(gitProjDir, 'README.md'), '# Proj\n');
    execFileSync('git', ['add', '-A'], { cwd: gitProjDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: gitProjDir });

    const projRes = await request(port, 'POST', '/api/projects', {
      cookie: cookie1, body: { name: 'GitProj', dir: gitProjDir },
    });
    const pid = projRes.json.project.id;
    const cfgPut = await request(port, 'PUT', `/api/projects/${pid}/config`, {
      cookie: cookie1, body: { instructions: '始终使用中文注释', pinnedFiles: ['README.md'], defaultPermissionMode: 'acceptEdits' },
    });
    assert.equal(cfgPut.status, 200);
    assert.equal(cfgPut.json.config.instructions, '始终使用中文注释');

    await writeFile(join(gitProjDir, 'README.md'), '# Proj v2\n');
    const gSt = await request(port, 'GET', `/api/projects/${pid}/git/status`, { cookie: cookie1 });
    assert.equal(gSt.status, 200);
    assert.equal(gSt.json.isRepo, true);
    assert.equal(gSt.json.unstaged.length, 1);
    await request(port, 'POST', `/api/projects/${pid}/git/stage`, { cookie: cookie1, body: { all: true } });
    const gCmt = await request(port, 'POST', `/api/projects/${pid}/git/commit`, { cookie: cookie1, body: { message: 'update readme' } });
    assert.equal(gCmt.status, 200);
    assert.equal(gCmt.json.status.clean, true);

    // 4. Multi-device Sessions + Remote Kick + Password Change (deletes initial-login-secret!)
    const sesList = await request(port, 'GET', '/api/auth/sessions', { cookie: cookie1 });
    assert.equal(sesList.status, 200);
    assert.equal(sesList.json.sessions.length, 2);
    const otherSes = sesList.json.sessions.find((s) => !s.current);
    assert.ok(otherSes);
    const kickRes = await request(port, 'DELETE', `/api/auth/sessions/${otherSes.id}`, { cookie: cookie1 });
    assert.equal(kickRes.status, 200);
    // Kicked session immediately returns 401
    assert.equal((await request(port, 'GET', '/api/todos', { cookie: cookie2 })).status, 401);

    // Password change verifies current secret, rejects wrong secret, removes initial-login-secret
    const badPw = await request(port, 'POST', '/api/auth/password', {
      cookie: cookie1, body: { currentPassword: 'wrong', newPassword: 'new-strong-password-123' },
    });
    assert.equal(badPw.status, 403, 'not 401: the page would take that for a lost session');
    const okPw = await request(port, 'POST', '/api/auth/password', {
      cookie: cookie1, body: { currentPassword: password, newPassword: 'new-strong-password-123' },
    });
    assert.equal(okPw.status, 200);
    await assert.rejects(() => access(app.secretPath));
    const cookieNew = await login(port, 'new-strong-password-123');
    assert.ok(cookieNew);

    // 5. Policy, Audit Log & Portable Backup Archive (.tar.gz magic header 0x1f 0x8b)
    const polRes = await request(port, 'PUT', '/api/security/policy', {
      cookie: cookieNew, body: { rules: [{ scope: 'global', tool: 'Bash', pattern: '*rm -rf*', effect: 'deny' }] },
    });
    assert.equal(polRes.status, 200);
    const audRes = await request(port, 'GET', '/api/security/audit', { cookie: cookieNew });
    assert.equal(audRes.status, 200);
    assert.ok(audRes.json.items.some((i) => i.action === 'password_changed'));
    assert.ok(audRes.json.items.some((i) => i.action === 'policy_updated'));

    const bkRes = await fetch(`http://127.0.0.1:${port}/api/security/backup`, { headers: { Cookie: cookieNew } });
    assert.equal(bkRes.status, 200);
    const buf = Buffer.from(await bkRes.arrayBuffer());
    assert.equal(buf[0], 0x1f);
    assert.equal(buf[1], 0x8b);
  } finally {
    await app.close();
    await dirs.cleanup();
  }
});
