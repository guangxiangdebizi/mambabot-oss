import { lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { memoryTexts } from './memory-texts.js';

const dirs = { active: '', candidate: 'candidates', archived: 'archive' };
const idPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const front = /^---\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m;
const metadata = /^mambabot_v1: (.+)\r?$/m;
const managed = /<!-- mambabot:start -->[\s\S]*?<!-- mambabot:end -->/;
const conflict = () => { throw Object.assign(Error('原生记忆文件已更改、重名或不是普通文件，请刷新后重试'), { status: 409 }); };

function stat(path) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info?.isSymbolicLink()) conflict();
  return info;
}

function atomic(path, text) {
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, path);
}

function readCard(raw, id, status, mtimeMs, hash, existing) {
  const fm = raw.match(front);
  const header = fm?.index === 0 ? fm[1] : '';
  if (!header && /^---\r?\n/.test(raw) && !fm) conflict();
  const body = raw.slice(fm?.index === 0 ? fm[0].length : 0).trim().replace(/\r\n/g, '\n');
  if (!body) conflict();
  const metaLine = header.match(metadata)?.[1];
  const meta = metaLine ? JSON.parse(JSON.parse(metaLine)) : {};
  const name = header.match(/^name:\s*([^\r\n]+)/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const title = String(meta.title || name || body.match(/^# (.+)/m)?.[1] || id).slice(0, 120);
  const now = new Date(mtimeMs).toISOString();
  const card = {
    id, title, status, body,
    kind: ['profile', 'lesson', 'project', 'distilled', 'shared'].includes(meta.kind) ? meta.kind : 'shared',
    scope: meta.scope === 'shared' ? 'shared' : 'private',
    tags: Array.isArray(meta.tags) ? meta.tags : [], links: Array.isArray(meta.links) ? meta.links : [],
    pinned: Boolean(meta.pinned), projectId: meta.projectId || null, createdAt: meta.createdAt || now,
    validFrom: meta.validFrom || now, supersededBy: meta.supersededBy || null,
    provenance: meta.provenance || { actor: 'native', source: 'native' },
    history: [], version: Number(meta.version) || 1, updatedAt: meta.updatedAt || now,
  };
  card.rev = hash(card);
  if (existing?.scope === card.scope) card.history = existing.history || [];
  if (card.rev === existing?.rev && status === existing.status) {
    card.version = existing.version;
    card.updatedAt = existing.updatedAt;
  } else if (existing && existing.scope === card.scope) {
    card.version = existing.version + 1;
    card.updatedAt = now;
    card.history = [{ rev: existing.rev, version: existing.version, updatedAt: existing.updatedAt,
      title: existing.title, body: existing.body, actor: existing.provenance?.actor }, ...card.history].slice(0, 6);
  }
  return { card, header };
}

function encode(card, header) {
  const { body, history, ...meta } = card;
  const eol = header.includes('\r\n') ? '\r\n' : '\n';
  const line = 'mambabot_v1: ' + JSON.stringify(JSON.stringify(meta));
  let fields = header || ['name: ' + JSON.stringify(card.title), 'description: ' + JSON.stringify(card.title),
    'type: ' + (card.kind === 'profile' ? 'user' : 'project'), ''].join(eol);
  if (metadata.test(fields)) fields = fields.replace(metadata, () => line);
  else fields += line + eol;
  return { header: fields, raw: '---' + eol + fields + '---' + eol + eol + body.replace(/\n/g, eol) + eol };
}

// Native files are authoritative. Only the namespaced scalar belongs to us; leave all other YAML untouched.
export class NativeMemoryStore {
  constructor(dir, hash, texts = () => memoryTexts()) {
    if (!isAbsolute(dir)) throw Error('AW_MEMORY_DIR must be absolute');
    this.dir = dir;
    this.hash = hash;
    this.texts = texts;
    this.entries = new Map();
    for (const d of Object.values(dirs)) {
      const path = join(dir, d);
      if (!stat(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
      if (!stat(path).isDirectory()) conflict();
    }
  }

  scan(previous) {
    const entries = new Map();
    const cards = new Map();
    for (const [status, d] of Object.entries(dirs)) {
      const path = join(this.dir, d);
      if (!stat(path)?.isDirectory()) conflict();
      for (const name of readdirSync(path)) {
        if (!name.endsWith('.md') || name.toLowerCase() === 'memory.md') continue;
        const id = name.slice(0, -3);
        if (!idPattern.test(id)) continue;
        if (entries.has(id)) conflict();
        const file = join(path, name);
        const info = stat(file);
        if (!info?.isFile() || info.size > 1048576) conflict();
        const key = [file, info.mtimeMs, info.ctimeMs, info.size].join(':');
        const old = this.entries.get(id);
        if (old?.key === key && previous.has(id)) {
          entries.set(id, old);
          cards.set(id, previous.get(id));
          continue;
        }
        const raw = readFileSync(file, 'utf8');
        const { card, header } = readCard(raw, id, status, info.mtimeMs, this.hash, previous.get(id));
        entries.set(id, { file, raw, header, key });
        cards.set(id, card);
      }
    }
    this.entries = entries;
    return cards;
  }

  write(card, cards, remove = false) {
    if (!idPattern.test(card.id) || card.id === 'memory' || !Object.hasOwn(dirs, card.status)) conflict();
    const old = this.entries.get(card.id);
    const path = join(this.dir, dirs[card.status]);
    const file = join(path, card.id + '.md');
    if (!stat(this.dir)?.isDirectory() || !stat(path)?.isDirectory()) conflict();
    if (old && (!stat(old.file)?.isFile() || readFileSync(old.file, 'utf8') !== old.raw)) conflict();
    const index = stat(join(this.dir, 'MEMORY.md'));
    if (index && !index.isFile()) conflict();
    if (old?.file !== file && stat(file)) conflict();
    if (!remove) {
      const { raw, header } = encode(card, old?.header || '');
      atomic(file, raw);
      this.entries.set(card.id, { file, raw, header });
    } else this.entries.delete(card.id);
    if (old && (remove || old.file !== file)) unlinkSync(old.file);
    this.updateIndex(cards);
  }

  /** What a note is about: Claude Code names its notes by slug and says it in `description`. */
  labelOf(c) {
    if (/[^\x00-\x7f]/.test(c.title)) return c.title;
    const about = this.entries.get(c.id)?.header?.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '');
    return about ? (about.length > 34 ? about.slice(0, 33) + '…' : about) : c.title;
  }

  updateIndex(cards) {
    const file = join(this.dir, 'MEMORY.md');
    const original = stat(file) ? readFileSync(file, 'utf8') : '';
    const prefix = original.replace(managed, '').trimEnd();
    const entries = [...cards.values()].filter(c => c.status === 'active')
      .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
    const lines = [];
    for (const c of entries) {
      if (prefix.includes('(' + c.id + '.md)')) continue;
      const line = '- [' + this.labelOf(c).replace(/[\[\]\r\n<>]/g, ' ') + '](' + c.id + '.md)';
      const draft = [prefix, ...lines, line].join('\n');
      if (Buffer.byteLength(draft) > 12000 || draft.split('\n').length > 95) break;
      lines.push(line);
    }
    const left = entries.filter(c => !prefix.includes('(' + c.id + '.md)')).length - lines.length;
    if (left) lines.push(this.texts().older(left));
    const block = ['<!-- mambabot:start -->', ...lines, '<!-- mambabot:end -->'].join('\n');
    const next = managed.test(original) ? original.replace(managed, () => block) : original + (original ? '\n' : '') + block + '\n';
    if (original !== next) atomic(file, next);
  }
}
