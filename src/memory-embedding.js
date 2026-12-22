import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';

function normalize(row) {
  if (!row?.length || row.length > 8192 || !row.every(Number.isFinite)) throw Error('Invalid embedding');
  const norm = Math.sqrt(row.reduce((sum, n) => sum + n * n, 0));
  if (!Number.isFinite(norm) || !norm) throw Error('Empty embedding');
  return Float32Array.from(row, (x) => x / norm);
}

export function rankVectors(query, visible, cache, limit) {
  const hits = [];
  for (const { id, rev } of visible) {
    const entry = cache.get(id);
    if (entry?.rev !== rev || entry.vector.length !== query.length) continue;
    let score = 0;
    for (let i = 0; i < query.length; i++) score += query[i] * entry.vector[i];
    if (score > 0) hits.push({ id, score });
  }
  return hits.sort((a, b) => b.score - a.score).slice(0, limit);
}

export class MemoryEmbedding {
  constructor(root, namespace, request, isCurrent = () => true) {
    this.path = join(root, 'embeddings.json');
    this.namespace = namespace;
    this.request = request;
    this.isCurrent = isCurrent;
    this.cache = new Map();
    this.queue = Promise.resolve();
    this.cooldown = 0;
  }

  async load() {
    const saved = await readJson(this.path).catch(() => null);
    if (saved?.namespace !== this.namespace || !Array.isArray(saved.rows)) return;
    for (const [id, rev, bytes] of saved.rows) {
      const b = Buffer.from(bytes, 'base64');
      if (b.length % 4 || !b.length || b.length > 32768) continue;
      const vector = new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.length));
      if (vector.every(Number.isFinite)) this.cache.set(id, { rev, vector });
    }
  }

  indexed(cards) {
    return cards.filter(c => this.cache.get(c.id)?.rev === c.rev).length;
  }

  async search(query, visible, { limit }) {
    if (!visible.length || Date.now() < this.cooldown) return [];
    const signal = AbortSignal.timeout(1400);
    const run = async () => {
      signal.throwIfAborted();
      visible = visible.filter(this.isCurrent);
      if (!visible.length) return [];
      const missing = visible.filter(c => this.cache.get(c.id)?.rev !== c.rev);
      // Limit cold start cost; subsequent searches continue indexing the visible pool.
      const batch = missing.slice(0, 8);
      const result = await this.request('embeddings', {
        input: [query, ...batch.map(c => (c.title + '\n' + c.body).slice(0, 7000))],
      }, signal);
      const rows = result.data.sort((a, b) => a.index - b.index);
      if (rows.length !== batch.length + 1 || rows.some((r, i) => r.index !== i)) throw Error('Embedding count');
      const [q, ...vectors] = rows.map(r => normalize(r.embedding));
      if (vectors.some(v => v.length !== q.length)) throw Error('Embedding dimensions');
      signal.throwIfAborted();
      batch.forEach(({ id, rev }, i) => this.cache.set(id, { rev, vector: vectors[i] }));
      if (batch.length) {
        const rows = [...this.cache].map(([id, { rev, vector }]) => [id, rev, Buffer.from(vector.buffer).toString('base64')]);
        await writeJsonAtomic(this.path, { namespace: this.namespace, rows });
      }
      return rankVectors(q, visible, this.cache, limit);
    };
    const pending = this.queue.then(run);
    this.queue = pending.catch(() => { this.cooldown = Date.now() + 15000; });
    return pending;
  }
}
