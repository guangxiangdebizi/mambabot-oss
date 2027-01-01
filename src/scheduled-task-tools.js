export const NOTIFY_MODES = ['on_error', 'always', 'never'];
export const OUTCOMES = ['ok', 'needs_owner'];

const scopeField = { type: ['string', 'null'], description: '工作空间 id（见 list_scheduled_tasks 的 projects 和 currentProjectId）；null 表示全局。省略时新建为全局、修改时保持原归属、查询时列出全部。' };
const notifyField = {
  type: 'string', enum: NOTIFY_MODES,
  description: '何时通知所有者。on_error（默认）：执行失败、超时，或执行时报告了 needs_owner（见 report_task_outcome），适合巡检、值守这类没事不必打扰的任务；always：每次执行完都通知并附结果摘要，适合所有者每次都要看结果的任务；never：一律不通知，失败也不通知，只在所有者明确要求时用。',
};
const timingFields = {
  scheduleKind: { type: 'string', enum: ['cron', 'once', 'after', 'webhook'], description: '重复使用 cron；单次使用 once 和 runAt；上游成功后使用 after 和 afterTaskId；webhook 由所有者在详情生成密钥后外部触发。' },
  afterTaskId: { type: ['string', 'null'], description: '同一工作空间的上游任务 id，接力时必填' },
  requireOk: { type: 'boolean', description: '仅在运行成功且最终服务用 report_task_outcome 明确报告 ok 时启动下游并发送结果回调。默认关闭。不支持结果报告的服务开启后不会接力。' },
  dynamicPrompt: { type: 'boolean', description: '勾选后才展开 {{date}} {{time}} {{now}} {{trigger}} {{task.name}} {{input.字段}} {{upstream.output}} {{upstream.runId}}，缺值中止。' },
  variables: { type: 'object', description: 'input 默认值，运行参数逐字段覆盖，勿填密钥' },
  runAt: { type: 'string', description: '单次执行时间，ISO 8601；不带时区时按服务器时间解释' },
  timeoutSec: { type: 'integer', minimum: 60, maximum: 14400, description: '可选：最长总运行上限（秒，默认 3600，即 60 分钟）' },
  stallTimeoutSec: { type: 'integer', minimum: 0, maximum: 3600, description: '可选：连续无输出响应超时（秒，默认 600，即 10 分钟；0 表示关闭卡死检测）' },
  accountPool: {
    type: ['array', 'null'], items: { type: 'string' }, minItems: 1,
    description: '仅在所有者指定的账号中按剩余额度调度，不使用全局换用链。填 runtimes 中 poolEligible=true 的服务器 Codex 订阅账号 runtime 列表。任务 runtime 不会自动加入。必须明确指定 model 和支持的 effort，不可同时设置 fallback；null 恢复固定账号。',
  },
  fallback: {
    type: ['object', 'null'], required: ['runtime'], additionalProperties: false,
    properties: { runtime: { type: 'string' }, model: { type: ['string', 'null'] }, effort: { type: ['string', 'null'] } },
    description: '这个任务的后备服务：任务的服务额度用完、余额不足、登录失效或电脑离线时，服务器当场换它在同一对话接着做，成功后照常接力。不要另建任务轮询监看额度。null 为不设（未启用账号池时跟随全局换用设置）。',
  },
};

export const SCHEDULED_TASK_TOOLS = [
  {
    name: 'list_scheduled_tasks',
    description: '列出所有者在 assistant-web 里的定时任务（id、名称、cron、指令、AI 服务 runtime、账号池 accountPool、模型、推理强度、启用状态、通知方式、下次/上次运行时间和结果），以及可选的 AI 服务（runtimes，每个带默认模型和可选模型及其推理强度）。找某个任务先用 query。未设置 accountPool 时按任务的 runtime 运行；列表里没写的字段是默认值，没写 model/effort 表示用该服务的默认模型/强度。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: scopeField,
        id: { type: 'string', description: '只取这一个任务，含完整指令和全部设置。不传时列表里的长指令只给开头（promptPreview）' },
        query: { type: 'string', description: '在名称和完整指令里找，不分大小写；空格隔开的几个词要都有' },
        enabled: { type: 'boolean', description: 'true 只列已启用的，false 只列已停用的' },
        offset: { type: 'integer', minimum: 0, description: '任务多时一次列不完：传上次返回的 nextOffset 接着列' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'create_scheduled_task',
    description: '新建定时任务。到点发送 prompt。cron 依次为分、时、日、月、星期，按 list_scheduled_tasks 返回的 timezone 计时。在当前工作空间创建时传 currentProjectId。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '简短名称' },
        projectId: scopeField,
        ...timingFields,
        prompt: { type: 'string', description: '到点时发送给 AI 的完整指令' },
        cron: { type: 'string', description: '例如 "0 9 * * *" 表示每天 9:00' },
        enabled: { type: 'boolean' },
        runtime: { type: 'string', description: '可选：AI 服务 id（见 list_scheduled_tasks 返回的 runtimes），不填则用当前对话所用的服务' },
        model: { type: ['string', 'null'], description: '可选：该 runtime 下的模型值，null=该服务的默认模型' },
        effort: { type: ['string', 'null'], description: '可选：推理强度，必须是该模型支持的级别，null=跟随默认' },
        target: { type: 'string', enum: ['new', 'same'], description: 'new=每次新建对话，same=始终写入同一个对话' },
        notifyMode: notifyField,
      },
      required: ['name', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'update_scheduled_task',
    description: '修改已有定时任务的任意字段（只传要改的字段）。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }, name: { type: 'string' }, prompt: { type: 'string' }, cron: { type: 'string' },
        projectId: scopeField,
        ...timingFields,
        enabled: { type: 'boolean' },
        runtime: { type: 'string', description: 'AI 服务 id；换服务而不传 model 时模型改为该服务的默认模型' },
        model: { type: ['string', 'null'], description: 'null=该服务的默认模型' },
        effort: { type: ['string', 'null'], description: 'null=跟随默认；可以单独修改' },
        target: { type: 'string', enum: ['new', 'same'] },
        notifyMode: notifyField,
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
  {
    name: 'delete_scheduled_task',
    description: '删除一个定时任务。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'run_scheduled_task',
    description: '立即运行并可传入动态变量，成功也将触发下游与已配置的回调。',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, input: { type: 'object' } }, required: ['id'], additionalProperties: false },
  },
  {
    name: 'list_task_runs',
    description: '查看指定定时任务的近期执行历史记录（开始/结束时间、耗时、成功/失败/超时状态、错误信息、执行时报告的结果 outcome 与 summary、关联对话 id）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

/** Offered to a reply only while it carries out a scheduled task, and about that run only (schedule.js). */
export const REPORT_TOOL = {
  name: 'report_task_outcome',
  description: '报告当前这次定时任务执行的结果，结束前调用一次；情况有变可以再报，以最后一次为准。所有者是否收到通知由任务的 notifyMode 决定。',
  inputSchema: {
    type: 'object',
    properties: {
      outcome: { type: 'string', enum: OUTCOMES, description: 'ok：做完了，所有者不用管。needs_owner：有事要所有者来做或拿主意（重新登录、付款、授权、选方案），或者任务没能做成。' },
      summary: { type: 'string', description: '给所有者看的一两句话，会原样出现在通知和执行记录里。ok 写结果，needs_owner 写清出了什么事、要所有者做什么。' },
    },
    required: ['outcome', 'summary'],
    additionalProperties: false,
  },
};

/**
 * Goes with the message a scheduled run sends: some CLIs list MCP tools by name only, and a chat
 * that goes on keeps the system prompt it began with. Not after a slash command, which would take
 * it for its arguments.
 */
export const reportNote = (prompt) => (/^\/[\w:-]+(?:\s|$)/.test(prompt) ? ''
  : `\n\n[这是一次定时执行：结束前用 assistant-tasks 的 ${REPORT_TOOL.name} 工具报告结果，有事要所有者处理就报 needs_owner]`);
