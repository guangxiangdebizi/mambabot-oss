// The `assistant-tasks` MCP tools for 额度用完时自动换用 (failover.js), so the owner can say
// 「额度用完就换 Codex」 in any chat. Keep runtime dependencies out of the tool policy.
import { MAX_CHAIN } from '../public/failover-limits.js';

export const FAILOVER_TOOLS = [
  {
    name: 'get_failover_chain',
    description: '查看「额度用完时自动换用」：是否开启、适用范围（all=全部回复，scheduledOnly=仅定时任务，codexChat=仅列表内本机 Codex 对话额度耗尽）、换用顺序（每项是 AI 服务 runtime、模型 model、推理强度 effort，null=该服务默认），以及可选的 AI 服务（runtimes，每个带可选模型及推理强度）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'set_failover_chain',
    description: '修改「额度用完时自动换用」。开启后，回复因额度用完、余额不足、登录失效或所在电脑连不上而失败时，按 chain 顺序换下一个 AI 服务继续同一条回复（带上对话内容，并在对话里留一张说明卡片；每条回复每个服务最多用一次）。只传要改的字段；传 chain 时整体替换。例：所有者说「额度用完就换 Codex」→ enabled=true，chain=[{"runtime":"codex"}]。runtime 取 get_failover_chain 返回的 runtimes[].runtime。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean' },
        scope: { type: 'string', enum: ['all', 'scheduledOnly', 'codexChat'], description: 'all=全部回复（默认），scheduledOnly=仅定时任务，codexChat=仅列表内本机 Codex 对话额度耗尽时在列表内的本机空间之间切换，不含定时任务' },
        chain: {
          type: 'array',
          maxItems: MAX_CHAIN,
          description: '换用顺序，从前往后依次尝试',
          items: {
            type: 'object',
            properties: {
              runtime: { type: 'string', description: 'AI 服务 id' },
              model: { type: ['string', 'null'], description: 'null=该服务的默认模型' },
              effort: { type: ['string', 'null'], description: 'null=跟随默认' },
            },
            required: ['runtime'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
  },
];

export const FAILOVER_TOOL_NAMES = FAILOVER_TOOLS.map((t) => t.name);
