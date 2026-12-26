// HTTP routes for the embedded Collaborative Wiki Memory Hub, L0 System Kernel & Distillation.
// Split cleanly into two auth surfaces:
// 1. External plug-and-play endpoints (/api/memory/mcp, /api/memory/sync, /api/memory/bridge.mjs)
//    authenticated by scoped, revocable Bearer tokens (strictly excludes System Kernel & lint).
// 2. Owner web endpoints (/api/memory, /api/memory/cards, /api/memory/kernel*, /api/memory/lint,
//    /api/memory/distill, /api/memory/tokens) authenticated by the MambaBot session cookie.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, readBody, sendJson } from './http.js';
import { APP_VERSION } from './version.js';
import {
  MEMORY_LINT_TOOL, MEMORY_TOOLS, MEMORY_TOOL_NAMES,
  MemoryError, MemoryHub, memoryToolCall, normalizeSlug,
} from './memory-hub.js';
import { LiveRules } from './live-rules.js';
import { Casebook } from './casebook.js';
import { DISTILL_TOOL, MemoryDistiller } from './memory-distill.js';
import { memoryTexts } from './memory-texts.js';
import { buildBridgeScript } from './memory-bridge.js';
import { MemoryAutomation } from './memory-automation.js';
import {
  KERNEL_CATEGORIES, KERNEL_CATEGORY_LABELS, KERNEL_TEMPLATES,
  KernelError, SYSTEM_KERNEL_TOOLS, SYSTEM_KERNEL_TOOL_NAMES,
  SystemKernelStore, systemKernelToolCall,
} from './system-kernel.js';

export const MEMORY_API_PATH = /^\/api\/memory(\/|$)/;
export const MEMORY_EXTERNAL_PATH = /^\/api\/memory\/(mcp|sync|bridge\.mjs)$/;

const MCP_PROTOCOL = '2025-03-26';

const asHttp = (err) => (
  (err instanceof MemoryError || err instanceof KernelError || err?.status)
    ? new HttpError(err.status, err.message, err.extra)
    : err
);

/** `language`: () => prefs.replyLanguage. */
export async function createMemoryRoutes({ cfg, log, store, projects, ui, events, audit = null, language = () => undefined }) {
  const texts = () => memoryTexts(language());
  const hub = new MemoryHub(cfg.dataDir, { nativeDir: cfg.nativeMemoryDir, texts });
  await hub.load();
  const kernel = new SystemKernelStore(cfg.dataDir);
  await kernel.load();

  const isMemoryEnabled = () => ui.get()?.memory?.enabled !== false;
  const isRemoteEnabled = () => isMemoryEnabled() && ui.get()?.memory?.remoteSync !== false;
  const isWikiGraphEnabled = () => ui.get()?.memory?.wikiGraph !== false;

  const broadcastMemory = () => {
    events?.emit?.('memory', {
      stats: hub.stats(),
      distill: distiller.status(),
      kernel: {
        enabled: kernel.state.enabled,
        activeCount: kernel.state.blocks.filter((b) => b.enabled).length,
        totalCount: kernel.state.blocks.length,
      },
    });
  };

  const distiller = new MemoryDistiller({
    dataDir: cfg.dataDir, store, projects, hub, log, texts,
    getMemoryConfig: () => ui.get()?.memory || {},
    onChange: () => broadcastMemory(),
  });
  await distiller.load();
  const automation = new MemoryAutomation(hub, isMemoryEnabled, broadcastMemory, cfg.memoryAI);
  await automation.start();
  const nativeTimer = hub.native ? setInterval(() => {
    try { if (hub.refreshNative()) broadcastMemory(); }
    catch { log.warn?.('原生记忆目录刷新失败，请检查文件冲突'); }
  }, 5000).unref() : null;
  distiller.start();

  function originOf(req) {
    const host = req.headers.host || 'localhost';
    const proto = req.headers['x-forwarded-proto'] || (/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host) ? 'http' : 'https');
    return `${String(proto).split(',')[0].trim()}://${host}`;
  }

  function enrichCardsWithGraph(cards, { includeArchived = false } = {}) {
    const graph = hub.graph({ external: false, includeArchived });
    return cards.map((c) => ({ ...c, ...graph.linksOf(c.id) }));
  }

  /** External Streamable HTTP MCP + Decentralized Sync endpoints (Bearer token auth). */
  async function externalApi(req, res, url, method) {
    const path = url.pathname;
    if (!isRemoteEnabled()) throw new HttpError(403, '所有者已在平台设置中关闭跨端共享记忆接入');

    if (path === '/api/memory/bridge.mjs' && method === 'GET') {
      const auth = hub.authenticateToken(req.headers.authorization || url.searchParams.get('token'));
      if (!auth) throw new HttpError(401, '缺少或无效的共享记忆接入令牌');
      const body = buildBridgeScript(originOf(req));
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }

    const tokenRec = hub.authenticateToken(req.headers.authorization);
    if (!tokenRec) throw new HttpError(401, '缺少或无效的共享记忆接入令牌');
    hub.refreshNative();

    if (path === '/api/memory/sync') {
      if (method === 'GET') {
        if (url.searchParams.get('format') === 'markdown') {
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(hub.renderBundleMarkdown({ external: true }));
          return;
        }
        const since = url.searchParams.get('since') || '';
        const sinceMs = since ? Date.parse(since) : 0;
        const cards = hub.list({ external: true, includeArchived: Boolean(sinceMs) })
          .filter((c) => !sinceMs || Date.parse(c.updatedAt) >= sinceMs);
        return sendJson(res, 200, {
          nodeId: hub.nodeId,
          serverTime: new Date().toISOString(),
          cards,
          oplogTail: hub.oplog.filter(o => hub.get(o.cardId, { external: true })).slice(-30),
        });
      }
      if (method === 'POST') {
        if (!tokenRec.scopes.includes('write')) throw new HttpError(403, '该接入令牌为只读权限');
        const body = await readBody(req);
        const result = await hub.syncPush({
          cards: body.cards || [],
          device: body.device || tokenRec.device,
          vendor: body.vendor || tokenRec.vendor,
          actor: tokenRec.name,
        });
        if (result.applied.length || result.conflicts.length) broadcastMemory();
        return sendJson(res, 200, result);
      }
      throw new HttpError(405, '不支持的请求方法');
    }

    if (path === '/api/memory/mcp' && method === 'POST') {
      const msg = await readBody(req);
      if (msg.method === 'notifications/initialized') { res.writeHead(202).end(); return; }
      const reply = (payload) => sendJson(res, 200, { jsonrpc: '2.0', id: msg.id ?? null, ...payload });
      if (msg.method === 'initialize') {
        return reply({
          result: {
            protocolVersion: MCP_PROTOCOL,
            capabilities: { tools: {} },
            serverInfo: { name: 'mambabot-memory', version: APP_VERSION },
          },
        });
      }
      // External Bearer MCP strictly exposes ONLY shared MEMORY_TOOLS (never system_kernel_* or memory_lint).
      if (msg.method === 'tools/list') return reply({ result: { tools: MEMORY_TOOLS } });
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        if (!MEMORY_TOOL_NAMES.has(name)) {
          return reply({ result: { isError: true, content: [{ type: 'text', text: `外部接入不允许调用工具：${name}` }] } });
        }
        try {
          const data = await memoryToolCall(hub, name, args, {
            external: true,
            wikiGraph: isWikiGraphEnabled(),
            readOnly: !tokenRec.scopes.includes('write'),
            source: 'agent',
            actor: tokenRec.name,
            provider: tokenRec.vendor,
            device: tokenRec.device,
          });
          if (name === 'memory_upsert' || name === 'memory_archive') broadcastMemory();
          return reply({ result: { content: [{ type: 'text', text: JSON.stringify(data) }] } });
        } catch (err) {
          return reply({ result: { isError: true, content: [{ type: 'text', text: err.message }] } });
        }
      }
      return reply({ error: { code: -32601, message: `未知方法 ${msg.method}` } });
    }
    throw new HttpError(404, '接口不存在');
  }

  /** Optional 1-click import from the host's existing ~/.ai-memory-client/web/*.md cards. */
  async function importLocalHub() {
    const dir = join(homedir(), '.ai-memory-client', 'web');
    const names = await readdir(dir).catch(() => []);
    const imported = [];
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const body = (await readFile(join(dir, name), 'utf8').catch(() => '')).trim();
      if (!body || body.length > 15000) continue;
      const slug = normalizeSlug(`imported-${name.replace(/\.md$/i, '')}`);
      const firstHeading = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
      const res = await hub.upsert({
        id: slug,
        title: firstHeading || `已导入：${name.replace(/\.md$/i, '')}`,
        kind: slug.includes('profile') ? 'profile' : 'shared',
        scope: 'shared',
        status: 'active',
        pinned: slug.includes('profile'),
        tags: ['imported', 'ai-memory-hub'],
        body,
      }, { source: 'sync', actor: 'owner', provider: 'import', device: hub.nodeId });
      imported.push(res.card.id);
    }
    return imported;
  }

  const handoffBriefMeta = (projectId = null) => {
    const m = ui.get()?.memory || {};
    if (m.enabled === false || m.autoInject === false || m.shareAcrossAgents === false) {
      return { text: '', injectedCards: [], omittedPinned: [], truncatedCards: [], charCount: 0, maxChars: 9000, estTokens: 0 };
    }
    return hub.buildHandoffBriefMeta({ projectId });
  };

  const kernelPromptMeta = (_projectId = null) => kernel.buildPromptMeta();
  const liveRules = new LiveRules({
    hub, kernel, language, brief: (projectId) => handoffBriefMeta(projectId).text,
    enabled: () => { const m = ui.get()?.memory || {}; return m.enabled !== false && m.autoInject !== false && m.shareAcrossAgents !== false; },
    profileDir: cfg.rulesProfileDir, nativeDir: cfg.rulesNativeDir,
    casebook: cfg.casebookPath ? new Casebook(cfg.casebookPath) : null,
  });

  /** Owner web API routes (cookie-authenticated). */
  async function ownerApi(req, res, url, method) {
    const path = url.pathname;
    try {
      hub.refreshNative();
      if (path === '/api/memory/automation') {
        if (method === 'PUT') {
          await automation.configure(await readBody(req));
          broadcastMemory();
        } else if (method === 'POST') {
          const { action, id } = await readBody(req);
          await automation.act(action, id);
        } else if (method !== 'GET') throw new HttpError(405, '不支持的操作');
        return sendJson(res, 200, automation.status());
      }
      if (path === '/api/memory' && method === 'GET') {
        const includeArchived = url.searchParams.get('archived') === '1';
        const q = (url.searchParams.get('q') || '').trim();
        const origin = originOf(req);
        let cards;
        if (q) {
          const hits = await hub.searchAsync(q, { limit: 25, external: false, wikiGraph: isWikiGraphEnabled() });
          cards = hits.map((h) => ({
            ...h.card,
            score: h.score,
            matchType: h.matchType,
            via: h.via,
            excerpt: h.excerpt,
            outlinks: h.outlinks,
            backlinks: h.backlinks,
          }));
        } else {
          cards = enrichCardsWithGraph(hub.list({ includeArchived }), { includeArchived });
        }
        return sendJson(res, 200, {
          config: ui.get().memory,
          stats: hub.stats(),
          cards,
          kernel: kernel.get(),
          kernelPreview: kernelPromptMeta(),
          kernelMeta: { categories: KERNEL_CATEGORIES, categoryLabels: KERNEL_CATEGORY_LABELS, templates: KERNEL_TEMPLATES },
          lintSummary: hub.lint({ external: false }).summary,
          distill: distiller.status(),
          tokens: hub.publicTokens(),
          oplog: hub.oplog.slice(-25).reverse(),
          endpoints: {
            mcp: `${origin}/api/memory/mcp`,
            sync: `${origin}/api/memory/sync`,
            bridge: `${origin}/api/memory/bridge.mjs`,
          },
        });
      }
      if (path === '/api/memory/injection-preview' && method === 'GET') {
        const projectId = url.searchParams.get('projectId') || null;
        return sendJson(res, 200, {
          injection: handoffBriefMeta(projectId),
          kernel: kernelPromptMeta(projectId),
        });
      }
      if (path === '/api/memory/lint' && method === 'GET') {
        return sendJson(res, 200, { lint: hub.lint({ external: false }) });
      }
      /* ---------------- L0 System Kernel owner-only routes ---------------- */
      if (path === '/api/memory/kernel') {
        if (method === 'GET') {
          return sendJson(res, 200, {
            kernel: kernel.get(),
            preview: kernelPromptMeta(),
            categories: KERNEL_CATEGORIES,
            categoryLabels: KERNEL_CATEGORY_LABELS,
            templates: KERNEL_TEMPLATES,
          });
        }
        if (method === 'PUT' || method === 'PATCH') {
          const body = await readBody(req);
          const next = await kernel.updateConfig(body);
          audit?.record?.({ action: 'system_kernel.config', actor: 'owner', detail: { enabled: next.enabled, maxChars: next.maxChars } }).catch?.(() => {});
          broadcastMemory();
          return sendJson(res, 200, { kernel: next, preview: kernelPromptMeta() });
        }
      }
      if (path === '/api/memory/kernel/apply-templates' && method === 'POST') {
        const body = await readBody(req);
        const out = await kernel.applyTemplates({ replace: Boolean(body.replace), ids: body.ids });
        audit?.record?.({ action: 'system_kernel.templates', actor: 'owner', detail: { added: out.added, replace: Boolean(body.replace) } }).catch?.(() => {});
        broadcastMemory();
        return sendJson(res, 200, { ...out, preview: kernelPromptMeta() });
      }
      if (path === '/api/memory/kernel/blocks' && method === 'POST') {
        const out = await kernel.upsertBlock(await readBody(req));
        audit?.record?.({ action: 'system_kernel.upsert', actor: 'owner', detail: { id: out.block.id, enabled: out.block.enabled } }).catch?.(() => {});
        broadcastMemory();
        return sendJson(res, 200, { ...out, preview: kernelPromptMeta() });
      }
      const km = path.match(/^\/api\/memory\/kernel\/blocks\/([a-z0-9][a-z0-9._-]{0,63})$/);
      if (km) {
        if (method === 'PATCH') {
          const body = await readBody(req);
          const out = Object.keys(body).length === 1 && body.enabled !== undefined
            ? await kernel.toggleBlock(km[1], body.enabled)
            : await kernel.upsertBlock({ ...body, id: km[1] });
          audit?.record?.({ action: 'system_kernel.patch', actor: 'owner', detail: { id: km[1], enabled: out.block.enabled } }).catch?.(() => {});
          broadcastMemory();
          return sendJson(res, 200, { ...out, preview: kernelPromptMeta() });
        }
        if (method === 'DELETE') {
          const out = await kernel.deleteBlock(km[1]);
          audit?.record?.({ action: 'system_kernel.delete', actor: 'owner', detail: { id: km[1] } }).catch?.(() => {});
          broadcastMemory();
          return sendJson(res, 200, { ...out, preview: kernelPromptMeta() });
        }
      }
      /* ---------------- L2 Memory Card routes ---------------- */
      if (path === '/api/memory/cards' && method === 'POST') {
        const resCard = await hub.upsert(await readBody(req), { source: 'owner', actor: 'owner', provider: 'web', device: hub.nodeId });
        broadcastMemory();
        return sendJson(res, 200, { ...resCard, links: hub.cardLinks(resCard.card.id), stats: hub.stats() });
      }
      const rb = path.match(/^\/api\/memory\/cards\/([a-z0-9][a-z0-9._-]{0,63})\/rollback$/);
      if (rb && method === 'POST') {
        const body = await readBody(req);
        const resCard = await hub.rollback(rb[1], body.version, { actor: 'owner', provider: 'web', device: hub.nodeId });
        broadcastMemory();
        return sendJson(res, 200, { ...resCard, stats: hub.stats() });
      }
      const cf = path.match(/^\/api\/memory\/conflicts\/([a-z0-9][a-z0-9._-]{0,63})\/resolve$/);
      if (cf && method === 'POST') {
        const body = await readBody(req);
        const resolved = await hub.resolveConflict(cf[1], {
          mode: body.mode || 'keep_local', mergedBody: body.mergedBody || null,
          ctx: { actor: 'owner', provider: 'web', device: hub.nodeId },
        });
        broadcastMemory();
        return sendJson(res, 200, { ...resolved, stats: hub.stats() });
      }
      const cm = path.match(/^\/api\/memory\/cards\/([a-z0-9][a-z0-9._-]{0,63})$/);
      if (cm) {
        if (method === 'PATCH') {
          const body = await readBody(req);
          const resCard = await hub.upsert({ ...body, id: cm[1] }, { source: 'owner', actor: 'owner', provider: 'web', device: hub.nodeId });
          broadcastMemory();
          return sendJson(res, 200, { ...resCard, links: hub.cardLinks(resCard.card.id), stats: hub.stats() });
        }
        if (method === 'DELETE') {
          const hard = url.searchParams.get('hard') === '1';
          const out = await hub.archive(cm[1], { hard, actor: 'owner', device: hub.nodeId, provider: 'web' });
          broadcastMemory();
          return sendJson(res, 200, { ...out, stats: hub.stats() });
        }
      }
      if (path === '/api/memory/distill' && method === 'POST') {
        const body = await readBody(req);
        const out = await distiller.run({ force: body.force !== false, trigger: 'manual' });
        broadcastMemory();
        return sendJson(res, 200, { ...out, stats: hub.stats(), cards: enrichCardsWithGraph(hub.list()) });
      }
      if (path === '/api/memory/tokens' && method === 'POST') {
        const minted = await hub.createToken(await readBody(req));
        broadcastMemory();
        return sendJson(res, 201, { ...minted, tokens: hub.publicTokens() });
      }
      const tm = path.match(/^\/api\/memory\/tokens\/([0-9a-f-]{36})$/);
      if (tm && method === 'DELETE') {
        await hub.revokeToken(tm[1]);
        broadcastMemory();
        return sendJson(res, 200, { revoked: true, tokens: hub.publicTokens() });
      }
      if (path === '/api/memory/import-local' && method === 'POST') {
        const imported = await importLocalHub();
        if (imported.length) broadcastMemory();
        return sendJson(res, 200, { imported, stats: hub.stats(), cards: enrichCardsWithGraph(hub.list()) });
      }
    } catch (err) {
      throw asHttp(err);
    }
    throw new HttpError(404, '接口不存在');
  }

  const handoffBrief = (_provider = null, projectId = null) => handoffBriefMeta(projectId).text;
  const kernelPrompt = (_provider = null, projectId = null) => kernelPromptMeta(projectId).text;

  const ALL_INTERNAL_MCP_TOOLS = [...MEMORY_TOOLS, MEMORY_LINT_TOOL, DISTILL_TOOL, ...SYSTEM_KERNEL_TOOLS];
  const ALL_INTERNAL_MCP_NAMES = new Set(ALL_INTERNAL_MCP_TOOLS.map((t) => t.name));

  const mcpTools = () => ALL_INTERNAL_MCP_TOOLS;
  const mcpToolNames = () => ALL_INTERNAL_MCP_NAMES;

  const mcpCall = async (name, args = {}, runtimeIdStr = '') => {
    hub.refreshNative();
    if (SYSTEM_KERNEL_TOOL_NAMES.has(name)) {
      const out = await systemKernelToolCall(kernel, name, args);
      if (name !== 'system_kernel_get') {
        audit?.record?.({ action: `mcp.${name}`, actor: runtimeIdStr || 'assistant', detail: args }).catch?.(() => {});
        broadcastMemory();
      }
      return out;
    }
    if (!isMemoryEnabled()) throw new MemoryError(403, '所有者已在设置中关闭共享记忆功能');
    if (name === DISTILL_TOOL.name) return distiller.status();
    const out = await memoryToolCall(hub, name, args, {
      external: false,
      wikiGraph: isWikiGraphEnabled(),
      source: 'agent',
      actor: runtimeIdStr || 'assistant',
      provider: String(runtimeIdStr || 'claude').split(/[:@]/)[0] || 'claude',
      device: hub.nodeId,
    });
    if (name === 'memory_upsert' || name === 'memory_archive') broadcastMemory();
    return out;
  };

  const summary = () => {
    const m = ui.get()?.memory || {};
    return {
      enabled: m.enabled !== false,
      autoDistill: m.enabled !== false && m.autoDistill !== false,
      wikiGraph: m.wikiGraph !== false,
      kernelEnabled: kernel.state.enabled,
      kernelActive: kernel.state.blocks.filter((b) => b.enabled).length,
      ...hub.stats(),
      lastDistilledAt: distiller.status().lastRunIso,
    };
  };

  return {
    externalApi, ownerApi, broadcastMemory, hub, kernel, distiller, liveRules,
    handoffBrief, handoffBriefMeta, kernelPrompt, kernelPromptMeta,
    mcpTools, mcpToolNames, mcpCall, summary, stop: () => { clearInterval(nativeTimer); automation.stop(); distiller.stop(); },
  };
}
