// Self-healing Doctor diagnostics & onboarding readiness check (`GET /api/doctor`).
// Surfaces actionable pass/warn/fail items across runtime CLIs, credentials hygiene, host
// resources, Python3 PTY, BrowserOS, push channels, and SSH configuration.
import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import { freemem, totalmem } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SECRET_FILE } from './auth.js';

const execFileAsync = promisify(execFile);

async function probeBin(bin, args = ['--version']) {
  try {
    const res = await execFileAsync(bin, args, { timeout: 3000 });
    return { ok: true, out: String(res.stdout || res.stderr || '').trim().split('\n')[0].slice(0, 80) };
  } catch (err) {
    return { ok: false, out: err.message };
  }
}

export async function runDoctor({ cfg, runtimeList, notifications, machines, browser, clis = null }) {
  const checks = [];
  const runtimes = (runtimeList?.() || []).filter((r) => !r.agent); // one text to another platform is no engine of this one
  const availableRuntimes = runtimes.filter((r) => r.available);

  // 1. Node version
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({
    id: 'node',
    title: 'Node.js 运行时',
    status: nodeMajor >= 22 ? 'ok' : 'warn',
    detail: `v${process.versions.node}`,
    hint: nodeMajor >= 22 ? '' : '建议使用 Node.js 22+ 以获得完整原生 ESM 与性能支持',
  });

  // 2. Host memory headroom
  const freeMb = Math.round(freemem() / 1048576);
  const totalMb = Math.round(totalmem() / 1048576);
  checks.push({
    id: 'memory',
    title: '服务器可用内存',
    status: freeMb < 300 ? 'warn' : 'ok',
    detail: `可用 ${freeMb} MB / 总计 ${totalMb} MB`,
    hint: freeMb < 300 ? '可用内存偏低，建议降低并发上限或在不用时关闭云端浏览器' : '',
  });

  // 3. Available AI runtimes (drives `needsSetup` first-run onboarding state!)
  checks.push({
    id: 'runtimes',
    title: 'AI 引擎就绪状态',
    status: availableRuntimes.length > 0 ? 'ok' : 'fail',
    detail: availableRuntimes.length > 0
      ? `已就绪 ${availableRuntimes.length} / ${runtimes.length}（${availableRuntimes.map((r) => r.short || r.name).join('、')}）`
      : '尚未检测到可用的 AI 引擎（Claude Code / Codex / Antigravity）',
    hint: availableRuntimes.length > 0 ? '' : '请在服务器上登录至少一个 CLI（如 claude login / codex login），或在设置 › AI 服务里检查连接。',
  });

  // 3b. AI CLIs kept current (cli-updater.js): an update that keeps failing blocks new models.
  const cliProblems = clis?.problems?.() || [];
  if (clis) {
    checks.push({
      id: 'cli-updates',
      title: 'AI 命令行工具更新',
      status: cliProblems.length ? 'warn' : 'ok',
      detail: cliProblems.length
        ? cliProblems.map((p) => `${p.name}${p.host ? `（${p.host}）` : ''}：${p.message}`).join('；').slice(0, 300)
        : (clis.autoUpdate ? '自动跟随最新版本，新模型出来后几小时内可用' : '自动更新已关闭（AW_CLI_AUTO_UPDATE=0）'),
      hint: cliProblems.length ? '新版本没通过检查时会继续用旧版本，下一个新版本出来会再试；多半要等 MambaBot 更新适配。' : '',
    });
  }

  // 4. Plaintext initial-login-secret hygiene
  const hasInitialSecret = await access(join(cfg.configDir, SECRET_FILE)).then(() => true, () => false);
  checks.push({
    id: 'auth-secret',
    title: '登录密钥安全',
    status: hasInitialSecret ? 'warn' : 'ok',
    detail: hasInitialSecret ? '仍在使用首次生成的明文密钥文件（initial-login-secret）' : '已通过网页自定义密钥，初始明文文件已清理',
    hint: hasInitialSecret ? '建议前往「设置 › 登录与版本 › 登录密钥与已登录的浏览器」修改为个人专属密钥，系统会自动删除明文文件。' : '',
  });

  // 5. Python3 PTY bridge availability
  const py = await probeBin('python3', ['--version']);
  checks.push({
    id: 'pty',
    title: '交互式 PTY 终端支持',
    status: py.ok ? 'ok' : 'warn',
    detail: py.ok ? `已就绪（${py.out}）` : '未检测到 python3',
    hint: py.ok ? '' : '安装 python3 后即可在终端面板使用完整交互式 PTY 会话',
  });

  // 6. BrowserOS readiness
  checks.push({
    id: 'browser',
    title: '云端交互式浏览器',
    status: cfg.browserEnabled ? 'ok' : 'info',
    detail: cfg.browserEnabled ? `已配置（状态：${browser?.snapshot?.()?.state || 'off'}）` : '未配置 AW_BROWSER_BIN（按需可选）',
    hint: cfg.browserEnabled ? '' : '如需让 AI 操控真实浏览器，可在 site.env 中配置 AW_BROWSER_BIN。',
  });

  // 7. Outbound notification push channels
  const nCfg = notifications?.publicConfig?.();
  const activeCh = (nCfg?.channels || []).filter((c) => c.enabled !== false).length;
  const devices = nCfg?.pushDevices || 0;
  checks.push({
    id: 'push',
    title: '锁屏/手机主动外推通道',
    status: activeCh + devices > 0 ? 'ok' : 'info',
    detail: activeCh + devices > 0
      ? [activeCh && `已启用 ${activeCh} 个推送通道`, devices && `${devices} 台设备接收系统通知`].filter(Boolean).join('，')
      : '尚未配置外推通道（仅网页内通知）',
    hint: activeCh + devices > 0 ? '' : '可在「设置 › 连接与通知 › 服务端主动推送」打开「这台设备接收系统通知」，或添加 Bark / 飞书 / 钉钉 / 企微 / Telegram / ntfy，锁屏也不错过授权与报错。',
  });

  // 8. SSH hosts discovered
  const hosts = await machines?.hosts?.().catch(() => []) || [];
  checks.push({
    id: 'ssh',
    title: '远程 SSH 设备发现',
    status: 'info',
    detail: hosts.length ? `在 ~/.ssh/config（含 Include）发现 ${hosts.length} 个主机别名` : '未在 ~/.ssh/config 发现远程主机别名',
    hint: '',
  });

  return {
    checkedAt: new Date().toISOString(),
    needsSetup: availableRuntimes.length === 0,
    summary: {
      ok: checks.filter((c) => c.status === 'ok').length,
      warn: checks.filter((c) => c.status === 'warn').length,
      fail: checks.filter((c) => c.status === 'fail').length,
    },
    checks,
  };
}
