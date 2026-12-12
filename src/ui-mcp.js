// Flat, zero-oneOf MCP tools for real-time MambaBot UI customization (Claude / Codex / Antigravity safe).
import { FAILOVER_TOOL_NAMES } from './failover-tools.js';
import { DISTILL_DAYS_OPTIONS } from './memory-hub.js';
import { GUIDANCE_MODES, LIFECYCLE_STAGES } from './lifecycle.js';
import {
  CONDITION_FACT_IDS, CONDITION_OPS, DISPLAY_MODES, SLOT_IDS, SURFACE_IDS, WHEN_MODES, WIDGET_IDS,
  effectiveSlotsSummary,
} from './ui-layout-schema.js';
import {
  CENTER_LAYOUTS, CENTER_ORDER_IDS, CENTER_TABS, CHAT_WIDTHS, DENSITIES, MODULE_IDS,
  PRESET_META, PROACTIVE_DAYS_OPTIONS, TOPBAR_STYLES, TOPBAR_TOOLS, UI_PRESET_IDS,
} from './ui-config.js';

const TRI_ENUM = ['auto', 'on', 'off'];
const STAGE_ENUM = ['auto', ...LIFECYCLE_STAGES];

export const UI_TOOLS = [
  {
    name: 'get_platform_capabilities',
    description: '查询 MambaBot 平台当前服务器已启用的真实功能清单、全部可编排槽位（slots）与控件注册表（widgets）、展示条件因子（conditionFacts）、预设及当前配置。用户询问“平台有什么功能”“哪些控件可以移动”时优先调用。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_ui_config',
    description: '读取当前 MambaBot 界面配置、版本号 rev、撤销栈深度，以及按桌面端（desktop）和手机/触屏端（touch）计算好的最终生效槽位快照 effectiveSlots。调整界面前建议先读一次。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'edit_ui_layout',
    description: '实时修改 MambaBot 网页界面控件所在槽位、排序、展示条件与形态，毫秒级 SSE 推送到已打开页面生效（无需改源码、无需重启、无需刷新），并自动记录撤销栈供用户 1 键撤销。单次可传多条 ops 原子执行。',
    inputSchema: {
      type: 'object',
      required: ['ops'],
      additionalProperties: false,
      properties: {
        surface: { type: 'string', enum: ['both', ...SURFACE_IDS], description: '默认生效端型：both=桌面与手机同时改，desktop=仅键鼠宽屏，touch=仅手机/触屏。单条 op 可覆写。' },
        reason: { type: 'string', description: '简短中文说明（<=60字），直接展示在网页撤销 Toast 与历史记录中。' },
        expectedRev: { type: 'integer', description: '可选乐观锁版本号（来自 get_ui_config.rev）。' },
        dryRun: { type: 'boolean', description: 'true 时仅校验与预览 diff/warnings，不落盘不推送。' },
        autoEnableModule: { type: 'boolean', description: '默认 true：将已关闭模块的控件放入槽位时自动开启对应 modules.*。' },
        ops: {
          type: 'array',
          minItems: 1,
          maxItems: 20,
          items: {
            type: 'object',
            required: ['op'],
            additionalProperties: false,
            properties: {
              op: { type: 'string', enum: ['place', 'remove', 'reorder', 'set_rule', 'reset_slot'], description: 'place=放入或移动控件；remove=从槽位移除/隐藏；reorder=重排；set_rule=改展示条件或形态；reset_slot=恢复该槽位默认。' },
              surface: { type: 'string', enum: ['both', ...SURFACE_IDS] },
              widget: { type: 'string', description: `控件 id（${WIDGET_IDS.join(' / ')}）。` },
              slot: { type: 'string', description: `目标槽位 id（${SLOT_IDS.join(' / ')}）。` },
              fromSlot: { type: 'string', description: '仅 place(mode=move) 可选：仅从该源槽位移出。' },
              mode: { type: 'string', enum: ['move', 'copy'], description: 'place 专用：始终是移动。每个控件在同一端只放一处，传 copy 也按 move 处理并返回 DUPLICATE_MERGED 提示。' },
              position: { type: 'string', enum: ['start', 'end', 'before', 'after'], description: 'place 专用位置，默认 end。' },
              anchor: { type: 'string', description: 'position 为 before/after 时的参照控件 id。' },
              order: { type: 'array', items: { type: 'string' }, description: 'reorder 专用：按期望顺序列出置顶或完整 widget id，未列出项按原顺序顺延。' },
              display: { type: 'string', enum: DISPLAY_MODES, description: '可选呈现形态：auto / icon / icon_label / chip / menu_item。' },
              when: { type: 'string', enum: WHEN_MODES, description: '可选展示条件：auto（用控件默认）/ always（始终显示）/ conditional（按 conditions 求值）。' },
              conditions: {
                type: 'array',
                description: 'when=conditional 时的与条件（AND）列表，最多 4 条。',
                items: {
                  type: 'object',
                  required: ['fact', 'op', 'value'],
                  additionalProperties: false,
                  properties: {
                    fact: { type: 'string', enum: CONDITION_FACT_IDS },
                    op: { type: 'string', enum: CONDITION_OPS },
                    value: { type: 'string', description: '统一传字符串（如 "75"、"true"、"running"、"onboarding,familiar"），服务端按 fact 类型强转校验。' },
                  },
                },
              },
            },
          },
        },
      },
    },
  },
  {
    name: 'update_ui_config',
    description: '修改 MambaBot 全局界面预设、密度、对话阅读宽度、功能模块总开关、侧边栏、时间周期退隐策略或记忆/行为配置（只传需要改动的字段），修改后立即保存并实时推送到网页生效。控件挪位/增删/排序请优先用 edit_ui_layout。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        preset: { type: 'string', enum: UI_PRESET_IDS, description: '一键应用预设：simple 极简对话 / standard 标准 / pro 专业极客' },
        density: { type: 'string', enum: DENSITIES, description: '界面密度：compact / comfortable / spacious' },
        reason: { type: 'string', description: '可选：简短中文改动说明（展示在网页提示与撤销历史中）' },
        expectedRev: { type: 'integer', description: '可选乐观锁版本号' },
        dryRun: { type: 'boolean', description: 'true 时仅预览不落盘' },
        topbar: {
          type: 'object',
          additionalProperties: false,
          properties: {
            style: { type: 'string', enum: TOPBAR_STYLES, description: '右上角工具栏风格：collapsed / icons / labeled' },
            pinned: { type: 'array', items: { type: 'string', enum: TOPBAR_TOOLS }, description: '兼容字段：常驻右上角的面板 id' },
          },
        },
        modules: {
          type: 'object',
          additionalProperties: false,
          description: '按模块总开关启用或隐藏',
          properties: Object.fromEntries(MODULE_IDS.map((id) => [id, { type: 'boolean' }])),
        },
        center: {
          type: 'object',
          additionalProperties: false,
          properties: {
            layout: { type: 'string', enum: CENTER_LAYOUTS },
            defaultTab: { type: 'string', enum: CENTER_TABS },
            order: { type: 'array', items: { type: 'string', enum: CENTER_ORDER_IDS } },
          },
        },
        sidebar: {
          type: 'object',
          additionalProperties: false,
          properties: {
            defaultCollapsed: { type: 'boolean' },
            showProjects: { type: 'boolean' },
            showSearch: { type: 'boolean' },
          },
        },
        composer: {
          type: 'object',
          additionalProperties: false,
          properties: {
            showPermChip: { type: 'boolean' },
            showModelLabel: { type: 'boolean' },
            showHint: { type: 'string', enum: TRI_ENUM, description: '输入框下方快捷键提示：auto（随成熟度退隐）/ on / off' },
            showStarters: { type: 'string', enum: TRI_ENUM, description: '新对话空白页引导胶囊：auto / on / off' },
          },
        },
        guidance: {
          type: 'object',
          additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: GUIDANCE_MODES },
            stageOverride: { type: 'string', enum: STAGE_ENUM, description: 'auto（按使用周期自动）或 onboarding / familiar / veteran' },
          },
        },
        chat: {
          type: 'object',
          additionalProperties: false,
          properties: {
            width: { type: 'string', enum: CHAT_WIDTHS },
            showTimestamps: { type: 'boolean' },
            showModelBadge: { type: 'boolean' },
            showToolDetails: { type: 'boolean' },
          },
        },
        telemetry: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            proactiveDays: { type: 'integer', enum: PROACTIVE_DAYS_OPTIONS },
          },
        },
        memory: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            autoInject: { type: 'boolean' },
            autoDistill: { type: 'boolean' },
            distillDays: { type: 'integer', enum: DISTILL_DAYS_OPTIONS },
            shareAcrossAgents: { type: 'boolean' },
            remoteSync: { type: 'boolean' },
          },
        },
      },
    },
  },
  {
    name: 'undo_ui_config',
    description: '撤销最近的 MambaBot 界面布局或配置修改，立即同步回网页端；传 listHistory=true 可查看最近 30 步变更历史。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        steps: { type: 'integer', minimum: 1, maximum: 20, description: '回退步数，默认 1。' },
        targetRev: { type: 'integer', description: '可选：直接回滚到指定历史版本号 rev。' },
        listHistory: { type: 'boolean', description: 'true 时仅返回最近变更历史列表，不执行回滚。' },
        reason: { type: 'string', description: '可选说明。' },
      },
    },
  },
  {
    name: 'reset_ui_config',
    description: '恢复 MambaBot 界面配置为默认值（重置前自动压入撤销栈，随时可撤回），并立即同步到网页端。',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: { type: 'string', enum: ['all', 'layout', ...SURFACE_IDS], description: '默认 all（全部恢复为标准预设）；layout=仅恢复双端槽位布局；desktop/touch=仅恢复单端布局。' },
        reason: { type: 'string', description: '可选说明。' },
      },
    },
  },
];

export const UI_TOOL_NAMES = new Set(UI_TOOLS.map((t) => t.name));

/** Reversible, non-sensitive UI tools that can execute immediately without blocking on approval cards. */
export const SAFE_UI_MCP_TOOLS = [
  'get_platform_capabilities',
  'get_ui_config',
  'edit_ui_layout',
  'undo_ui_config',
  'reset_ui_config',
  // The owner's own 额度用完时自动换用 chain (failover.js): shown and undone in Settings.
  ...FAILOVER_TOOL_NAMES,
  // cli-settings-mcp.js: only harmless CLI settings are offered, and only MambaBot's replies change.
  'get_cli_settings',
  'set_cli_setting',
];

const SAFE_SET = new Set(SAFE_UI_MCP_TOOLS);

/** Matches Claude/Codex/Antigravity MCP tool names (e.g. mcp__assistant-tasks__edit_ui_layout). */
export function isSafeUiMcpTool(toolName) {
  const s = String(toolName || '').trim();
  if (SAFE_SET.has(s)) return true;
  const m = s.match(/^mcp__assistant-tasks__([\w-]+)$/);
  return Boolean(m && SAFE_SET.has(m[1]));
}

export async function uiToolCall(adapter, name, args = {}) {
  switch (name) {
    case 'get_platform_capabilities':
      return adapter.capabilities();
    case 'get_ui_config': {
      const uiConfig = adapter.get();
      return {
        uiConfig,
        ...adapter.meta(),
        effectiveSlots: effectiveSlotsSummary(uiConfig.layout),
        presets: Object.values(PRESET_META),
      };
    }
    case 'edit_ui_layout':
      return adapter.editLayout(args || {}, { actor: 'ai' });
    case 'update_ui_config': {
      const { reason, expectedRev, dryRun, ...patch } = args || {};
      return adapter.updateWithMeta(patch, { actor: 'ai', reason, expectedRev, dryRun });
    }
    case 'undo_ui_config':
      if (args?.listHistory) return { ...adapter.meta(), history: adapter.history(30) };
      return adapter.undo(args || {}, { actor: 'ai' });
    case 'reset_ui_config':
      return adapter.reset(args || {}, { actor: 'ai' });
    default:
      throw new Error(`未知工具 ${name}`);
  }
}
