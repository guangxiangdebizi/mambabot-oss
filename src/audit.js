// Append-only cross-conversation security & operations audit trail (<dataDir>/audit.jsonl).
// Records approvals, policy overrides, password changes, session revocations, and backups.
import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir } from './fsutil.js';

const MAX_ITEMS = 1000;

export class AuditLog {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'audit.jsonl');
    this.items = [];
    this.writeChain = Promise.resolve();
  }

  async load() {
    await ensurePrivateDir(this.dir);
    const raw = await readFile(this.path, 'utf8').catch(() => '');
    const rows = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* skip */ }
    }
    this.items = rows.slice(-MAX_ITEMS);
  }

  async record({ action, actor = 'owner', convId = null, projectId = null, tool = null, decision = null, summary = '', ip = null } = {}) {
    const entry = {
      ts: new Date().toISOString(),
      action: String(action || 'event').slice(0, 48),
      actor: String(actor || 'owner').slice(0, 48),
      ...(convId ? { convId } : {}),
      ...(projectId ? { projectId } : {}),
      ...(tool ? { tool: String(tool).slice(0, 64) } : {}),
      ...(decision ? { decision: String(decision).slice(0, 32) } : {}),
      summary: String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 260),
      ...(ip ? { ip: String(ip).slice(0, 64) } : {}),
    };
    this.items.push(entry);
    if (this.items.length > MAX_ITEMS) {
      this.items = this.items.slice(-MAX_ITEMS);
      const full = `${this.items.map((x) => JSON.stringify(x)).join('\n')}\n`;
      this.writeChain = this.writeChain.catch(() => {}).then(() => writeFile(this.path, full, { mode: 0o600 }));
    } else {
      this.writeChain = this.writeChain.catch(() => {}).then(() => appendFile(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 }));
    }
    await this.writeChain;
    return entry;
  }

  list(limit = 100) {
    const n = Math.max(1, Math.min(300, Number(limit) || 100));
    return this.items.slice(-n).reverse();
  }
}
