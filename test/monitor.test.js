import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Monitor, WINDOWS_SCRIPT, claudeSession, classify, codexSession, encodePowerShell, linuxScript, parseScan, redact, summarize,
} from '../src/monitor.js';

const FAKE_SSH = fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url));
const b64 = (lines) => Buffer.from(['{"cut in the middle', ...lines.map((l) => JSON.stringify(l))].join('\n')).toString('base64');
const SID = 'd488e7bc-9d55-4ceb-8cbe-ae4cb56654b0';

const claudeTail = [
  { type: 'user', sessionId: SID, cwd: 'C:\\work\\redact', message: { role: 'user', content: '训练 v0.3 并汇报 token=abcd1234' } },
  { type: 'assistant', sessionId: SID, cwd: 'C:\\work\\redact', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'python train.py --epochs 3' } }], stop_reason: 'tool_use' } },
  { type: 'user', sessionId: SID, message: { content: [{ type: 'tool_result', content: 'ok' }] } },
  { type: 'user', sessionId: SID, isMeta: true, message: { content: '<system-reminder>x</system-reminder>' } },
];

const WIN_SCAN = [
  '#< CLIXML',
  '@@H\tDEV-LAPTOP\tMicrosoft Windows 11 Home\t228035\t65291\t41698',
  `@@P\t3628\t2540\t1796341819\t105484\t234.4\tclaude.exe\tC:\\Users\\x\\.local\\bin\\claude.exe daemon run --json-path C:\\Users\\x\\.claude\\daemon.json`,
  `@@P\t16012\t3628\t1796387552\t72664\t12.8\tclaude.exe\tC:\\Users\\x\\.local\\bin\\claude.exe --bg-pty-host \\\\.\\pipe\\cc 200 50 -- claude.exe --session-id ${SID} -n dolphin`,
  `@@P\t440\t16012\t1796387552\t416984\t731.5\tclaude.exe\tC:\\Users\\x\\.local\\bin\\claude.exe --session-id ${SID} -n dolphin-lead --permission-mode auto --model claude-opus-5-5 "You are"`,
  '@@P\t15364\t440\t1796388019\t6304\t0\tbash.exe\t"C:\\Program Files\\Git\\bin\\bash.exe" -c "$__CLAUDE_MARK_PATH"',
  '@@P\t14276\t34564\t1796255398\t34804\t0.1\tnode.exe\t"E:\\NodeJS\\node.exe" C:\\Users\\x\\AppData\\Roaming\\npm/node_modules/@openai/codex/bin/codex.js exec -m gpt-6.2 --skip-git-repo-check',
  '@@P\t13748\t14276\t1796255398\t92052\t97.9\tcodex.exe\tC:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\bin\\codex.exe exec -m gpt-6.2',
  '@@P\t35236\t13748\t1796351139\t4368\t9.7\tcodex-code-mode-host.exe\t"C:\\x\\codex-code-mode-host.exe" --listen grpc+stdio://',
  '@@P\t41556\t9304\t1796329326\t64652\t10.7\tcodex.exe\tc:\\Users\\x\\.vscode\\extensions\\openai.chatgpt-26\\bin\\codex.exe app-server --analytics-default-enabled',
  '@@P\t29704\t24000\t1796200357\t51488\t183.5\tAntigravity IDE.exe\t"C:\\x\\Antigravity IDE.exe" --new-window',
  '@@P\t11532\t29704\t1796200361\t36028\t22.5\tAntigravity IDE.exe\t"C:\\x\\Antigravity IDE.exe" --type=gpu-process',
  '@@P\t31560\t12576\t1796220973\t67348\t7.5\tollama.exe\tC:\\x\\ollama.EXE serve',
  `@@S\tclaude\t1796403318\t7006705\tC:\\Users\\x\\.claude\\projects\\C--work-redact\\${SID}.jsonl\t${b64(claudeTail)}`,
  `@@S\tclaude\t1796400000\t1000\tC:\\Users\\x\\.claude\\projects\\C--work-other\\11111111-2222-3333-4444-555555555555.jsonl\t${b64([
    { type: 'user', sessionId: '11111111-2222-3333-4444-555555555555', cwd: 'C:\\work\\other', message: { content: [{ type: 'text', text: '修一下登录页' }] } },
    { type: 'assistant', sessionId: '11111111-2222-3333-4444-555555555555', message: { content: [{ type: 'text', text: '已修好。' }], stop_reason: 'end_turn' } },
  ])}`,
  '@@END',
  '<Objs Version="1.1.0.1">',
].join('\r\n');

test('scan output, process kinds and sessions (Windows)', () => {
  const scan = parseScan(WIN_SCAN, 'windows');
  assert.ok(scan.complete);
  assert.equal(scan.host.name, 'DEV-LAPTOP');
  assert.equal(scan.procs.length, 11);
  assert.equal(scan.sessions.length, 2);

  assert.equal(classify(scan.procs[0]), null, 'the daemon is not a session');
  assert.equal(classify(scan.procs[1]), null, 'the pty host is a wrapper');
  const lead = classify(scan.procs[2]);
  assert.deepEqual([lead.tool, lead.session, lead.name, lead.model, lead.mode], ['Claude Code', SID, 'dolphin-lead', 'claude-opus-5-5', '交互']);
  assert.equal(classify(scan.procs[3]), null, 'a shell Claude started is not an AI tool');
  assert.deepEqual([classify(scan.procs[4]).tool, classify(scan.procs[4]).mode], ['Codex', '非交互']);
  assert.equal(classify(scan.procs[6]), null);
  assert.equal(classify(scan.procs[7]).tool, 'Codex VS Code 扩展');
  assert.equal(classify(scan.procs[8]).tool, 'Antigravity');
  assert.equal(classify(scan.procs[10]).tool, 'Ollama');

  const now = 1796403400 * 1000;
  const first = summarize(scan, { now });
  assert.deepEqual(first.tools.map((t) => t.tool), ['Claude Code', 'Codex'], 'one row per tool instance; node → codex.exe is one row');
  const cc = first.tools[0];
  assert.equal(cc.state, 'working', 'session written a minute ago, mid tool call');
  assert.equal(cc.session.prompt, '训练 v0.3 并汇报 token=••••', 'credentials are masked');
  assert.equal(cc.session.action, 'Bash：python train.py --epochs 3');
  assert.equal(cc.cwd, 'C:\\work\\redact');
  assert.equal(first.tools[1].memMb, Math.round((34804 + 92052) / 1024), 'wrapper and child add up');
  assert.deepEqual(first.apps.map((a) => [a.tool, a.count]).sort(), [['Antigravity', 2], ['Codex VS Code 扩展', 1], ['Ollama', 1]]);
  assert.equal(first.sessions.length, 1, 'the session no process could be matched to');
  assert.equal(first.sessions[0].prompt, '修一下登录页');
  assert.equal(first.sessions[0].idle, true);
  assert.equal(first.tools[1].state, 'unknown', 'no CPU history yet, no session');

  // Two minutes later Codex used 30 CPU-seconds: busy.
  const later = parseScan(WIN_SCAN.replace('\t97.9\tcodex.exe', '\t127.9\tcodex.exe'), 'windows');
  const second = summarize(later, { now: now + 120000, prev: first.cpu });
  assert.equal(second.tools.find((t) => t.tool === 'Codex').state, 'working');
  assert.equal(second.tools.find((t) => t.tool === 'Codex').cpuPct, 25);
});

test('Linux processes are matched to sessions by working directory', () => {
  const tail = b64([
    { timestamp: '2026-12-04T10:30:08Z', type: 'turn_context', payload: { cwd: '/srv/app', model: 'gpt-6.2' } },
    { timestamp: '2026-12-04T10:30:09Z', type: 'event_msg', payload: { type: 'user_message', message: '跑一下测试' } },
    { timestamp: '2026-12-04T10:30:10Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["npm","test"]}' } },
  ]);
  const text = [
    '@@H\tcloud-host\tOpenCloudOS 9\t6823418\t3700\t1200',
    '@@P\t100\t1\t1796400000\t20000\t00:01:10\tclaude --resume abc\t/home/me/proj',
    '@@P\t200\t1\t1796400000\t20000\t5\t/usr/bin/node /usr/lib/node_modules/@openai/codex/bin/codex.js\t/srv/app',
    '@@P\t300\t1\t1796400000\t20000\t5\t/usr/bin/python3 /home/claude-svc/planner/api/server.py\t/home/claude-svc',
    `@@S\tcodex\t1796403300\t5000\t/home/me/.codex/sessions/2026/12/04/rollout-x.jsonl\t${tail}`,
    '@@END',
  ].join('\n');
  const scan = parseScan(text, 'linux');
  assert.equal(scan.procs[0].cpu, 70);
  assert.equal(scan.procs[0].name, 'claude');
  assert.equal(classify(scan.procs[2]), null, 'a path containing "claude" is not Claude');
  const sum = summarize(scan, { now: 1796403400 * 1000, localRuns: [{ pid: 100, title: '周报' }] });
  const codex = sum.tools.find((t) => t.tool === 'Codex');
  assert.equal(codex.session.prompt, '跑一下测试');
  assert.equal(codex.session.action, 'shell：npm test');
  assert.equal(codex.model, 'gpt-6.2');
  assert.equal(sum.tools.find((t) => t.tool === 'Claude Code').via, 'MambaBot 网页：周报');
});

test('session parsers and redaction', () => {
  const t = Buffer.from(b64([
    { type: 'user', sessionId: 'a', message: { content: '<command-name>/clear</command-name>' } },
    { type: 'last-prompt', lastPrompt: '上一条', sessionId: 'a' },
  ]), 'base64').toString();
  assert.equal(claudeSession(t).prompt, '上一条', 'falls back to last-prompt');
  const c = codexSession(Buffer.from(b64([
    { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: '完成了' } },
  ]), 'base64').toString());
  assert.deepEqual([c.idle, c.reply], [true, '完成了']);
  assert.equal(redact('key sk-ant-abcdefghijklmnop and ghp_abcdefghijklmnopqrstuvwxyz1234'), 'key •••• and ••••');
  assert.equal(redact('password: hunter2 x'), 'password: •••• x');
  assert.equal(redact('a'.repeat(300)).length, 160);
});

test('scan scripts are fixed text and fit on a Windows command line', () => {
  assert.ok(encodePowerShell(WINDOWS_SCRIPT).length < 12000);
  const sh = linuxScript({ claudeDirs: ['$HOME/.claude/projects', "/data/it's"], codexHomes: ['$HOME/.codex'] });
  assert.match(sh, /"\$HOME"\/'\.claude\/projects'/);
  assert.match(sh, /'\/data\/its'/, 'quotes cannot break out');
});

test('excluded hosts are never connected to, under any alias', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'aw-mon-'));
  try {
    const cfgFile = join(dir, 'ssh_config');
    await writeFile(cfgFile, [
      'Host corp-pc', '  HostName 127.0.0.1', '  Port 22001',
      'Host work-alias', '  HostName 127.0.0.1', '  Port 22001',
      'Host dev-laptop my-laptop', '  HostName 127.0.0.1', '  Port 22002',
      'Host gpu-box', '  HostName example.invalid',
      'Host *', '  ServerAliveInterval 30',
    ].join('\n'));
    const winOut = join(dir, 'laptop.win');
    await writeFile(winOut, WIN_SCAN);
    const log = join(dir, 'ssh.log');
    await writeFile(log, '');
    Object.assign(process.env, {
      FAKE_SSH_MAP: 'corp-pc=127.0.0.1:22001,work-alias=127.0.0.1:22001,dev-laptop=127.0.0.1:22002,my-laptop=127.0.0.1:22002',
      FAKE_SSH_LOG: log, FAKE_SSH_OUT_dev_laptop: winOut,
    });
    const mon = new Monitor({
      dataDir: dir, sshConfigPath: cfgFile, monitorSshBin: process.execPath, monitorSshPrefixArgs: [FAKE_SSH],
      monitorBashBin: process.execPath, monitorExclude: ['CORP-PC'], monitorCtlDir: dir, codexHome: '', claudeAccounts: [],
    }, { info() {}, warn() {}, error() {} });
    mon.localScript = ''; // `node -s` with no script: not a scan; the local machine shows as failed.
    await mon.tick();
    const snap = await mon.snapshot();
    assert.deepEqual(snap.excluded.map((e) => e.aliases.sort()), [['corp-pc', 'work-alias']]);
    const pc = snap.machines.find((m) => m.id === 'dev-laptop');
    assert.deepEqual(pc.aliases, ['dev-laptop', 'my-laptop']);
    assert.equal(pc.online, true);
    assert.equal(pc.os, 'windows');
    assert.equal(pc.tools[0].tool, 'Claude Code');
    assert.equal(snap.machines.find((m) => m.id === 'gpu-box').online, false);
    const called = (await readFile(log, 'utf8')).split('\n').filter(Boolean).map((l) => l.split('\t')[0]);
    assert.ok(called.includes('dev-laptop'));
    assert.ok(!called.includes('corp-pc') && !called.includes('work-alias') && !called.includes('my-laptop'), `connected to: ${called.join(', ')}`);
    await assert.rejects(mon.scanRemote('corp-pc', {}), /不在监控范围内/);
    mon.stop();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
