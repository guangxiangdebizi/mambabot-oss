// Connects browser takeover (takeover.js) to what the server already has: how computers are
// reached, who is asking, and how the owner is told.
import { TakeoverHub } from './takeover.js';
import { Tunnels } from './takeover-tunnel.js';

export function createTakeover({ cfg, log, remoteHosts, machines, notifications, runs }) {
  const computers = () => [...remoteHosts.list(), ...machines.list()].filter((c) => c.host);
  const nameOf = (host) => (host ? computers().find((c) => c.host === host)?.name || host : '服务器');
  const hub = new TakeoverHub({
    log,
    tunnels: new Tunnels({
      ssh: { bin: cfg.takeoverSshBin || remoteHosts.sshBin, prefixArgs: remoteHosts.sshPrefixArgs || [], osOf: (host) => remoteHosts.osOf(host) },
    }),
    hosts: () => [...new Set(computers().map((c) => c.host))],
    contextOf: (runId) => {
      const run = [...runs.active.values()].find((r) => r.id === runId);
      return run ? { convId: run.conv.id, host: run.remote?.host || null } : {};
    },
    notify: (item) => notifications.dispatch({
      kind: 'takeover', severity: 'high', title: `需要你操作：${item.label}`,
      body: `${nameOf(item.host)} · ${item.reason}`, convId: item.convId, subject: `takeover:${item.id}`,
    }),
  });
  hub.on('change', () => {
    for (const item of hub.list()) if (item.state !== 'waiting') notifications.resolve(`takeover:${item.id}`).catch(() => {});
  });
  return hub;
}
