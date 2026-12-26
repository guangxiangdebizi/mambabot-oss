import { once } from 'node:events';
import { DurableChild, HostConnection } from '../src/run-link.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sshFailure, connectionStage, remoteExit } from '../src/ssh-diagnostics.js';
import { explainRemote } from '../src/remote-meta.js';
import { fetchRemoteFile } from '../src/remote-show-file.js';
import { remoteNote } from '../src/runtimes.js';
import { failoverCause } from '../src/failover.js';

const handshake = 'Connection timed out during banner exchange\nConnection to 127.0.0.1 port 23662 timed out';
test('SSH failure stage is safe, shared and independent of display copy', async () => {
  for (const [stderr, stage, label] of [
    ['ssh: connect to host 127.0.0.1 port 23662: Connection refused\r\nConnection closed', 'refused', 'SSH 连接被拒绝'],
    [handshake, 'handshakeTimeout', 'SSH 握手超时'],
    ['user@host: Permission denied (publickey).', 'auth', 'SSH 认证失败'],
    ['Host key verification failed.', 'identity', 'SSH 主机身份验证失败'],
    ['ssh: Could not resolve hostname private.invalid', 'dns', '无法解析 SSH 主机名'],
    ['identity file /private/path not found', 'unknown', 'SSH 连接失败'],
  ]) {
    const res = { stderr, code: 255 };
    assert.deepEqual(sshFailure(res), { stage, detail: label });
    const observed = connectionStage(remoteExit(null, stderr, 255));
    const message = explainRemote('PC', stderr, 255);
    assert.equal(message, `暂时连不上「PC」。${label}。`);
    const cause = failoverCause({ status: 'error', remote: true, error: label, connectionStage: observed });
    assert.equal(cause?.kind, stage === 'unknown' ? undefined : 'offline');
    await assert.rejects(fetchRemoteFile({ sftp: async () => res }, { host: 'PC' }, '/work/report.md'), { message });
  }
  assert.equal(explainRemote('PC', 'API authentication failed', 1), null);
  assert.equal(sshFailure({ code: 1, stderr: 'remote open "/work/report": Permission denied' }), null);
  assert.equal(sshFailure({ code: -1, timedOut: true }), null);
  assert.equal(explainRemote('PC', 'MAMBABOT_NO_BIN codex', 127).includes('没有找到 codex'), true);
  const note = remoteNote({ name: 'PC' }, { remote: { connectionError: 'SSH 握手超时' } }).join('');
  assert.match(note, /SSH 握手超时/);
  assert.doesNotMatch(note, /机器离线/);
});

test('a durable transport failure retains the SSH stage even for clients that suppress stderr', async () => {
  const child = new DurableChild({ id: 'fixture', spec: {}, timing: { firstTries: 1 }, link: { connect: () => assert.fail('no network') } });
  const closed = once(child, 'close');
  child.stdout.resume();
  child.lost(child.conn, { code: 255, stderr: handshake });
  await closed;
  assert.deepEqual(child.outcome.failure, { stage: 'handshakeTimeout', detail: 'SSH 握手超时' });
  assert.equal(explainRemote('PC', '', 255, child), '暂时连不上「PC」。SSH 握手超时。');
});

test('only a transport terminal event can move a durable reply, regardless of CLI text or status', async () => {
  for (const [kind, code] of [['cli', 1], ['cli', 255], ['host', 255], ['lost', 255]]) {
    const child = new DurableChild({ id: 'fixture', timing: { graceMs: -1 }, link: { connect: () => (kind === 'lost' ? Object.assign(new HostConnection(), { destroy() {} }) : assert.fail('no network')) } }); // a lost one is still looked for, to end it
    const closed = once(child, 'close');
    child.stdout.resume();
    const stderr = 'database connection refused\nMAMBABOT_LOST\n连不上数据库';
    child.onFrame({ op: 'err' }, Buffer.from(stderr));
    if (kind === 'cli') child.onFrame({ op: 'exit', code });
    if (kind === 'host') child.onFrame({ op: 'fail', code, text: 'MAMBABOT_GONE\n' });
    if (kind === 'lost') child.lost(child.conn, { code, stderr: handshake });
    await closed;
    child.detach();
    const outcome = remoteExit(child, stderr, code);
    assert.equal(outcome.kind, kind);
    const message = explainRemote('PC', stderr, code, child);
    if (kind === 'cli') assert.equal(message, null);
    if (kind === 'host') assert.doesNotMatch(message, /重启|断开太久/);
    const cause = failoverCause({ status: 'error', remote: true, error: message || stderr, connectionStage: connectionStage(outcome) });
    assert.equal(cause?.kind, kind === 'lost' ? 'offline' : undefined);
  }
});
