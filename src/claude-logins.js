// The Claude accounts signed in here and on the owner's other computers: when each login ends
// (sign-in-watch.js), and how to sign in again.
//
// By default the page names the command to run on that computer. Going through it on the page
// (claude-login.js) is for whoever runs MambaBot for themselves and turns it on (AW_CLAUDE_WEB_LOGIN):
// Anthropic does not permit other developers' applications to offer a Claude.ai login, while anybody
// may sign in to the unmodified CLI with their own account
// (https://code.claude.com/docs/en/legal-and-compliance, read 2026-12-26).
import { spawn } from 'node:child_process';
import { claudeEnv } from './claude-accounts.js';
import { ClaudeLogin } from './claude-login.js';
import { loginStep } from './login-step.js';
import { usageServiceOf } from './plan-usage.js';
import { managedSpawnOptions } from './proc.js';
import { catalogKey } from './runtimes.js';
import { SignInWatch } from './sign-in-watch.js';

const PIPES = ['pipe', 'pipe', 'pipe'];
/** The address goes to the page: no sign-in window on the screen of the computer it is for. */
const noBrowser = (windows) => ({ BROWSER: windows ? 'where' : 'true' });

/** @param tasksOn  (runtime id) => how many scheduled tasks run on that account */
export async function createClaudeLogins({ cfg, log, rt, notifications, tasksOn }) {
  const serviceOf = (id) => {
    const svc = usageServiceOf(rt, id);
    return svc?.signInEnds ? svc : null;
  };
  const watch = await new SignInWatch({
    dataDir: cfg.dataDir, notifications, log, tasks: tasksOn, onPage: cfg.claudeWebLogin,
    logins: () => rt.runtimeList().filter((r) => r.available && serviceOf(r.id))
      .map((r) => ({ id: r.id, name: r.short || r.name, near: !r.machine, ends: (how) => serviceOf(r.id).signInEnds(how) })),
  }).load();

  const login = new ClaudeLogin({
    log,
    spawn: (id, args) => {
      const r = rt.resolveRuntime(id);
      const all = [...cfg.claudePrefixArgs, ...args];
      if (r.machine) {
        const env = { NO_COLOR: '1', ...noBrowser(rt.remoteHosts.osOf(r.machine) === 'windows') };
        return rt.remoteHosts.spawner(r.machine, 'claude', { dropPrefix: cfg.claudePrefixArgs, env })(cfg.claudeBin, all, { stdio: PIPES });
      }
      const env = claudeEnv(rt.dirOf(r.account), noBrowser(process.platform === 'win32'));
      return spawn(cfg.claudeBin, all, managedSpawnOptions({ cwd: cfg.claudeCwd, env, stdio: PIPES }));
    },
    onSignedIn: async (id) => {
      const r = rt.resolveRuntime(id);
      const svc = serviceOf(id);
      const before = await svc.signInEnds().catch(() => null);
      svc.signedInAt = Date.now();
      await svc.probe();
      if (r.machine) await rt.remoteSvcs.refresh(catalogKey(r), { force: true, manual: true });
      // Some versions say it went well when the new login could not be saved.
      const ends = await svc.signInEnds({ again: true });
      if (before && ends && ends <= before) throw new Error('CLI 没有存下新的登录，可能是磁盘满了或配置目录写不进去');
      watch.check().catch((err) => log.warn('登录到期检查失败', err.message));
      const email = svc.info()?.account?.email;
      if (!email) throw new Error('CLI 说还没有登录');
      return { email };
    },
  });
  /** For the usage page: when the login ends and how to renew it; null for other services. */
  const signInOf = async (id) => {
    if (!serviceOf(id)) return null;
    const { machine, account } = rt.resolveRuntime(id);
    const ends = await watch.endsOf(id);
    return {
      endsAt: ends && new Date(ends).toISOString(),
      onPage: Boolean(cfg.claudeWebLogin),
      step: loginStep('claude', machine ? { machine: rt.remoteSvcs.nameOf(machine) } : { bin: cfg.claudeBin, dir: rt.dirOf(account) }),
    };
  };

  /** Whom the page may sign in again: { email }, null when that is no Claude account. */
  const accountOf = async (id) => {
    const svc = serviceOf(id);
    if (!svc) return null;
    if (!cfg.claudeWebLogin) throw new Error('这里没有打开网页登录，请在那台电脑上用命令登录');
    const known = await svc.get();
    if (!svc.takesLogin) throw new Error(`那里的 Claude Code ${known?.version || ''} 太旧，更新之后才能在网页里登录`);
    return { email: known.account?.email || null };
  };
  return { watch, login, signInOf, accountOf };
}
