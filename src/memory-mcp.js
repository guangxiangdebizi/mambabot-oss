// MCP tool definitions & dispatcher for Collaborative Wiki Memory Hub.
// Extracted from memory-hub.js to keep modules concise (<= 600 lines) and strictly acyclic.

export const MEMORY_KINDS = ['profile', 'project', 'lesson', 'distilled', 'shared'];
export const MEMORY_SCOPES = ['shared', 'private'];
export const MEMORY_STATUSES = ['active', 'candidate', 'archived'];

export const MEMORY_TOOLS = [
  {
    name: 'memory_list',
    description: '列出 MambaBot 共享协作 Wiki 记忆库的卡片索引（支持按类型/状态筛选，跨设备与跨 Claude/Codex/Antigravity 共享）。',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: MEMORY_KINDS }, status: { type: 'string', enum: MEMORY_STATUSES } }, additionalProperties: false },
  },
  {
    name: 'memory_read',
    description: '按 id 读取某张共享记忆卡的完整 Markdown 正文、来源溯源、修订版本以及 [[wikilink]] 出链与反向链接。',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: '记忆卡 id' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'memory_search',
    description: '混合检索共享 Wiki 记忆库（BM25F 分字段加权 + 中文分词 + 可选 1-hop [[wikilink]] 双链图谱扩展）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词' },
        kind: { type: 'string', enum: MEMORY_KINDS },
        limit: { type: 'number' },
        wikiGraph: { type: 'boolean', description: '可选：是否开启 1-hop 双链图谱扩展' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_upsert',
    description: '新建或更新一张共享 Wiki 记忆卡（支持正文 [[slug]] 双链、乐观锁 baseRev 防覆盖、supersedes 替代过期旧卡与跨设备同步）。所有者立规矩、改规矩、纠正你，或定下项目决策时当轮就调用，不必等他说“记住”；先 memory_search，有相关卡就更新原卡。一次性的要求不记。写入后其他对话下一条消息就会收到。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '短英文 slug，如 owner-preferences、project-foo' },
        title: { type: 'string' }, kind: { type: 'string', enum: MEMORY_KINDS },
        scope: { type: 'string', enum: MEMORY_SCOPES }, status: { type: 'string', enum: ['active', 'candidate'] },
        pinned: { type: 'boolean' }, tags: { type: 'array', items: { type: 'string' } }, links: { type: 'array', items: { type: 'string' } },
        body: { type: 'string', description: '精炼的 Markdown 内容，可用 [[slug]] 引用其他卡片' },
        baseRev: { type: 'string', description: '可选：更新时传入上次读到的 rev 防并发覆盖' },
        supersedes: { type: 'string', description: '可选：被本卡替代并归档的旧记忆卡 id' },
      },
      required: ['title', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_archive',
    description: '归档一张不再适用的记忆卡（软归档，保留记录防误删）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
];

export const MEMORY_LINT_TOOL = {
  name: 'memory_lint',
  description: '对共享 Wiki 记忆库执行确定性体检：扫描断链 [[slug]]、超长页、标题/内容重复、待合并冲突与长期未更新页。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
};

export const MEMORY_TOOL_NAMES = new Set(MEMORY_TOOLS.map((t) => t.name));

export async function memoryToolCall(hub, name, args = {}, ctx = {}) {
  const external = Boolean(ctx.external);
  const wikiGraph = args.wikiGraph !== undefined ? Boolean(args.wikiGraph) : (ctx.wikiGraph !== false);
  switch (name) {
    case 'memory_list': {
      const graph = hub.graph({ external });
      return {
        nodeId: hub.nodeId,
        cards: hub.list({ kind: args.kind, status: args.status, external }).map((c) => ({
          id: c.id, title: c.title, kind: c.kind, scope: c.scope, status: c.status,
          pinned: c.pinned, tags: c.tags, rev: c.rev, version: c.version, updatedAt: c.updatedAt,
          provenance: c.provenance, ...graph.linksOf(c.id),
        })),
      };
    }
    case 'memory_read': {
      const c = hub.get(args.id, { external });
      if (!c) {
        const err = new Error(`未找到记忆卡：${args.id}`);
        err.status = 404;
        throw err;
      }
      return { ...c, ...hub.cardLinks(c.id, { external }) };
    }
    case 'memory_search': {
      const hits = await hub.searchAsync(args.query, { kind: args.kind, limit: args.limit, external, wikiGraph });
      return {
        cards: hits.map((h) => ({
          id: h.card.id, title: h.card.title, kind: h.card.kind, scope: h.card.scope, pinned: h.card.pinned,
          tags: h.card.tags, rev: h.card.rev, updatedAt: h.card.updatedAt,
          score: h.score, matchType: h.matchType, via: h.via,
          outlinks: h.outlinks, backlinks: h.backlinks, excerpt: h.excerpt,
        })),
      };
    }
    case 'memory_lint': {
      if (external) {
        const err = new Error('外部令牌不支持执行 Wiki 体检');
        err.status = 403;
        throw err;
      }
      return hub.lint({ external: false });
    }
    case 'memory_upsert': {
      if (ctx.readOnly) {
        const err = new Error('该接入令牌为只读权限');
        err.status = 403;
        throw err;
      }
      return hub.upsert(args, ctx);
    }
    case 'memory_archive': {
      if (ctx.readOnly) {
        const err = new Error('该接入令牌为只读权限');
        err.status = 403;
        throw err;
      }
      return hub.archive(args.id, ctx);
    }
    default: {
      const err = new Error(`未知记忆工具：${name}`);
      err.status = 400;
      throw err;
    }
  }
}
