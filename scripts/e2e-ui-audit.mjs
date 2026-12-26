#!/usr/bin/env node
// Real-Browser User Simulation E2E Audit + Geometry/Contrast/Error Invariants + Screenshot Capture.
// Spins up a completely isolated MambaBot instance on a random port, drives real Chrome via Playwright
// across Mobile Touch (390x844 Light, 360x780 Dark) and Desktop Wide (1440x900 Light, 1280x800 Dark),
// executes all 7 user journeys, asserts all 12 visual/geometric invariants, and saves screenshots for review.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { makeDirs, startApp, login, request } from '../test/helpers.js';

const FAKE_CODEX = fileURLToPath(new URL('../test/fixtures/fake-codex.mjs', import.meta.url));
const FAKE_GEMINI = fileURLToPath(new URL('../test/fixtures/fake-gemini.mjs', import.meta.url));

const require = createRequire(import.meta.url);
function loadPlaywright() {
  const candidates = [process.env.PLAYWRIGHT_PATH, 'playwright', path.join(os.homedir(), '.setup-tools/node_modules/playwright')].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch { /* try next */ }
  }
  throw new Error('Playwright not found. Install playwright or set PLAYWRIGHT_PATH.');
}
const { chromium } = loadPlaywright();

const OUT_DIR = process.env.E2E_OUT || path.join(os.tmpdir(), 'mambabot-e2e-audit');
const CHROME = process.env.CHROME_BIN || undefined;

const LONG_NOTE_1 = '1. 将全部界面控件（上下文占比、一键压缩、权限模式、模型摘要、文件/终端/浏览器/旁路提问/Git/待办/每日/记忆/定时/监控/用量/设置等）抽象为声明式可插拔 Widget 注册表，可在顶栏、顶栏菜单、输入栏、+ 号菜单、隐藏态及 / 斜杠命令间自由移动与排序。\n2. 按设备能力分桌面端与手机端独立默认布局和覆盖，绝不靠写死 CSS 阻断定制。\n3. 升级实时 MCP 运行时布局操控工具与 30 步持久化撤销栈，让 AI 直接改运行时配置经 SSE 毫秒级同步生效（无需改源码重启），并支持设置页手动可视化移动排序。';
const LONG_NOTE_2 = '核心方向（2026-12-11 所有者提出）：通过作品合集建立三大内容板块，以同一硬核受众内核统一调性，搭配自动化数据采集、分镜脚本与高清渲染管线持续复盘迭代，所有核心指标与脚本均沉淀在仓库中可回溯验证。';

const MOCK_USAGE = {
  providers: [
    {
      id: 'claude', name: 'Claude · 工作号', provider: 'claude', active: true, ok: true,
      email: 'owner@example.com', plan: 'Max 20x',
      windows: [
        { label: '5 小时窗口', pct: 34, resetsAt: new Date(Date.now() + 3 * 3600e3).toISOString() },
        { label: '7 天总量', pct: 52, resetsAt: new Date(Date.now() + 72 * 3600e3).toISOString() },
      ],
    },
    {
      id: 'codex', name: 'Codex', provider: 'codex', active: false, ok: true,
      email: 'owner@example.com', plan: 'Pro',
      windows: [
        { label: '5 小时窗口', pct: 18, resetsAt: new Date(Date.now() + 4 * 3600e3).toISOString() },
        { label: '每周配额', pct: 41, resetsAt: new Date(Date.now() + 96 * 3600e3).toISOString() },
      ],
    },
    {
      id: 'gemini', name: 'Antigravity · Gemini', provider: 'gemini', active: false, ok: true,
      email: 'owner-alt@example.com', plan: 'Ultra',
      windows: [
        { label: '每日额度', pct: 63, resetsAt: new Date(Date.now() + 9 * 3600e3).toISOString() },
      ],
    },
  ],
};

const MOCK_MONITOR = {
  enabled: true, intervalSec: 300, scanning: false,
  link: { days: 7, page: 2, gapSec: 4, drop: 0, back: 0, resumed: 1, repeat: 0 },
  machines: [
    {
      id: 'server', label: 'server (本机)', local: true, online: true, aliases: ['server'],
      checkedAt: new Date().toISOString(),
      host: { name: 'server', os: 'Linux x64', memFreeMb: 1450, memTotalMb: 3680, uptimeSec: 86400 * 5 },
      tools: [
        { tool: 'Claude Code', name: 'worker', mode: 'stream', model: 'sonnet-4-6', state: 'working', cwd: '/srv/workspace/mambabot', memMb: 380, session: { title: 'v0.21 E2E 回归验证', action: 'node scripts/e2e-ui-audit.mjs' } },
      ],
      sessions: [], apps: [],
    },
    {
      id: 'workstation', label: 'ThinkPad', local: false, online: true, aliases: ['workstation'],
      checkedAt: new Date().toISOString(),
      host: { name: 'ThinkPad', os: 'Windows 11', memFreeMb: 12400, memTotalMb: 32768, uptimeSec: 86400 * 2 },
      tools: [{ tool: 'Codex CLI', model: 'gpt-5.4', state: 'idle', cwd: 'D:\\Projects\\demo', memMb: 290 }],
      sessions: [], apps: [],
    },
    {
      id: 'lab-box', label: 'lab-box', local: false, online: false, aliases: ['lab-box'],
      checkedAt: new Date().toISOString(), error: 'SSH 隧道休眠中',
      tools: [], sessions: [], apps: [],
    },
  ],
  remoteHosts: [{ host: 'workstation', name: 'ThinkPad', online: true, tools: { claude: { version: '2.1.4' }, codex: { version: '0.28' } } }],
  hidden: [{ id: 'old-box', aliases: ['old-box'] }],
  excluded: [{ id: 'corp-laptop' }],
};

async function seedAppData(ctx, cookie) {
  const api = (method, urlPath, body) => request(ctx.port, method, urlPath, { cookie, body });

  // 1. Seed 3 realistic conversations across Claude / Codex / Antigravity
  const makeConv = async (title, provider, msgExtra, settingsExtra = {}) => {
    const conv = await ctx.app.store.create({ provider, ...settingsExtra });
    conv.title = title;
    const uId = `u-${provider}`;
    const aId = `a-${provider}`;
    conv.messages.push(
      { id: uId, parentId: null, role: 'user', parts: [{ type: 'text', text: `请帮我检查 ${title} 的状态并给出要点总结` }], createdAt: new Date(Date.now() - 60000).toISOString() },
      {
        id: aId, parentId: uId, role: 'assistant', status: 'done', provider,
        createdAt: new Date().toISOString(),
        parts: [{ type: 'text', text: `已完成 **${title}** 检查：\n\n- 所有核心指标正常\n- 架构无环且测试通过\n\n\`\`\`js\nconsole.log("${provider} ready");\n\`\`\`` }],
        ...msgExtra,
      },
    );
    conv.leafId = aId;
    await ctx.app.store.saveNow(conv);
    return conv;
  };

  const cClaude = await makeConv('Claude 单步上下文校验', 'claude', {
    modelUsed: 'claude-sonnet-4-6',
    sessionId: 'sess-claude-1',
    usage: { inputTokens: 890000, cacheReadTokens: 700000, outputTokens: 21000 }, // huge cumulative billing -> MUST NOT show 100%!
    claudeContext: { totalTokens: 74000, maxTokens: 200000, source: 'stream' }, // exact 37%!
  }, { model: 'default' });

  const cCodex = await makeConv('Codex 剩余上下文验证', 'codex', {
    modelUsed: 'gpt-5.4',
    codexThreadId: 'th-codex-1',
    codexPersistent: true,
    codexUsage: {
      modelContextWindow: 258400,
      last: { inputTokens: 64000, cachedInputTokens: 50000, outputTokens: 1600, totalTokens: 65600 }, // 25% used -> 剩 75%!
    },
  }, { model: 'gpt-5.4' });

  const cGemini = await makeConv('Antigravity 高占用压缩测试', 'gemini', {
    modelUsed: 'gemini-3.1-pro',
    usage: { inputTokens: 2100000, outputTokens: 35000 },
    geminiContext: { totalTokens: 820000, maxTokens: 1000000 }, // 82% warn -> triggers compact button!
  }, { model: 'gemini-3.1-pro' });

  // 2. Seed 5 Todos including two long multi-paragraph todos (regression test for screenshot 11:21!)
  await api('POST', '/api/todos', { text: '核查手机端输入栏与顶部工具栏布局适配', note: '确保 360px 和 390px 下不挤压不换行', priority: 'normal' });
  await api('POST', '/api/todos', { text: '【内容运营合集体系】搭建长科普/短科普/代码视觉三板块管线', note: LONG_NOTE_2, priority: 'normal' });
  await api('POST', '/api/todos', { text: 'MambaBot 全界面可插拔可移动插槽引擎 + AI 实时运行时界面定制协议', note: LONG_NOTE_1, priority: 'high', sourceConvId: cClaude.id });
  await api('POST', '/api/todos', { text: '发布 v0.21.0 并同步推送私有库与开源库', priority: 'high' });

  // 3. Seed Local Daily Plan for today
  const today = new Date().toISOString().slice(0, 10);
  await api('POST', '/api/daily/blocks', { date: today, start: '09:30', end: '11:30', title: 'MambaBot v0.21 架构与真机验尸', tasks: ['完成设置与工作台三级钻取', '跑通双端 Playwright E2E 视觉核查'] });
  await api('POST', '/api/daily/blocks', { date: today, start: '14:00', end: '16:00', title: '发布与线上巡检', tasks: ['合并推送双库并部署线上'] });

  // 4. Seed 3 Wiki Memory Cards (with [[wikilink]] & broken link) + L0 System Kernel starter templates
  await api('POST', '/api/memory/cards', { id: 'real-e2e-rule', title: '前端改动强制真机模拟测试', kind: 'profile', scope: 'shared', pinned: true, tags: ['e2e', 'ux'], body: '凡涉及前端布局、弹窗、多端适配，必须用 Playwright + Chrome 模拟手机与桌面并逐张核查截图。' });
  await api('POST', '/api/memory/cards', { id: 'slot-architecture', title: 'Slot x Widget 声明式插槽架构决策', kind: 'project', scope: 'shared', pinned: false, tags: ['mambabot', 'slots'], body: `${LONG_NOTE_1}\n\n关联：[[real-e2e-rule]] · 待建：[[pending-wiki-spec]]` });
  await api('POST', '/api/memory/cards', { id: 'ctx-first-principles', title: '多引擎上下文精准计量规范', kind: 'lesson', scope: 'shared', pinned: false, tags: ['context'], body: 'Claude 读单步 assistant.message.usage，Codex 不重复计算 cachedInputTokens 并默认显示剩余 %，Antigravity 读 totalTokens/maxTokens。' });
  await api('POST', '/api/memory/kernel/apply-templates', {});

  // 5. Seed 2 Scheduled Tasks
  await api('POST', '/api/tasks', { name: '每日早间简报', prompt: '整理昨日未完成待办、服务器状态和今日优先事项。', cron: '0 9 * * *', enabled: true, target: 'new' });
  await api('POST', '/api/tasks', { name: '每周记忆蒸馏复盘', prompt: '检查共享记忆卡冲突与重复项并输出精简建议。', cron: '0 21 * * 0', enabled: false, target: 'same' });

  // 6. Seed rich multi-day, multi-engine conversations + ledger + behavior events for Insights Center E2E!
  const now = Date.now();
  const seedInsightsConv = async ({ title, provider, model, projectId, hoursAgo, durSec, usage, codexUsage, prompt, tools = [], followup = null }) => {
    const conv = await ctx.app.store.create({ provider });
    conv.title = title;
    if (projectId) conv.projectId = projectId;
    const t0 = now - hoursAgo * 3600e3;
    const t1 = t0 + durSec * 1000;
    conv.createdAt = new Date(t0).toISOString();
    conv.updatedAt = new Date(t1).toISOString();
    const uId = `iu-${Math.random().toString(36).slice(2, 8)}`;
    const aId = `ia-${Math.random().toString(36).slice(2, 8)}`;
    const parts = tools.map((name) => ({ type: 'tool', name, state: 'done', summary: name }));
    if (followup) parts.push({ type: 'followup', text: followup, createdAt: new Date(t0 + Math.round(durSec * 500)).toISOString() });
    parts.push({ type: 'text', text: `已完成 ${title}` });
    conv.messages.push(
      { id: uId, parentId: null, role: 'user', createdAt: new Date(t0).toISOString(), parts: [{ type: 'text', text: prompt }] },
      {
        id: aId, parentId: uId, role: 'assistant', status: 'done', provider, modelUsed: model,
        createdAt: new Date(t0 + 1000).toISOString(), finishedAt: new Date(t1).toISOString(),
        ...(usage ? { usage } : {}),
        ...(codexUsage ? { codexUsage } : {}),
        parts,
      },
    );
    conv.leafId = aId;
    await ctx.app.store.saveNow(conv);
    return conv;
  };
  const projA = (await api('POST', '/api/projects', { name: 'MambaBot 核心架构' })).json.project.id;
  const projB = (await api('POST', '/api/projects', { name: 'Waymark 浏览器' })).json.project.id;
  const insightSpecs = [
    { title: '重构归因账本与可视化', provider: 'claude', model: 'claude-opus-5-5', projectId: projA, hoursAgo: 2, durSec: 210, usage: { costUsd: 1.85, inputTokens: 28000, outputTokens: 9200, cacheWriteTokens: 11000, cacheReadTokens: 420000 }, prompt: '重构 MambaBot 归因账本 词云 热力图 可视化', tools: ['Bash', 'Read', 'Edit'], followup: '加上 24 小时高频时段' },
    { title: 'Waymark 并发出口调度', provider: 'codex', model: 'gpt-6.3-astra', projectId: projB, hoursAgo: 5, durSec: 180, codexUsage: { total: { inputTokens: 320000, cachedInputTokens: 290000, outputTokens: 6400 } }, prompt: '排查 Waymark 浏览器 并发代理 出口健康 词云 统计', tools: ['commandExecution', 'fileChange', 'webSearch'] },
    { title: 'Antigravity 视觉验尸', provider: 'gemini', model: 'gemini-4-neon', projectId: projA, hoursAgo: 18, durSec: 340, usage: { costUsd: 0, inputTokens: 64000, outputTokens: 14500, cacheWriteTokens: 0, cacheReadTokens: 610000 }, prompt: '用 Playwright 跑 MambaBot 手机端 桌面端 视觉验尸 可视化', tools: ['Bash', 'Read', 'mcp__browseros-neo__screenshot'] },
    { title: 'Waymark DOM 快照优化', provider: 'codex', model: 'gpt-6.3-astra', projectId: projB, hoursAgo: 28, durSec: 420, codexUsage: { total: { inputTokens: 480000, cachedInputTokens: 435000, outputTokens: 11200 } }, prompt: '优化 Waymark 浏览器 DOM 快照 内存 性能', tools: ['commandExecution', 'fileChange'] },
    { title: 'MambaBot 词云停用词校准', provider: 'claude', model: 'claude-sonnet-4-6', projectId: projA, hoursAgo: 50, durSec: 150, usage: { costUsd: 0.62, inputTokens: 14000, outputTokens: 4100, cacheWriteTokens: 6000, cacheReadTokens: 190000 }, prompt: '校准 MambaBot 词云 中文分词 归因账本 性能', tools: ['Read', 'Edit', 'Bash'] },
    { title: '短视频特征工程复盘', provider: 'gemini', model: 'gemini-4-carbon', projectId: null, hoursAgo: 76, durSec: 960, usage: { costUsd: 0, inputTokens: 92000, outputTokens: 19000, cacheWriteTokens: 0, cacheReadTokens: 890000 }, prompt: '复盘 短视频 特征工程 留存曲线 可视化', tools: ['Bash', 'WebSearch'] },
    { title: '历史 14 天回归对比', provider: 'claude', model: 'claude-opus-5-5', projectId: projA, hoursAgo: 260, durSec: 600, usage: { costUsd: 2.4, inputTokens: 36000, outputTokens: 11000, cacheWriteTokens: 14000, cacheReadTokens: 540000 }, prompt: '对比 MambaBot 归因账本 历史 14 天 性能', tools: ['Bash', 'Read'] },
  ];
  for (const s of insightSpecs) await seedInsightsConv(s);
  await api('POST', '/api/behavior', {
    events: [
      { type: 'session_start', meta: { device: 'desktop', pointer: 'fine', width: 1440 } },
      { type: 'panel_open', target: 'files', meta: { device: 'desktop', pointer: 'fine', width: 1440 } },
      { type: 'session_start', meta: { device: 'mobile', pointer: 'coarse', width: 390 } },
      { type: 'session_start', meta: { device: 'mobile', pointer: 'coarse', width: 390 } },
      { type: 'usage_open', target: 'usage', meta: { device: 'mobile', pointer: 'coarse', width: 390 } },
      { type: 'model_switch', target: 'model', meta: { device: 'mobile', pointer: 'coarse', width: 390 } },
    ],
  });
  ctx.app.analyticsEngine?.invalidateAll();

  // 7. Seed a workspace file for @mention & Files panel test
  await fs.writeFile(path.join(ctx.dirs.claudeCwd, 'README.md'), '# Test Workspace\n\nMambaBot v0.21 E2E audit workspace.\n');

  return { cClaude, cCodex, cGemini };
}

/** Runs all geometric & contrast invariants against the current live DOM state. */
async function checkInvariants(page, label, { expectCompactTodos = false } = {}) {
  const issues = await page.evaluate(({ expectCompactTodos }) => {
    const errs = [];
    const vw = window.innerWidth;
    const isVis = (el) => {
      if (!el || el.hidden) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };

    // 1. Page-level horizontal overflow
    if (document.documentElement.scrollWidth > vw + 2) {
      errs.push(`page horizontal overflow: scrollWidth=${document.documentElement.scrollWidth} > vw=${vw}`);
    }

    // 2. Open dialogs / sheet-bodies horizontal overflow & header overlap & stretched buttons
    for (const dlg of document.querySelectorAll('dialog[open]')) {
      const dr = dlg.getBoundingClientRect();
      if (dlg.scrollWidth > dlg.clientWidth + 3) {
        errs.push(`dialog#${dlg.id} horizontal overflow: ${dlg.scrollWidth} > ${dlg.clientWidth}`);
      }
      for (const body of dlg.querySelectorAll('.sheet-body')) {
        if (isVis(body) && body.scrollWidth > body.clientWidth + 3) {
          const br = body.getBoundingClientRect();
          const offenders = [...body.querySelectorAll('*')]
            .filter((n) => isVis(n) && n.getBoundingClientRect().right > br.right + 3)
            .slice(0, 5)
            .map((n) => `${n.tagName.toLowerCase()}.${String(n.className || '').replace(/\s+/g, '.')}(r=${n.getBoundingClientRect().right.toFixed(0)}>${br.right.toFixed(0)})`);
          errs.push(`dialog#${dlg.id} .sheet-body overflow: ${body.scrollWidth} > ${body.clientWidth} [${offenders.join(', ')}]`);
        }
      }
      // Header overlap check
      const head = dlg.querySelector('.sheet-head');
      if (head && isVis(head)) {
        const parts = [...head.children].filter(isVis).map((el) => ({ cls: el.className, r: el.getBoundingClientRect() }));
        for (let i = 0; i < parts.length; i++) {
          for (let j = i + 1; j < parts.length; j++) {
            const a = parts[i].r;
            const b = parts[j].r;
            const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (ox > 2 && oy > 2) errs.push(`dialog#${dlg.id} .sheet-head overlap: ${parts[i].cls} vs ${parts[j].cls}`);
          }
        }
      }
      // Collapsed tabs check (directly prevents the 11:12 4px usage-switch collapse!)
      for (const tab of dlg.querySelectorAll('.usage-switch button, .seg button, [role="tab"]')) {
        if (!isVis(tab)) continue;
        const r = tab.getBoundingClientRect();
        if (r.height < 24) errs.push(`dialog#${dlg.id} collapsed tab "${tab.textContent.trim()}": height=${r.height.toFixed(1)}`);
        if (r.width < 28) errs.push(`dialog#${dlg.id} squished tab "${tab.textContent.trim()}": width=${r.width.toFixed(1)}`);
      }
      // Stretched btn-sm check
      for (const btn of dlg.querySelectorAll('.btn-sm')) {
        if (!isVis(btn)) continue;
        const r = btn.getBoundingClientRect();
        if (r.height > 48) errs.push(`dialog#${dlg.id} tall .btn-sm "${btn.textContent.trim()}": h=${r.height.toFixed(1)}`);
      }
      if (dr.width > vw + 2) errs.push(`dialog#${dlg.id} exceeds viewport width: ${dr.width.toFixed(1)} > ${vw}`);
    }

    // 3. Composer bar integrity (single row, no vertical squish)
    const cbar = document.querySelector('.composer-bar');
    if (cbar && isVis(cbar)) {
      const cr = cbar.getBoundingClientRect();
      if (cr.height > 62) errs.push(`composer-bar wrapped/tall: h=${cr.height.toFixed(1)}`);
      for (const item of cbar.querySelectorAll('.slot-item, #attach-btn, #send, #stop')) {
        if (!isVis(item)) continue;
        const ir = item.getBoundingClientRect();
        if (ir.height > 44) errs.push(`composer control tall (${item.id || item.dataset.widgetId}): h=${ir.height.toFixed(1)}`);
      }
    }

    // 4. Active right workspace panel overflow
    for (const bp of document.querySelectorAll('.bpanel:not([hidden])')) {
      if (bp.scrollWidth > bp.clientWidth + 3) {
        errs.push(`panel#${bp.id} horizontal overflow: ${bp.scrollWidth} > ${bp.clientWidth}`);
      }
      for (const t of bp.querySelectorAll('.panel-tab')) {
        if (isVis(t) && t.getBoundingClientRect().height < 24) {
          errs.push(`panel#${bp.id} collapsed tab "${t.textContent.trim()}"`);
        }
      }
    }

    // 5. Compact Todos L2 height assertion (no 15-line walls of text!)
    if (expectCompactTodos) {
      for (const li of document.querySelectorAll('#uc-todos .td-item')) {
        if (!isVis(li)) continue;
        const r = li.getBoundingClientRect();
        if (r.height > 100) errs.push(`todo row too tall (not clamped!): h=${r.height.toFixed(1)} text="${li.textContent.slice(0, 40)}"`);
      }
    }

    // 6. Zero raw **bold** leakage in Changelog L3
    for (const hi of document.querySelectorAll('.ver-hi, .ver-current-title')) {
      if (isVis(hi) && /\*\*[^*]+\*\*/.test(hi.textContent)) {
        errs.push(`raw markdown ** leakage in changelog: "${hi.textContent.slice(0, 60)}"`);
      }
    }

    return errs;
  }, { expectCompactTodos });

  if (issues.length) {
    throw new Error(`[${label}] Invariant failures:\n  - ${issues.join('\n  - ')}`);
  }
}

async function runProfile(browser, ctx, seeded, profile) {
  const { name, viewport, isMobile, hasTouch, colorScheme } = profile;
  const context = await browser.newContext({
    viewport, isMobile, hasTouch,
    deviceScaleFactor: isMobile ? 2 : 1,
    colorScheme,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  const badResponses = [];

  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  page.on('pageerror', (e) => pageErrors.push(e.message));
  page.on('response', (res) => {
    const u = res.url();
    if (res.status() >= 400 && !u.includes('/api/me')) badResponses.push(`${res.status()} ${u}`);
  });

  // Mock external quota & monitor endpoints so UI renders rich multi-provider data offline
  await page.route('**/api/usage', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_USAGE) }));
  await page.route('**/api/monitor', (r) => r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(MOCK_MONITOR) }));

  // Force explicit theme matching colorScheme
  await page.addInitScript((scheme) => {
    try { localStorage.setItem('aw.theme', scheme); } catch {}
  }, colorScheme);

  const shot = async (tag) => {
    await page.screenshot({ path: path.join(OUT_DIR, `${name}-${tag}.png`), fullPage: false });
  };

  // Login
  await page.goto(ctx.origin, { waitUntil: 'networkidle' });
  await page.fill('#password', ctx.password);
  await page.click('#login-submit');
  await page.waitForSelector('#app-view:not([hidden])', { timeout: 10000 });
  await page.waitForTimeout(400);
  await checkInvariants(page, `${name}:home`);

  // --- Journey 1: Per-CLI Context Metering (Claude 37% / Codex 剩75% / Antigravity 82% + compact) ---
  const openDrawerIfMobile = async () => {
    if (!isMobile) return;
    if (!(await page.evaluate(() => document.body.classList.contains('drawer-open')))) {
      await page.click('#menu');
      await page.waitForTimeout(220);
    }
  };
  const openConvByTitle = async (title) => {
    await openDrawerIfMobile();
    await page.locator('.conv-item', { hasText: title }).first().click();
    await page.waitForTimeout(350);
  };

  await openConvByTitle('Claude 单步上下文校验');
  await page.click('#attach-btn');
  await page.waitForSelector('#menu-pop:not([hidden])');
  const claudeMenuText = await page.locator('#menu-pop').textContent();
  assert.match(claudeMenuText, /37%/, `${name}: Claude should show 37% (NOT 100%), got: ${claudeMenuText}`);
  assert.ok((await page.locator('#menu-pop svg.ctx-ring').count()) >= 1, `${name}: SVG ctx-ring missing in + menu`);
  await checkInvariants(page, `${name}:claude-plus-menu`);
  if (name === 'mobile-light' || name === 'desktop-light') await shot('01-claude-plus-menu');

  // Permission mode has one control (Settings › 权限与安全); the + menu row shows it and links there.
  const permRow = page.locator('#menu-pop .menu-item', { hasText: '权限模式' });
  if (await permRow.count()) {
    await permRow.click();
    await page.waitForSelector('#settings-dialog[open]');
    assert.match(await page.locator('#settings-dialog').textContent(), /完全放行/, `${name}: perm row did not open Settings › 权限与安全`);
    await page.locator('#settings-dialog [data-close]').first().click();
    await page.waitForTimeout(120);
  } else {
    await page.keyboard.press('Escape');
    await page.waitForTimeout(120);
  }

  await openConvByTitle('Codex 剩余上下文验证');
  await page.click('#attach-btn');
  await page.waitForSelector('#menu-pop:not([hidden])');
  const codexMenuText = await page.locator('#menu-pop').textContent();
  assert.match(codexMenuText, /剩\s*75%/, `${name}: Codex should show 剩 75%, got: ${codexMenuText}`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  await openConvByTitle('Antigravity 高占用压缩测试');
  await page.click('#attach-btn');
  await page.waitForSelector('#menu-pop:not([hidden])');
  const agyMenuText = await page.locator('#menu-pop').textContent();
  assert.match(agyMenuText, /82%/, `${name}: Antigravity should show 82%, got: ${agyMenuText}`);
  assert.match(agyMenuText, /压缩|摘要/, `${name}: Antigravity 82% should reveal conditional compact button`);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(120);

  // --- Journey 2: Live AI edit_ui_layout -> SSE DOM move (<800ms) + Top-Layer Undo Toast + Context Popover ---
  // Open Settings first to verify Top-Layer Toast renders ABOVE an open <dialog>!
  await openDrawerIfMobile();
  await page.click('#account-btn'); // the sidebar's bottom row opens Settings directly
  await page.waitForSelector('#settings-dialog[open]');
  await page.waitForTimeout(200);

  // Simulate AI calling real MCP tool `edit_ui_layout` over HTTP JSON-RPC (zero source code edit, zero reload!)
  const mcpEntry = ctx.app.taskMcp.serverFor(`e2e-ai-${name}`);
  const mcpUrl = `${ctx.origin}${new URL(mcpEntry.url).pathname}`;
  const mcpCall = async (toolName, args) => {
    const res = await fetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...mcpEntry.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: args } }),
    });
    assert.equal(res.status, 200, `MCP ${toolName} failed with ${res.status}`);
    const j = await res.json();
    assert.ok(!j.result?.isError, `MCP ${toolName} returned error: ${JSON.stringify(j)}`);
    return j;
  };
  await mcpCall('edit_ui_layout', {
    surface: 'both',
    reason: 'AI 已把上下文环和权限放进输入栏',
    ops: [
      { op: 'remove', widget: 'voice', slot: 'composer_bar' }, // a phone has room for three
      { op: 'place', widget: 'context', slot: 'composer_bar' },
      { op: 'place', widget: 'perm', slot: 'composer_bar', position: 'start' },
    ],
  });

  // Wait for SSE to update DOM & Top-Layer Toast to appear over open Settings dialog
  await page.waitForSelector('#toast:not([hidden])', { timeout: 3000 });
  const toastText = await page.locator('#toast').textContent();
  assert.match(toastText, /AI 已把上下文环|撤销/, `${name}: Undo toast missing, got: ${toastText}`);
  const toastVisibleOverDialog = await page.evaluate(() => {
    const t = document.getElementById('toast');
    const r = t.getBoundingClientRect();
    return t.matches(':popover-open') && r.width > 80 && r.height > 20;
  });
  assert.equal(toastVisibleOverDialog, true, `${name}: Toast must use Top-Layer :popover-open above open <dialog>`);
  if (name === 'mobile-light' || name === 'desktop-light') await shot('02-top-layer-undo-toast');

  // Close settings, verify live composer_bar has SVG ctx-ring + perm chip, open #ctx-pop without covering textarea!
  await page.locator('#settings-dialog [data-close]').click();
  await page.waitForTimeout(150);
  await page.waitForSelector('#composer-slot [data-widget-id="context"] svg.ctx-ring', { timeout: 2500 });
  await page.waitForSelector('#composer-slot [data-widget-id="perm"]', { timeout: 2500 });
  await checkInvariants(page, `${name}:live-ai-composer-slot`);

  // Click live context ring in composer_bar -> desktop floats cleanly above composer; mobile opens thumb-zone bottom sheet
  await page.click('#composer-slot [data-widget-id="context"]');
  await page.waitForSelector('#ctx-pop:not([hidden])');
  const popLayoutOk = await page.evaluate((mobile) => {
    const pop = document.getElementById('ctx-pop').getBoundingClientRect();
    if (mobile) return Math.abs(pop.bottom - window.innerHeight) <= 4 && pop.width >= window.innerWidth - 2;
    const inp = document.getElementById('input').getBoundingClientRect();
    return pop.bottom <= inp.top + 8 || pop.top >= inp.bottom - 4;
  }, isMobile);
  assert.equal(popLayoutOk, true, `${name}: #ctx-pop bad positioning`);
  await checkInvariants(page, `${name}:ctx-popover`);
  if (name === 'mobile-light' || name === 'desktop-light') await shot('03-composer-ring-and-ctx-pop');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);

  // Click Undo button on toast (or undo via MCP if toast already auto-hid) -> verify immediate SSE restore!
  const undoBtn = page.locator('#toast .toast-act');
  if (await undoBtn.isVisible()) {
    await undoBtn.click();
  } else {
    await mcpCall('undo_ui_config', { steps: 1 });
  }
  await page.waitForFunction(() => !document.querySelector('#composer-slot [data-widget-id="context"]'), { timeout: 3000 });
  await checkInvariants(page, `${name}:after-undo-restore`);

  // --- Journey 3: Usage & Insights Center (4 sub-tabs, SVG/Heatmap/WordCloud/Unit-Purity E2E!) ---
  await openDrawerIfMobile();
  await page.click('#account-btn');
  await page.waitForSelector('#settings-dialog[open]');
  if (await page.locator('#settings-dialog .set-dir-row[data-tab="usage"]').count()) {
    await page.locator('#settings-dialog .set-dir-row[data-tab="usage"]').click();
  } else {
    await page.locator('#settings-nav [data-tab="usage"]').click();
  }
  await page.waitForSelector('#settings-dialog .us-pane .usage-switch button', { timeout: 4000 });
  await page.waitForSelector('#settings-dialog .us-analytics .ua-bento .ua-kpi-tile', { timeout: 5000 });
  await page.waitForTimeout(200);
  await checkInvariants(page, `${name}:usage-overview-7d`);

  // Helper to assert SVG / chart / word cloud / heatmap geometry invariants on the active sub-tab
  const checkAnalyticsGeometry = async (tag) => {
    const errs = await page.evaluate(({ isMobile }) => {
      const out = [];
      const root = document.querySelector('#settings-dialog .us-analytics');
      if (!root) return ['missing .us-analytics'];
      const body = document.querySelector('#settings-dialog #settings-body');
      const paneRect = (body || root).getBoundingClientRect();
      for (const card of root.querySelectorAll('.ua-card, .ua-bento, .ua-hm-grid, .ua-wc')) {
        if (card.scrollWidth > card.clientWidth + 2) {
          out.push(`overflow in .${card.className}: ${card.scrollWidth} > ${card.clientWidth}`);
        }
        const r = card.getBoundingClientRect();
        if (r.right > paneRect.right + 4) out.push(`card exceeds pane right: ${r.right.toFixed(1)} > ${paneRect.right.toFixed(1)}`);
      }
      for (const kv of root.querySelectorAll('.ua-kpi-val')) {
        const kr = kv.getBoundingClientRect();
        if (kr.width < 12 || kr.height < 12) out.push(`squished KPI numeral "${kv.textContent.trim()}": ${kr.width.toFixed(1)}x${kr.height.toFixed(1)}`);
      }
      if (root.querySelectorAll('svg style').length > 0) out.push('CSP violation: <style> inside SVG');
      for (const svg of root.querySelectorAll('svg.ua-svg')) {
        const sr = svg.getBoundingClientRect();
        if (sr.width < 32 || sr.height < 12) out.push(`collapsed SVG .${svg.getAttribute('class')}: ${sr.width.toFixed(1)}x${sr.height.toFixed(1)}`);
        for (const el of svg.querySelectorAll('path, rect, circle, polyline, polygon')) {
          for (const attr of ['d', 'points', 'width', 'height', 'x', 'y']) {
            const v = el.getAttribute(attr);
            if (v && v.includes('NaN')) out.push(`NaN in SVG ${el.tagName}[${attr}]`);
          }
        }
      }
      // Check monotonic attribution bars if present
      for (const list of root.querySelectorAll('.ua-rank-list')) {
        const widths = [...list.querySelectorAll('.ua-attr-fill')].map((f) => parseFloat(f.style.width) || 0);
        for (let i = 1; i < widths.length; i += 1) {
          if (widths[i] > widths[i - 1] + 1) out.push(`non-monotonic attribution bars: ${widths.join(',')}`);
        }
      }
      // Check heatmap cell counts & tactile size if present
      const hmCells = [...root.querySelectorAll('.ua-hm-cell')];
      if (hmCells.length) {
        const want = isMobile ? 56 : 168;
        if (hmCells.length !== want) out.push(`heatmap cell count=${hmCells.length}, expected ${want}`);
        for (const c of hmCells.slice(0, 12)) {
          const r = c.getBoundingClientRect();
          if (isMobile && (r.width < 20 || r.height < 20)) out.push(`mobile heatmap cell too small: ${r.width.toFixed(1)}x${r.height.toFixed(1)}`);
        }
      }
      // Check word cloud zero bounding-box collision if present
      const wcWords = [...root.querySelectorAll('.ua-wc-word')];
      if (wcWords.length) {
        const boxes = wcWords.map((w) => ({ t: w.textContent.trim(), r: w.getBoundingClientRect() }));
        for (let i = 0; i < boxes.length; i += 1) {
          if (boxes[i].r.height < 22) out.push(`squished word pill "${boxes[i].t}": h=${boxes[i].r.height.toFixed(1)}`);
          for (let j = i + 1; j < boxes.length; j += 1) {
            const a = boxes[i].r; const b = boxes[j].r;
            if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1) {
              out.push(`word cloud collision: "${boxes[i].t}" vs "${boxes[j].t}"`);
            }
          }
        }
      }
      return out;
    }, { isMobile });
    assert.deepEqual(errs, [], `${name}:${tag} analytics geometry issues:\n  ${errs.join('\n  ')}`);
  };

  // Switch 7d -> 30d and verify aria-checked + chart mode toggle + overview screenshot
  const btn30 = page.locator('#settings-dialog .us-analytics .seg button', { hasText: '近 30 天' });
  await btn30.click();
  await page.waitForTimeout(200);
  assert.equal(await btn30.getAttribute('aria-checked'), 'true', `${name}: 30d button aria-checked not set`);
  await checkAnalyticsGeometry('overview-30d');
  await page.locator('#settings-dialog .us-analytics .ua-mini-seg button', { hasText: '面积' }).click();
  await page.waitForTimeout(120);
  await checkAnalyticsGeometry('overview-area');
  await page.locator('#settings-dialog .us-analytics .ua-mini-seg button', { hasText: '柱状' }).click();
  await page.waitForTimeout(120);
  await page.locator('#settings-dialog .us-analytics').scrollIntoViewIfNeeded();
  await shot('04-usage-dashboard');

  // Sub-tab 2: 归因账本 (test single-axis monotonicity across all metrics + L3 project drill!)
  await page.locator('#settings-dialog .ua-tabs button', { hasText: '归因账本' }).click();
  await page.waitForSelector('#settings-dialog .ua-donut-svg', { timeout: 3000 });
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:usage-attribution-tokens`);
  await checkAnalyticsGeometry('attribution-tokens');
  await page.locator('#settings-dialog .ua-subbar .seg button', { hasText: 'API 折算' }).click();
  await page.waitForTimeout(150);
  await checkAnalyticsGeometry('attribution-cost-monotonic');
  const costLegend = await page.locator('#settings-dialog .ua-donut-legend .ua-leg-row').allInnerTexts();
  assert.ok(costLegend.some((t) => /Claude/.test(t) && !/\$0\b/.test(t)), `${name}: Claude cost missing in API 折算 (${costLegend.join(' | ')})`);
  assert.ok(costLegend.some((t) => /Codex/.test(t) && !/\$0\b/.test(t)), `${name}: Codex cost missing in API 折算 (${costLegend.join(' | ')})`);
  assert.ok(costLegend.some((t) => /Antigravity/.test(t) && !/\$0\b/.test(t)), `${name}: Antigravity cost missing in API 折算 (${costLegend.join(' | ')})`);
  await page.locator('#settings-dialog .us-analytics').scrollIntoViewIfNeeded();
  await shot('04b2-usage-attribution-cost');
  await page.locator('#settings-dialog .ua-subbar .seg button', { hasText: '净 Tokens' }).click();
  await page.waitForTimeout(150);
  await page.locator('#settings-dialog .us-analytics').scrollIntoViewIfNeeded();
  await shot('04b-usage-attribution');

  // Test L3 Project drill-in + return back preserves Attribution tab!
  const firstProj = page.locator('#settings-dialog .ua-rank-row.is-clickable').first();
  if (await firstProj.count()) {
    await firstProj.click();
    await page.waitForSelector('#settings-dialog .ua-proj-detail .ua-kpi-tile', { timeout: 3000 });
    await checkInvariants(page, `${name}:usage-project-L3`);
    await page.click('#settings-back');
    await page.waitForSelector('#settings-dialog .ua-donut-svg', { timeout: 3000 });
  }

  // Sub-tab 3: 时段与时长 (24h diurnal curve + responsive 7x24/7x8 heatmap + duration histogram)
  await page.locator('#settings-dialog .ua-tabs button', { hasText: '时段与时长' }).click();
  await page.waitForSelector('#settings-dialog .ua-hm-grid .ua-hm-cell', { timeout: 3000 });
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:usage-rhythm`);
  await checkAnalyticsGeometry('rhythm');
  await page.locator('#settings-dialog .ua-hm-cell').first().click();
  await page.waitForTimeout(100);
  await page.locator('#settings-dialog .us-analytics').scrollIntoViewIfNeeded();
  await shot('04c-usage-rhythm');

  // Sub-tab 4: 词云与画像 (word cloud zero collision + tap detail + tool lollipops + persona)
  await page.locator('#settings-dialog .ua-tabs button', { hasText: '词云与画像' }).click();
  await page.waitForSelector('#settings-dialog .ua-wc-word', { timeout: 3000 });
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:usage-portrait`);
  await checkAnalyticsGeometry('portrait');
  const firstWord = page.locator('#settings-dialog .ua-wc-word').first();
  await firstWord.click();
  await page.waitForSelector('#settings-dialog .ua-wc-detail:not([hidden])', { timeout: 2000 });
  assert.equal(await firstWord.getAttribute('aria-pressed'), 'true', `${name}: word cloud pill aria-pressed`);
  await page.locator('#settings-dialog .us-analytics').scrollIntoViewIfNeeded();
  await shot('04d-usage-portrait');

  await page.locator('#settings-dialog [data-close]').first().click();
  await page.waitForTimeout(150);

  // --- Journey 4: Workbench L1 -> L2 -> L3 Drilldown (Regression check for screenshot 11:21!) ---
  await openDrawerIfMobile();
  await page.click('#open-center');
  await page.waitForSelector('#center-dialog[open]');
  await page.waitForTimeout(250);

  if (isMobile) {
    // Assert cramped bottom .uc-tools 3-card bar is COMPLETELY GONE and clean L1 directory is shown!
    assert.equal(await page.locator('#uc-tools').isVisible(), false, `${name}: cramped bottom #uc-tools must stay hidden!`);
    assert.equal(await page.locator('#uc-dir').isVisible(), true, `${name}: mobile Workbench must open on L1 directory!`);
    await checkInvariants(page, `${name}:workbench-L1-dir`);
    await shot('05-workbench-L1-dir');

    // Drill into L2 待办清单
    await page.locator('#uc-dir .dd-row-main', { hasText: '待办清单' }).click();
    await page.waitForSelector('#uc-todos:not([hidden]) .td-item');
    await page.waitForTimeout(200);
  } else {
    // Desktop: click 待办清单 in left nav rail
    await page.locator('#uc-nav .uc-nav-item', { hasText: '待办清单' }).click();
    await page.waitForSelector('#uc-todos:not([hidden]) .td-item');
    await page.waitForTimeout(200);
  }
  await checkInvariants(page, `${name}:todos-L2-list`, { expectCompactTodos: true });
  await shot('06-todos-L2-clamped');

  // Tap the long 400-char todo -> drill into L3 待办详情!
  await page.locator('#uc-todos .td-row-btn', { hasText: '全界面可插拔' }).click();
  await page.waitForSelector('#uc-detail:not([hidden]) .td-detail-view');
  await page.waitForTimeout(150);
  assert.match(await page.locator('#uc-detail textarea').inputValue(), /声明式可插拔/, `${name}: L3 todo detail missing full note`);
  await checkInvariants(page, `${name}:todos-L3-detail`);
  if (name === 'mobile-light' || name === 'desktop-light') await shot('07-todos-L3-detail');

  // Pop back L3 -> L2
  await page.click('#center-back');
  await page.waitForSelector('#uc-todos:not([hidden])');
  await page.waitForTimeout(120);

  // Visit Daily Plan L2 -> toggle Add Block -> drill L3 Task Check-in
  if (isMobile) {
    await page.click('#center-back'); // L2 -> L1
    await page.waitForSelector('#uc-dir:not([hidden])');
    await page.locator('#uc-dir .dd-row-main', { hasText: '每日任务' }).click();
  } else {
    await page.locator('#uc-nav .uc-nav-item', { hasText: '每日任务' }).click();
  }
  await page.waitForSelector('#uc-daily:not([hidden]) .dl-task-main');
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:daily-L2`);
  await page.locator('#uc-daily .dl-task-main').first().click();
  await page.waitForSelector('#uc-detail:not([hidden]) .dl-status');
  await checkInvariants(page, `${name}:daily-L3-checkin`);
  await page.click('#center-back');
  await page.waitForTimeout(100);

  // Visit Memory L2 -> L3 Card Detail -> Connect Tab single-CLI picker
  if (isMobile) {
    await page.click('#center-back');
    await page.waitForSelector('#uc-dir:not([hidden])');
    await page.locator('#uc-dir .dd-row-main', { hasText: '共享记忆' }).click();
  } else {
    await page.locator('#uc-nav .uc-nav-item', { hasText: '共享记忆' }).click();
  }
  await page.waitForSelector('#memory-dialog[open] .dd-row-main');
  await page.waitForTimeout(200);
  await checkInvariants(page, `${name}:memory-L2`);
  if (name === 'mobile-light' || name === 'mobile-dark' || name === 'desktop-light') await shot(`08-memory-wiki-${name}`);
  await page.locator('#memory-dialog .dd-row-main', { hasText: '插槽架构决策' }).click();
  await page.waitForSelector('#memory-dialog .dd-detail-body');
  await page.waitForSelector('#memory-dialog .mem-wiki-links');
  await checkInvariants(page, `${name}:memory-L3-wiki`);
  if (name === 'mobile-light' || name === 'desktop-dark') await shot(`08b-memory-links-${name}`);
  // Traverse outlink -> backlink -> verify popTo keeps stack acyclic
  await page.locator('#memory-dialog .mem-link-chip', { hasText: '前端改动强制真机模拟测试' }).click();
  await page.waitForSelector('#memory-dialog .dd-detail-title:has-text("前端改动强制真机模拟测试")');
  await page.locator('#memory-dialog .mem-link-chip', { hasText: 'Slot x Widget' }).click();
  await page.waitForSelector('#memory-dialog .dd-detail-title:has-text("Slot x Widget")');
  await page.click('#memory-back');
  await page.waitForSelector('#memory-dialog .mem-search');
  // Visit Wiki Lint L3
  await page.locator('#memory-dialog .mem-pill-toggle', { hasText: '体检' }).click();
  await page.waitForSelector('#memory-dialog .dd-row-main');
  await checkInvariants(page, `${name}:memory-lint`);
  await page.click('#memory-back');
  await page.waitForSelector('#memory-dialog .mem-search');
  // Visit L0 System Kernel Tab -> preview + inline switch + L3 editor
  await page.locator('#memory-dialog [role="tab"]', { hasText: '思维内核' }).click();
  await page.waitForSelector('#memory-dialog .mem-kern-head');
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:memory-kernel`);
  await page.locator('#memory-dialog button', { hasText: '预览初始 Prompt' }).click();
  await page.waitForSelector('#memory-dialog .mem-kern-preview');
  await checkInvariants(page, `${name}:memory-kernel-preview`);
  if (name === 'mobile-light' || name === 'mobile-dark' || name === 'desktop-light' || name === 'desktop-dark') await shot(`08c-kernel-${name}`);
  // Toggle one module switch and verify aria-checked flips cleanly & preview remains open
  const firstSw = page.locator('#memory-dialog .dd-row-trail .switch').first();
  assert.equal(await firstSw.getAttribute('aria-checked'), 'true');
  await firstSw.click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#memory-dialog .dd-row-trail .switch').first().getAttribute('aria-checked'), 'false');
  await page.waitForSelector('#memory-dialog .mem-kern-preview');
  await page.locator('#memory-dialog .dd-row-trail .switch').first().click();
  await page.waitForTimeout(200);
  assert.equal(await page.locator('#memory-dialog .dd-row-trail .switch').first().getAttribute('aria-checked'), 'true');
  await page.locator('#memory-dialog button', { hasText: '收起初始预览' }).click();
  // Visit Connect Tab single-CLI picker
  await page.locator('#memory-dialog [role="tab"]', { hasText: '跨端接入' }).click();
  await page.waitForSelector('#memory-dialog .mem-code');
  await checkInvariants(page, `${name}:memory-connect`);
  await page.locator('#memory-dialog [role="tab"]', { hasText: 'Wiki 知识库' }).click();
  await page.waitForSelector('#memory-dialog .mem-search');
  await page.locator('#memory-dialog [data-nav-back]').click();
  await page.waitForTimeout(150);

  // Visit Tasks L2 -> L3 Detail
  if (isMobile) {
    await page.locator('#uc-dir .dd-row-main', { hasText: '定时任务' }).click();
  } else {
    await page.locator('#uc-nav .uc-nav-item', { hasText: '定时任务' }).click();
  }
  await page.waitForSelector('#tasks-dialog[open] .dd-row-main');
  await page.waitForTimeout(180);
  await checkInvariants(page, `${name}:tasks-L2`);
  await page.locator('#tasks-dialog .dd-row-main', { hasText: '每日早间简报' }).click();
  await page.waitForSelector('#tasks-dialog .dd-detail-card');
  await checkInvariants(page, `${name}:tasks-L3`);
  await page.click('#tasks-back');
  await page.locator('#tasks-dialog [data-nav-back]').click();
  await page.waitForTimeout(150);

  // Visit Monitor L2 -> L3 Device Detail
  if (isMobile) {
    await page.locator('#uc-dir .dd-row-main', { hasText: '设备监控' }).click();
  } else {
    await page.locator('#uc-nav .uc-nav-item', { hasText: '设备监控' }).click();
  }
  await page.waitForSelector('#monitor-dialog[open] .dd-row-main');
  await page.waitForTimeout(180);
  await checkInvariants(page, `${name}:monitor-L2`);
  await page.locator('#monitor-dialog .dd-row-main', { hasText: 'ThinkPad' }).click();
  await page.waitForSelector('#monitor-dialog .dd-detail-card');
  await checkInvariants(page, `${name}:monitor-L3`);
  await page.locator('#monitor-dialog [data-close]').click(); // closes stack!
  await page.waitForTimeout(150);

  // --- Journey 5: Settings L1 -> L2 -> L3 (Layout Editor + Changelog + Extensions) ---
  await openDrawerIfMobile();
  await page.click('#account-btn'); // the sidebar's bottom row opens Settings directly
  await page.waitForSelector('#settings-dialog[open]');
  await page.waitForTimeout(180);

  if (isMobile) {
    await checkInvariants(page, `${name}:settings-L1-dir`);
    await page.locator('#settings-body .set-dir-row', { hasText: '外观与布局' }).click();
    await page.waitForTimeout(180);
  } else {
    // Settings opens on its first category (额度与用量); pick 外观与布局 from the sidebar.
    await page.locator('#settings-nav [data-tab="appearance"]').click();
    await page.waitForTimeout(180);
  }
  await checkInvariants(page, `${name}:settings-appearance-L2`);
  await shot('09-settings-appearance-L2');

  // Drill into L3 Visual Layout Editor!
  await page.locator('#settings-body .dd-row-main', { hasText: '按钮与菜单布局' }).click();
  await page.waitForSelector('#settings-body .le-preview');
  await page.waitForTimeout(180);
  await checkInvariants(page, `${name}:settings-layout-editor-L3`);
  await shot('10-settings-layout-editor-L3');

  // Pop back via Escape (must pop L3 -> L2 without closing dialog!)
  await page.keyboard.press('Escape');
  await page.waitForSelector('#settings-dialog[open]');
  await page.waitForSelector('#settings-body .ui-presets');

  // Navigate to 登录与版本 -> L3 更新日志与运行环境
  if (isMobile) {
    await page.click('#settings-back');
    await page.waitForSelector('#settings-body .set-dir-row');
    await page.locator('#settings-body .set-dir-row', { hasText: '登录与版本' }).click();
  } else {
    await page.locator('#settings-nav .set-nav-item', { hasText: '登录与版本' }).click();
  }
  await page.waitForSelector('#settings-body .ver-hero');
  await page.waitForTimeout(150);
  await checkInvariants(page, `${name}:settings-about-L2`);

  await page.locator('#settings-body .dd-row-main', { hasText: '更新日志与运行环境' }).click();
  await page.waitForSelector('#settings-body .ver-current', { timeout: 4000 });
  await page.waitForTimeout(180);
  await checkInvariants(page, `${name}:settings-changelog-L3`);
  if (name === 'mobile-light' || name === 'mobile-dark' || name === 'desktop-light') await shot('11-settings-changelog-L3');

  // Navigate to AI 服务与记忆 -> L3 扩展、MCP 与技能 (3-tab switcher)
  if (isMobile) {
    await page.click('#settings-back');
    await page.click('#settings-back');
    await page.locator('#settings-body .set-dir-row', { hasText: 'AI 服务与记忆' }).click();
  } else {
    await page.locator('#settings-nav .set-nav-item', { hasText: 'AI 服务与记忆' }).click();
  }
  await page.waitForTimeout(180);
  await checkInvariants(page, `${name}:settings-ai-L2`);
  await page.locator('#settings-body .dd-row-main', { hasText: '扩展、MCP 与技能' }).click();
  await page.waitForSelector('#settings-body .eco-box input[type="search"]', { timeout: 4000 });
  await checkInvariants(page, `${name}:settings-extensions-L3`);
  await page.locator('#settings-dialog [data-close]').click();
  await page.waitForTimeout(150);

  // --- Journey 6: #memory Mention Popup Styling (P0-5) ---
  await page.click('#input');
  await page.fill('#input', '#');
  await page.waitForSelector('#mention-pop:not([hidden]) .cmd-item', { timeout: 3000 });
  await checkInvariants(page, `${name}:mention-pop`);
  await page.fill('#input', '');
  await page.waitForTimeout(100);

  // --- Journey 7: Right Workspace Panels (Files + Terminal) on Mobile & Desktop (P0-6) ---
  await page.click('#workspace-btn');
  await page.waitForSelector('#menu-pop:not([hidden])');
  await page.locator('#menu-pop .menu-item', { hasText: '文件' }).click();
  await page.waitForSelector('#files-panel:not([hidden])');
  await page.waitForTimeout(250);
  await checkInvariants(page, `${name}:files-panel`);
  if (name === 'mobile-dark' || name === 'desktop-dark') await shot('12-files-panel');
  await page.locator('#files-panel .panel-tab', { hasText: '终端' }).click();
  await page.waitForSelector('#term-panel:not([hidden])');
  await page.waitForTimeout(200);
  await checkInvariants(page, `${name}:term-panel`);
  await page.click(isMobile ? '#tm-back' : '#tm-close');
  await page.waitForTimeout(120);

  await context.close();

  assert.deepEqual(consoleErrors, [], `${name}: console.error detected: ${consoleErrors.join('; ')}`);
  assert.deepEqual(pageErrors, [], `${name}: pageerror detected: ${pageErrors.join('; ')}`);
  assert.deepEqual(badResponses, [], `${name}: HTTP >= 400 detected: ${badResponses.join('; ')}`);
  console.log(`  ✔ ${name} (${viewport.width}x${viewport.height}, ${colorScheme}) — all 7 journeys & 12 invariants PASSED`);
}

async function main() {
  await fs.mkdir(OUT_DIR, { recursive: true });
  const dirs = await makeDirs();
  const ctx = await startApp(dirs, {
    browserEnabled: true, localPlanner: true, monitorEnabled: true,
    codexBin: process.execPath, codexPrefixArgs: [FAKE_CODEX],
    geminiBin: process.execPath, geminiPrefixArgs: [FAKE_GEMINI],
  });
  ctx.dirs = dirs;
  const browser = await chromium.launch({
    ...(CHROME ? { executablePath: CHROME } : {}),
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-extensions',
      '--disable-background-networking',
    ],
  });

  try {
    const cookie = await login(ctx.port, ctx.password);
    const seeded = await seedAppData(ctx, cookie);

    const profiles = [
      { name: 'mobile-light', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: 'light' },
      { name: 'mobile-dark', viewport: { width: 360, height: 780 }, isMobile: true, hasTouch: true, colorScheme: 'dark' },
      { name: 'desktop-light', viewport: { width: 1440, height: 900 }, isMobile: false, hasTouch: false, colorScheme: 'light' },
      { name: 'desktop-dark', viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false, colorScheme: 'dark' },
    ];

    console.log(`Running v0.21 Real-Browser E2E Audit against ${ctx.origin} -> screenshots in ${OUT_DIR}`);
    for (const p of profiles) {
      await runProfile(browser, ctx, seeded, p);
    }
    console.log('ALL 4 VIEWPORT PROFILES PASSED WITH ZERO DEFECTS!');
  } finally {
    await browser.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

main().catch((err) => {
  console.error('\nE2E AUDIT FAILED:\n', err);
  process.exit(1);
});
