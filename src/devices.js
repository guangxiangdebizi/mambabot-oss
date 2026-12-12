// Unified Device Registry, Background Host Watchers & Local Antigravity Session Scanner:
// Reconciles the three formerly split device tables (`machines`, `remoteHosts/remoteSvcs`,
// and `monitor`) into one canonical per-host view, plus alert watchers via NotificationHub.
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';

export class DeviceRegistry {
  constructor({ dataDir, machines, remoteHosts, remoteSvcs, monitor, linkStats, notifications }) {
    this.dataDir = dataDir;
    this.watchersPath = join(dataDir, 'watchers.json');
    this.machines = machines;
    this.remoteHosts = remoteHosts;
    this.remoteSvcs = remoteSvcs;
    this.monitor = monitor;
    this.linkStats = linkStats;
    this.notifications = notifications;
    this.watchers = new Map(); // host -> { host, notifyOffline, notifyDone, lastOnline, createdAt }
  }

  async load() {
    const saved = await readJson(this.watchersPath, { watchers: [] });
    for (const w of Array.isArray(saved?.watchers) ? saved.watchers : []) {
      if (w?.host) this.watchers.set(w.host, w);
    }
  }

  async saveWatchers() {
    await ensurePrivateDir(this.dataDir);
    await writeJsonAtomic(this.watchersPath, { watchers: [...this.watchers.values()] });
  }

  async setWatcher(host, { enabled = true, notifyOffline = true, notifyDone = true } = {}) {
    const key = String(host || '').trim();
    if (!key) throw Object.assign(new Error('主机标识不能为空'), { status: 400 });
    if (!enabled) {
      this.watchers.delete(key);
      await this.saveWatchers();
      return { host: key, watched: false };
    }
    const rec = { host: key, notifyOffline: Boolean(notifyOffline), notifyDone: Boolean(notifyDone), createdAt: new Date().toISOString() };
    this.watchers.set(key, rec);
    await this.saveWatchers();
    return { ...rec, watched: true };
  }

  /** Evaluates active watchers against a fresh monitor snapshot, pushing offline transitions. */
  async checkWatchers(snap) {
    if (!this.watchers.size || !snap?.machines) return;
    let dirty = false;
    for (const m of snap.machines) {
      const w = this.watchers.get(m.id);
      if (!w) continue;
      if (w.notifyOffline && w.lastOnline === true && m.online === false) {
        this.notifications?.dispatch?.({
          kind: 'device_offline', severity: 'high',
          title: `设备掉线提醒：${m.label || m.id}`,
          body: m.error || 'SSH 心跳检测无响应',
        }).catch(() => {});
      }
      if (m.online !== undefined && m.online !== w.lastOnline) {
        w.lastOnline = m.online;
        dirty = true;
      }
    }
    if (dirty) await this.saveWatchers();
  }

  /** Scans local Antigravity CLI brain conversations active within the last 30 minutes. */
  async scanLocalAntigravity() {
    const roots = [
      join(homedir(), '.config', 'mambabot-antigravity', 'antigravity-cli', 'brain'),
      join(homedir(), '.gemini', 'antigravity', 'brain'),
    ];
    const cutoff = Date.now() - 30 * 60 * 1000;
    const active = [];
    for (const root of roots) {
      const ids = await readdir(root).catch(() => []);
      for (const id of ids.slice(0, 60)) {
        const logPath = join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
        const st = await stat(logPath).catch(() => null);
        if (!st || st.mtimeMs < cutoff) continue;
        active.push({
          id, tool: 'antigravity', updatedAt: st.mtime.toISOString(),
          active: Date.now() - st.mtimeMs < 2 * 60 * 1000, size: st.size,
        });
      }
    }
    return active.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 12);
  }

  /** Canonical unified device list combining monitor, SFTP machines, remote AI runtimes & watchers. */
  async snapshot() {
    const [monSnap, sshHosts, agyLocal] = await Promise.all([
      this.monitor?.snapshot ? this.monitor.snapshot().catch(() => null) : null,
      this.machines?.hosts ? this.machines.hosts().catch(() => []) : [],
      this.scanLocalAntigravity(),
    ]);
    await this.checkWatchers(monSnap);

    const byHost = new Map();
    const ensure = (host) => {
      let d = byHost.get(host);
      if (!d) {
        d = {
          host, name: host, online: null, error: null,
          sftp: null, remoteAi: null, monitor: null,
          watcher: this.watchers.get(host) || null,
        };
        byHost.set(host, d);
      }
      return d;
    };

    for (const h of sshHosts) ensure(h);
    for (const m of this.machines?.list?.() || []) {
      const d = ensure(m.host);
      d.name = m.name || d.name;
      d.sftp = { id: m.id, roots: m.roots, online: m.online };
      if (d.online === null && typeof m.online === 'boolean') d.online = m.online;
    }
    for (const r of this.remoteHosts?.list?.() || []) {
      const d = ensure(r.host);
      d.name = r.name || d.name;
      d.remoteAi = { host: r.host, name: r.name, online: r.online, tools: r.tools || {}, error: r.error || null };
      if (typeof r.online === 'boolean') d.online = r.online;
    }
    for (const mm of monSnap?.machines || []) {
      const d = ensure(mm.id);
      if (mm.label && d.name === d.host) d.name = mm.label;
      d.monitor = mm;
      if (typeof mm.online === 'boolean') d.online = mm.online;
      if (mm.error) d.error = mm.error;
    }

    return {
      devices: [...byHost.values()],
      sshHosts,
      localAntigravity: agyLocal,
      link: this.linkStats?.view?.() || null,
    };
  }
}
