import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDirs, startApp } from './helpers.js';

const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

/** An app with one computer `pc1` whose `claude`, `codex` and `agy` are the fake CLIs. */
export async function remoteRig(extra = {}) {
  const dirs = await makeDirs();
  const sshConfig = join(dirs.root, 'ssh_config');
  await writeFile(sshConfig, 'Host pc1\n');
  const remoteHome = join(dirs.root, 'remote');
  const saved = { ...process.env };
  Object.assign(process.env, {
    FAKE_REMOTE_HOME: remoteHome, FAKE_REMOTE_CLAUDE: fixture('fake-claude.mjs'), FAKE_REMOTE_CODEX: fixture('fake-codex.mjs'),
    FAKE_REMOTE_AGY: fixture('fake-gemini.mjs'), FAKE_REMOTE_OFFLINE: '', FAKE_SFTP_ROOT: '/', CODEX_HOME: dirs.root, ...extra.env,
  });
  const cfg = {
    remoteSshBin: process.execPath, remoteSshPrefixArgs: [fixture('fake-remote-ssh.mjs')], sshConfigPath: sshConfig,
    sftpBin: process.execPath, sftpPrefixArgs: [fixture('fake-sftp.mjs')], monitorEnabled: false,
    runLinkTiming: { retryMs: 100, retryMaxMs: 300 }, ...extra.cfg,
  };
  const rig = { dirs, cfg, home: join(remoteHome, 'pc1'), ctx: await startApp(dirs, cfg) };
  rig.restart = async () => { await rig.ctx.app.close(); rig.ctx = await startApp(dirs, cfg); };
  rig.end = async () => {
    await rig.ctx.app.close();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    await dirs.cleanup();
  };
  return rig;
}
