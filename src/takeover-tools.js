// The `assistant-tasks` MCP tools that hand a browser on any connected computer to the owner
// (takeover.js). Kept free of imports: task-tool-policy.js lists them as safe tools.

export const TAKEOVER_TOOLS = [
  {
    name: 'request_takeover',
    description: '把某台电脑上浏览器的实时画面交给所有者本人操作（人机验证、登录、扫码、短信验证码、需要本人确认的步骤）。适用于开着远程调试端口的 Chrome / Edge / Waymark / BrowserOS，端口会自动查找。所有者的手机和网页会立即弹出画面，本人直接点按。返回里 notified 说明这次有没有重新提醒所有者，reused 表示同一页面的请求还在等。调用后用 await_takeover 等结果，期间不要操作该页面，也不要自己识别或点击验证码。',
    inputSchema: {
      type: 'object',
      properties: {
        reason: { type: 'string', description: '简述需要所有者做什么，用你回复所有者的语言' },
        kind: { type: 'string', enum: ['captcha', 'login', 'approval', 'other'] },
        host: { type: ['string', 'null'], description: '浏览器所在电脑的 SSH 别名（已接入 MambaBot 的电脑）。null 是服务器本机；不传时为当前对话所在的电脑' },
        url_contains: { type: 'string', description: '目标页面网址里的一段，例如 claude.ai，用来在多个浏览器和标签页里找到它' },
        port: { type: 'integer', minimum: 1, maximum: 65535, description: '可选：已知调试端口时直接指定，自动查找找不到时也用它' },
        restart: { type: 'boolean', description: '可选：同一页面已有请求时，结束旧的，重新连接并再次提醒。所有者说画面打不开、要求重开时传 true' },
      },
      required: ['reason', 'url_contains'],
      additionalProperties: false,
    },
  },
  {
    name: 'await_takeover',
    description: '等待所有者操作完。返回 status：waiting（还没好，继续调用）、resolved（所有者点了完成，先核实页面结果再继续）、cancelled、expired、lost（浏览器或页面关了）、replaced（换成了新的请求，改等 replaced_by）。waiting 时 screen 说明所有者那边的情况：not_open（还没打开画面）、open（正在看或操作）、failed（没拿到画面，原因在 problem，所有者可以在手机上重试；也可以换端口或带 restart 重新请求）。',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 5, maximum: 110 } },
      required: ['id'],
      additionalProperties: false,
    },
  },
];

export const TAKEOVER_TOOL_NAMES = TAKEOVER_TOOLS.map((t) => t.name);
