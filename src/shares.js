import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { pathTo } from './store.js';
import { ownParts } from './translate-meta.js';

// Read-only share links. A share is a snapshot of the conversation's current branch taken
// when the owner shares (or refreshes) it, so later messages never leak into an old link.
// Only message text goes in: no attachment files, tool inputs/outputs, approval details or
// session ids. Anyone with the unguessable token can read it; the owner can revoke it.

export const TOKEN_RE = /^[A-Za-z0-9_-]{22,64}$/;
const MAX_SHARES = 200;
const LIVE = new Set(['running', 'stopping']);

const names = (attachments) => (attachments || []).map((a) => String(a.name || '附件'));

export function buildSnapshot(conv) {
  const messages = [];
  const mediaIds = new Set();
  const push = (role, texts, tools, attachments, createdAt, files = [], media = null) => {
    const text = texts.join('\n\n').trim();
    if (text || tools || attachments.length || files.length) {
      const item = { role, text, tools, attachments, createdAt };
      if (files.length) item.files = files;
      if (media && Object.keys(media).length) item.media = media;
      messages.push(item);
    }
  };
  for (const m of pathTo(conv, conv.leafId)) {
    if (m.role === 'assistant' && LIVE.has(m.status)) continue;
    // A follow-up Claude received mid-reply splits the reply where it arrived.
    let texts = [];
    let tools = 0;
    let files = [];
    const media = {};
    if (m.role === 'assistant' && m.media && typeof m.media === 'object') {
      for (const [ref, att] of Object.entries(m.media)) {
        if (att?.id) { media[ref] = att.id; mediaIds.add(att.id); }
      }
    }
    for (const p of ownParts(m)) {
      if (p.type === 'text') texts.push(p.text || '');
      else if (p.type === 'tool') tools += 1;
      else if (p.type === 'file' && p.attachment?.id) {
        mediaIds.add(p.attachment.id);
        files.push({
          id: p.attachment.id, name: String(p.attachment.name || '文件'),
          caption: String(p.caption || ''), image: Boolean(p.attachment.image), size: Number(p.attachment.size) || 0,
        });
      } else if (p.type === 'followup' && !p.undelivered) {
        push('assistant', texts, tools, [], m.createdAt, files, media);
        push('user', [p.text || ''], 0, names(p.attachments), p.createdAt);
        texts = [];
        tools = 0;
        files = [];
      }
    }
    push(
      m.role === 'user' ? 'user' : 'assistant', texts, tools,
      m.role === 'user' ? names(m.attachments) : [], m.createdAt,
      m.role === 'assistant' ? files : [], m.role === 'assistant' ? media : null,
    );
  }
  return { messages, mediaIds: [...mediaIds] };
}

export function snapshot(conv) {
  return buildSnapshot(conv).messages;
}

export class ShareStore {
  constructor(dataDir) {
    this.path = join(dataDir, 'shares.json');
    this.items = new Map();
  }

  async load() {
    const saved = await readJson(this.path, { shares: [] });
    for (const s of saved.shares || []) if (TOKEN_RE.test(s.token || '')) this.items.set(s.token, s);
  }

  save() {
    return writeJsonAtomic(this.path, { shares: [...this.items.values()] });
  }

  isExpired(s) {
    return Boolean(s?.expiresAt && Date.parse(s.expiresAt) <= Date.now());
  }

  summary(s) {
    return {
      token: s.token, convId: s.convId, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt,
      expiresAt: s.expiresAt || null, expired: this.isExpired(s),
      messageCount: s.messages.length, mediaCount: Array.isArray(s.mediaIds) ? s.mediaIds.length : 0,
    };
  }

  list() {
    return [...this.items.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((s) => this.summary(s));
  }

  forConv(convId) {
    for (const s of this.items.values()) if (s.convId === convId) return s;
    return null;
  }

  get(token) {
    if (!TOKEN_RE.test(token || '')) return null;
    const s = this.items.get(token) || null;
    if (!s || this.isExpired(s)) return null;
    return s;
  }

  allowsMedia(token, uploadId) {
    const s = this.get(token);
    return Boolean(s && uploadId && Array.isArray(s.mediaIds) && s.mediaIds.includes(uploadId));
  }

  /** Creates the conversation's link, or refreshes its snapshot (same link). */
  async upsert(conv, { expiresInHours = undefined } = {}) {
    const { messages, mediaIds } = buildSnapshot(conv);
    if (!messages.length) throw new Error('这个对话还没有可以分享的内容');
    const now = new Date().toISOString();
    let s = this.forConv(conv.id);
    if (!s) {
      if (this.items.size >= MAX_SHARES) throw new Error(`最多同时分享 ${MAX_SHARES} 个对话`);
      s = { token: randomBytes(18).toString('base64url'), convId: conv.id, createdAt: now, expiresAt: null };
      this.items.set(s.token, s);
    }
    let expiresAt = s.expiresAt ?? null;
    if (expiresInHours !== undefined) {
      const hrs = Number(expiresInHours);
      expiresAt = (expiresInHours !== null && expiresInHours !== '' && Number.isFinite(hrs) && hrs > 0)
        ? new Date(Date.now() + Math.min(8760, Math.max(0.0001, hrs)) * 3600 * 1000).toISOString()
        : null;
    }
    Object.assign(s, { title: conv.title || '对话', updatedAt: now, expiresAt, messages, mediaIds });
    await this.save();
    return s;
  }

  async remove(token) {
    if (!this.items.delete(token)) return false;
    await this.save();
    return true;
  }

  async removeForConv(convId) {
    const s = this.forConv(convId);
    if (s) await this.remove(s.token);
  }
}
