import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { client, until } from './helpers.js';
import { remoteRig } from './remote-rig.js';

test('Claude on another computer: checks never ask how much is used, and its login is renewed there', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-remote-claude-'));
  const [log, ends] = [join(dir, 'log'), join(dir, 'ends')];
  await writeFile(log, '');
  const soon = new Date(Date.now() + 20 * 3600_000).toISOString();
  await writeFile(ends, soon);
  const rig = await remoteRig({ env: { FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_ENDS: ends }, cfg: { claudeWebLogin: true } });
  try {
    const { app } = rig.ctx;
    const c = await client(rig.ctx);
    const asked = async (what) => (await readFile(log, 'utf8')).split('\n').filter((l) => l.startsWith(what)).length;
    await c.api('POST', '/api/remote-hosts', { host: 'pc1', name: '测试电脑' });
    await until(async () => (await c.api('GET', '/api/models')).runtimes.find((r) => r.id === 'claude@pc1')?.available, 'claude there');
    await c.api('POST', '/api/remote-hosts/pc1/check');
    assert.equal(await asked('get_usage'), 0);
    // The same account is signed in here and there: one reading is enough for both.
    const there = await c.api('GET', '/api/account?runtime=claude%40pc1');
    const here = await c.api('GET', '/api/account?runtime=claude');
    assert.deepEqual([there.usage.limits.map((l) => l.percent), here.fetchedAt === there.fetchedAt, await asked('get_usage')], [[9, 11], true, 1]);

    assert.equal(there.signIn.endsAt, null, 'a page does not wait for another computer');
    assert.deepEqual([there.signIn.step.where, there.signIn.step.command], ['在「测试电脑」上打开终端运行', 'claude auth login']);
    await app.claudeLogins.watch.check();
    assert.equal((await c.api('GET', '/api/account?runtime=claude%40pc1')).signIn.endsAt, soon);
    const notices = () => app.notifications.list().items.filter((n) => n.kind === 'sign_in_ends' && n.open === '~usage/claude%40pc1');
    assert.equal(notices().length, 1);
    await app.claudeLogins.watch.check();
    assert.equal(await asked('auth-status'), 4, 'each computer once, once more before saying so, then not again today');

    const login = async () => (await c.api('GET', '/api/claude-login')).login;
    const at = (phase) => until(async () => { const l = await login(); return l.phase === phase && l; }, phase);
    await c.api('POST', '/api/claude-login', { action: 'start', runtime: 'claude@pc1' });
    assert.match((await at('awaiting_code')).url, /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    await assert.rejects(c.api('POST', '/api/claude-login', { action: 'start', runtime: 'claude' }), /另一个账号正在登录/);
    await c.api('POST', '/api/claude-login', { action: 'code', code: 'good-code#state' });
    assert.deepEqual([(await at('done')).runtime, (await login()).email], ['claude@pc1', 'owner@example.test']);
    await until(() => notices().every((n) => n.read), 'taken back');
    assert.ok(Date.parse((await c.api('GET', '/api/account?runtime=claude%40pc1')).signIn.endsAt) > Date.now() + 29 * 86400_000);
  } finally {
    await rig.end();
    await rm(dir, { recursive: true, force: true });
  }
});
