// Append-only cross-conversation security & operations audit trail (<dataDir>/audit.jsonl).
// Records approvals, policy overrides, password changes, session revocations, and backups.
import { appendFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, writeAtomic } from './fsutil.js';

const MAX_ITEMS = 1000;

// Mask values, not the entire operation. A long quoted value can extend past the
// display limit, so filter before clipping (also for summaries saved by older versions).
const FIELD = /(?:\b(?:pass(?:word|wd)?|(?:access|refresh|id)?[_-]?token|(?:client[_-]?)?secret|api[_-]?key|session[_-]?id|authorization|cookie)|密码|口令|密钥|验证码|授权码|令牌|邀请码)/;
const VALUE = /"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|(?:bearer|basic)\s+[^\s,;]+|[^\s,;&，；}]+/;
const ASSIGNMENT = new RegExp(String.raw`(${FIELD.source}["']?\s*[:：=]\s*|--${FIELD.source}\s+)(?:${VALUE.source})`, 'gi');

function auditSummary(text) {
  return String(text || '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '••••')
    .replace(/\b(?:set-cookie|cookie)\s*[:=][^\r\n]*/gi, '[Cookie 已隐藏]')
    .replace(ASSIGNMENT, '$1••••')
    .replace(/(\bbearer\s+|远程注销设备会话\s+)\S+/gi, '$1••••')
    .replace(/(\b[\w+.-]{1,24}:\/\/)[^/\s@]+@/gi, '$1••••@')
    .replace(/(\bhttps?:\/\/[^\s?#]+)[?#]\S+/gi, '$1…')
    .replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, 260).toWellFormed();
}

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
    for (const row of this.items) if (row?.summary) row.summary = auditSummary(row.summary);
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
      summary: auditSummary(summary),
      ...(ip ? { ip: String(ip).slice(0, 64) } : {}),
    };
    this.items.push(entry);
    if (this.items.length > MAX_ITEMS) {
      this.items = this.items.slice(-MAX_ITEMS);
      const full = `${this.items.map((x) => JSON.stringify(x)).join('\n')}\n`;
      this.writeChain = this.writeChain.catch(() => {}).then(() => writeAtomic(this.path, full));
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
