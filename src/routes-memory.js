// HTTP routes for the embedded Collaborative Memory Hub & Conversation Distillation.
// Split cleanly into two auth surfaces:
// 1. External plug-and-play endpoints (/api/memory/mcp, /api/memory/sync, /api/memory/bridge.mjs)
//    authenticated by scoped, revocable Bearer tokens (no web cookie needed) so any computer,
//    CLI (Claude Code, Codex, Antigravity, Cursor, Windsurf) or peer node can plug in safely.
// 2. Owner web endpoints (/api/memory, /api/memory/cards, /api/memory/distill, /api/memory/tokens)
//    authenticated by the standard MambaBot session cookie.
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError, readBody, sendJson } from './http.js';
import { APP_VERSION } from './version.js';
import { MEMORY_TOOLS, MemoryError, MemoryHub, memoryToolCall, normalizeSlug } from './memory-hub.js';
import { DISTILL_TOOL, MemoryDistiller } from './memory-distill.js';

export const MEMORY_API_PATH = /^\/api\/memory(\/|$)/;
export const MEMORY_EXTERNAL_PATH = /^\/api\/memory\/(mcp|sync|bridge\.mjs)$/;

const MCP_PROTOCOL = '2025-03-26';

const asHttp = (err) => (err instanceof MemoryError ? new HttpError(err.status, err.message, err.extra) : err);

/** Builds the standalone zero-dependency Node.js decentralized sync & CLI managed-block bridge script. */
function buildBridgeScript(origin) {
  return `#!/usr/bin/env node
// MambaBot Plug-and-Play Decentralized Memory Bridge (zero dependencies, Node 18+).
// Syncs shared memory cards from/to your MambaBot host and optionally injects a safe
// content-hashed managed block into ~/.claude/CLAUDE.md, ~/.codex/AGENTS.md, ~/.gemini/GEMINI.md.
// Usage:
//   MAMBAMEM_URL="${origin}" MAMBAMEM_TOKEN="mbm_..." node memory-bridge.mjs pull
//   MAMBAMEM_URL="${origin}" MAMBAMEM_TOKEN="mbm_..." node memory-bridge.mjs push
//   MAMBAMEM_URL="${origin}" MAMBAMEM_TOKEN="mbm_..." node memory-bridge.mjs apply-cli
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';

const URL = (process.env.MAMBAMEM_URL || '${origin}').replace(/\\/+$/, '');
const TOKEN = process.env.MAMBAMEM_TOKEN || '';
const DIR = join(homedir(), '.mambabot-memory');
const CLI_TARGETS = [
  join(homedir(), '.claude', 'CLAUDE.md'),
  join(homedir(), '.codex', 'AGENTS.md'),
  join(homedir(), '.gemini', 'GEMINI.md'),
];
const MARK_START = '<!-- mambabot-shared-memory:';
const MARK_END = '<!-- mambabot-shared-memory:end -->';
const sha = (s) => createHash('sha256').update(s, 'utf8').digest('hex');

if (!TOKEN) { console.error('Missing MAMBAMEM_TOKEN'); process.exit(1); }
const headers = { Authorization: 'Bearer ' + TOKEN, 'Content-Type': 'application/json' };

async function pull() {
  const res = await fetch(URL + '/api/memory/sync', { headers });
  if (!res.ok) throw new Error('Sync failed: ' + res.status + ' ' + await res.text());
  const data = await res.json();
  await mkdir(join(DIR, 'cards'), { recursive: true, mode: 0o700 });
  await writeFile(join(DIR, 'index.json'), JSON.stringify(data, null, 2), { mode: 0o600 });
  for (const c of data.cards || []) {
    await writeFile(join(DIR, 'cards', c.id + '.md'), '# ' + c.title + '\\n\\n' + c.body.trim() + '\\n', { mode: 0o600 });
  }
  console.log('Pulled', (data.cards || []).length, 'shared cards from', data.nodeId, 'to', DIR);
  return data;
}

async function applyCli() {
  const res = await fetch(URL + '/api/memory/sync?format=markdown', { headers });
  if (!res.ok) throw new Error('Bundle fetch failed: ' + res.status);
  const body = (await res.text()).replace(/\\r\\n/g, '\\n').trim() + '\\n';
  const block = MARK_START + sha(body) + ' -->\\n' + body + MARK_END;
  for (const file of CLI_TARGETS) {
    const dir = file.slice(0, file.lastIndexOf('/'));
    await mkdir(dir, { recursive: true }).catch(() => {});
    const old = await readFile(file, 'utf8').catch(() => '');
    const re = new RegExp(MARK_START + '[0-9a-f]{64} -->\\\\r?\\\\n[\\\\s\\\\S]*?' + MARK_END);
    const next = re.test(old) ? old.replace(re, block) : (old ? old.trimEnd() + '\\n\\n' : '') + block + '\\n';
    await writeFile(file, next, 'utf8');
    console.log('Updated managed memory block in', file);
  }
}

async function push() {
  const idx = JSON.parse(await readFile(join(DIR, 'index.json'), 'utf8').catch(() => '{"cards":[]}'));
  const prevById = new Map((idx.cards || []).map((c) => [c.id, c]));
  const files = await readdir(join(DIR, 'cards')).catch(() => []);
  const cards = [];
  for (const name of files) {
    if (!name.endsWith('.md')) continue;
    const id = name.slice(0, -3);
    const raw = (await readFile(join(DIR, 'cards', name), 'utf8')).replace(/\\r\\n/g, '\\n').trim();
    const m = raw.match(/^#\\s+(.+)\\n+([\\s\\S]*)$/);
    const title = m ? m[1].trim() : (prevById.get(id)?.title || id);
    const body = m ? m[2].trim() : raw;
    if (!body) continue;
    cards.push({ id, title, body, baseRev: prevById.get(id)?.rev || undefined, kind: prevById.get(id)?.kind || 'shared' });
  }
  const res = await fetch(URL + '/api/memory/sync', {
    method: 'POST', headers, body: JSON.stringify({ cards, device: hostname(), vendor: 'cli' }),
  });
  if (!res.ok) throw new Error('Push failed: ' + res.status + ' ' + await res.text());
  const out = await res.json();
  console.log('Pushed:', out.applied?.length || 0, 'applied,', out.unchanged?.length || 0, 'unchanged,', out.conflicts?.length || 0, 'conflicts');
  return out;
}

const cmd = process.argv[2] || 'pull';
if (cmd === 'pull') await pull();
else if (cmd === 'push') await push();
else if (cmd === 'apply-cli') { await pull(); await applyCli(); }
else console.log('Usage: node memory-bridge.mjs [pull|push|apply-cli] (host=' + hostname() + ')');
`;
}

export async function createMemoryRoutes({ cfg, log, store, projects, ui, events }) {
  const hub = new MemoryHub(cfg.dataDir);
  await hub.load();
  const isMemoryEnabled = () => ui.get()?.memory?.enabled !== false;
  const isRemoteEnabled = () => isMemoryEnabled() && ui.get()?.memory?.remoteSync !== false;

  const broadcastMemory = () => {
    events?.emit?.('memory', { stats: hub.stats(), distill: distiller.status() });
  };

  const distiller = new MemoryDistiller({
    dataDir: cfg.dataDir, store, projects, hub, log,
    getMemoryConfig: () => ui.get()?.memory || {},
    onChange: () => broadcastMemory(),
  });
  await distiller.load();
  distiller.start();

  function originOf(req) {
    const host = req.headers.host || 'localhost';
    const proto = req.headers['x-forwarded-proto'] || (/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host) ? 'http' : 'https');
    return `${String(proto).split(',')[0].trim()}://${host}`;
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
          oplogTail: hub.oplog.slice(-30),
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
      if (msg.method === 'tools/list') return reply({ result: { tools: MEMORY_TOOLS } });
      if (msg.method === 'tools/call') {
        const name = msg.params?.name;
        const args = msg.params?.arguments || {};
        try {
          const data = await memoryToolCall(hub, name, args, {
            external: true,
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

  /** Owner web API routes (cookie-authenticated). */
  async function ownerApi(req, res, url, method) {
    const path = url.pathname;
    try {
      if (path === '/api/memory' && method === 'GET') {
        const includeArchived = url.searchParams.get('archived') === '1';
        const origin = originOf(req);
        return sendJson(res, 200, {
          config: ui.get().memory,
          stats: hub.stats(),
          cards: hub.list({ includeArchived }),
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
        return sendJson(res, 200, { injection: hub.buildHandoffBriefMeta({ projectId }) });
      }
      if (path === '/api/memory/cards' && method === 'POST') {
        const resCard = await hub.upsert(await readBody(req), { source: 'owner', actor: 'owner', provider: 'web', device: hub.nodeId });
        broadcastMemory();
        return sendJson(res, 200, { ...resCard, stats: hub.stats() });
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
          return sendJson(res, 200, { ...resCard, stats: hub.stats() });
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
        return sendJson(res, 200, { ...out, stats: hub.stats(), cards: hub.list() });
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
        return sendJson(res, 200, { imported, stats: hub.stats(), cards: hub.list() });
      }
    } catch (err) {
      throw asHttp(err);
    }
    throw new HttpError(404, '接口不存在');
  }

  const handoffBriefMeta = (projectId = null) => {
    const m = ui.get()?.memory || {};
    if (m.enabled === false || m.autoInject === false || m.shareAcrossAgents === false) {
      return { text: '', injectedCards: [], omittedPinned: [], truncatedCards: [], charCount: 0, maxChars: 1700, estTokens: 0 };
    }
    return hub.buildHandoffBriefMeta({ projectId });
  };

  const handoffBrief = (_provider = null, projectId = null) => handoffBriefMeta(projectId).text;

  const mcpCall = async (name, args = {}, runtimeIdStr = '') => {
    if (!isMemoryEnabled()) throw new MemoryError(403, '所有者已在设置中关闭共享记忆功能');
    if (name === DISTILL_TOOL.name) return distiller.status();
    const out = await memoryToolCall(hub, name, args, {
      external: false,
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
      ...hub.stats(),
      lastDistilledAt: distiller.status().lastRunIso,
    };
  };

  return {
    externalApi, ownerApi, broadcastMemory, hub, distiller,
    handoffBrief, handoffBriefMeta, mcpCall, summary, stop: () => distiller.stop(),
  };
}
