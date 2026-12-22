import { join } from 'node:path';
import { readJson, writeJsonAtomic } from './fsutil.js';
import { MemoryEmbedding } from './memory-embedding.js';
import { MemoryCompiler } from './memory-compiler.js';

const fail = (message, status = 400) => { throw Object.assign(Error(message), { status }); };
const defaults = {
  semanticSearch: false, compiler: false, base: '', embeddingModel: '', compilerModel: '', days: 7,
};

function allowedBases(raw) {
  const out = [];
  for (const s of raw.split(',').filter(Boolean)) {
    const u = new URL(s.trim());
    if (u.username || u.password || u.search || u.hash ||
        (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(u.hostname)))) {
      fail('AW_MEMORY_AI_BASES 必须是可信 HTTPS 地址或本机回环地址');
    }
    out.push(u.href.replace(/\/+$/, ''));
  }
  return out;
}

export class MemoryAutomation {
  constructor(hub, enabled, broadcast, { bases = process.env.AW_MEMORY_AI_BASES || '',
    key = process.env.AW_MEMORY_AI_KEY || '', fetcher = fetch } = {}) {
    this.hub = hub;
    this.enabled = enabled;
    this.broadcast = broadcast;
    this.path = join(hub.root, 'automation.json');
    this.bases = allowedBases(bases);
    this.key = key;
    this.fetcher = fetcher;
    this.compiler = new MemoryCompiler(hub, (...args) => this.request(...args));
    this.settings = { ...defaults };
    this.abort = new AbortController();
  }

  async start() {
    await this.compiler.load();
    const saved = await readJson(this.path, {});
    if (this.bases.includes(saved.base)) await this.configure(saved, false);
    this.timer = setInterval(() => this.tick().catch(() => {}), 60000);
    this.timer.unref();
  }

  async tick() {
    if (this.enabled() && this.settings.compiler && !this.compiler.busy &&
      Date.now() - this.compiler.state.lastRun >= this.settings.days * 86400000) await this.act('scan');
  }

  stop() {
    clearInterval(this.timer);
    this.abort.abort();
    this.hub.setSemanticProvider(null);
  }

  status() {
    const cards = this.hub.list({ scope: 'shared' });
    return {
      settings: this.settings, bases: this.bases, indexed: this.embedding?.indexed(cards) || 0, total: cards.length,
      ...this.compiler.state, busy: this.compiler.busy, error: this.error || '',
    };
  }

  async configure(input, save = true) {
    if (this.saving) fail('正在保存配置', 409);
    const config = {
      semanticSearch: input.semanticSearch === true, compiler: input.compiler === true,
      days: [1, 3, 7, 14].includes(input.days) ? input.days : 7,
      base: String(input.base || ''), compilerModel: String(input.compilerModel || '').trim(),
      embeddingModel: String(input.embeddingModel || '').trim(),
    };
    if ((config.base || config.semanticSearch || config.compiler) && !this.bases.includes(config.base)) fail('请选择服务器允许的服务地址');
    if (config.semanticSearch && !config.embeddingModel) fail('请输入向量模型名');
    if (config.compiler && !config.compilerModel) fail('请输入编译模型名');
    if (config.compilerModel.length > 128 || config.embeddingModel.length > 128) fail('模型名过长');
    this.saving = true;
    try {
      if (save) await writeJsonAtomic(this.path, config);
      this.abort.abort();
      this.abort = new AbortController();
      this.settings = config;
      this.hub.setSemanticProvider(null);
      this.embedding = null;
      if (config.semanticSearch) {
        const embed = new MemoryEmbedding(this.hub.root, JSON.stringify([config.base, config.embeddingModel]),
          (...args) => this.request(...args), c => this.embedding === embed && this.hub.get(c.id, { external: true })?.rev === c.rev);
        await embed.load();
        this.embedding = embed;
        this.hub.setSemanticProvider((q, pool, opts) => this.enabled()
          ? embed.search(q, pool.filter(c => c.scope === 'shared'), opts) : []);
      }
    } finally { this.saving = false; }
  }

  async request(path, body, signal) {
    const cfg = this.settings;
    const model = path === 'embeddings' ? cfg.embeddingModel : cfg.compilerModel;
    if (!this.enabled() || !this.bases.includes(cfg.base) || !model) fail('请先配置可信的模型服务');
    const response = await this.fetcher(cfg.base + '/' + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([this.abort.signal, signal]),
      headers: { 'Content-Type': 'application/json', ...(this.key ? { Authorization: 'Bearer ' + this.key } : {}) },
      body: JSON.stringify({ model, ...body }),
    });
    if (!response.ok) fail('模型服务未返回成功状态', 502);
    return response.json();
  }

  async act(action, id) {
    if (action === 'scan' && (!this.enabled() || !this.settings.compilerModel || !this.settings.base)) {
      fail('请先启用记忆中心并保存编译模型配置');
    }
    try {
      this.hub.refreshNative();
      await this.compiler.act(action, id, AbortSignal.any([this.abort.signal, AbortSignal.timeout(45000)]));
      this.error = '';
    } catch (err) {
      if (action === 'scan') this.error = '本次巡检未完成，请检查服务地址、模型与授权。';
      if (err.status) throw err;
      fail(this.error || '处理失败，请刷新后重试。', 502);
    } finally { this.broadcast(); }
  }
}
