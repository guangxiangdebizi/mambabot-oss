import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AuditLog } from '../src/audit.js';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return new AuditLog(dir);
}

test('audit saves and returns masked summaries, retaining the event and its context', async (t) => {
  const log = await fixture(t);
  const data = { action: 'approval', actor: 'owner', tool: 'Write', decision: 'allow', convId: 'chat' };
  for (const summary of [
    '更新 api_key=DEMO_VALUE password="two DEMO_VALUE words" 完成',
    '更新 {"accessToken":"DEMO_VALUE","client_secret":"DEMO_VALUE"} 完成',
    '更新 Authorization: Bearer DEMO_VALUE\nCookie: a=DEMO_VALUE; b=DEMO_VALUE\r\n完成',
    '更新 --token DEMO_VALUE --password \'DEMO_VALUE with spaces\' 完成',
    '更新 密码：DEMO_VALUE，验证码=DEMO_VALUE 完成',
    '更新 https://DEMO_VALUE@example.invalid/path?query=DEMO_VALUE 完成',
  ]) {
    const item = await log.record({ ...data, summary });
    assert.ok(!item.summary.includes('DEMO_VALUE'));
    assert.match(item.summary, /^更新 .*完成$/);
    assert.doesNotMatch(item.summary, /[\n\r]/);
    assert.deepEqual(log.list(1)[0], item);
    const { ts, summary: _, ...meta } = item;
    assert.deepEqual(meta, data);
    assert.ok(Date.parse(ts));
  }
  const stored = await readFile(log.path, 'utf8');
  assert.ok(!stored.includes('DEMO_VALUE'));
  assert.deepEqual(stored.trim().split('\n').map(line => JSON.parse(line)), log.list().reverse());
  await log.load();
  assert.deepEqual(log.list(), stored.trim().split('\n').reverse().map(line => JSON.parse(line)));
});

test('loading old audit summaries filters the display without rewriting the log', async (t) => {
  const log = await fixture(t);
  const old = JSON.stringify({ action: 'approval', summary: '确认 secret=DEMO_VALUE' }) + '\n';
  await writeFile(log.path, old);
  await log.load();
  assert.ok(!log.list()[0].summary.includes('DEMO_VALUE'));
  assert.equal(await readFile(log.path, 'utf8'), old);
  const plain = '修改登录密钥（并注销其他 2 个设备） Claude → Codex，200 tokens';
  assert.equal((await log.record({ summary: plain })).summary, plain);
  const long = (await log.record({ summary: '更新 password="' + 'DEMO_VALUE '.repeat(40) + '" 完成' })).summary;
  assert.ok(!long.includes('DEMO_VALUE'));
  assert.match(long, /完成$/);
  const clipped = (await log.record({ summary: '字'.repeat(259) + '🌍' })).summary;
  assert.ok(clipped.length <= 260 && clipped.isWellFormed());
});
