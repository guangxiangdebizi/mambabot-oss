import { FAILOVER_TOOL_NAMES } from './failover-tools.js';
import { TAKEOVER_TOOL_NAMES } from './takeover-tools.js';

export const SAFE_UI_MCP_TOOLS = [
  'get_platform_capabilities', 'get_ui_config', 'edit_ui_layout', 'undo_ui_config', 'reset_ui_config',
  ...FAILOVER_TOOL_NAMES, 'get_cli_settings', 'set_cli_setting',
  // Only shows the owner a screen; the owner does whatever is done on it.
  ...TAKEOVER_TOOL_NAMES,
  'report_missing_service', // only shows an entry in the reply (missing-tool.js)
];
export const SAFE_SNIPPET_TOOLS = ['list_prompt_templates', 'save_prompt_template'];
export const SAFE_CONVERSATION_TOOLS = ['read_conversation'];
export const SAFE_PROJECT_TOOLS = ['list_projects', 'project_team'];

// Keep the namespace: the same tool name on any other MCP server still requires approval.
function taskName(value) {
  if (typeof value !== 'string') return null;
  return /^(?:mcp__assistant-tasks__|assistant-tasks[ \t]*·[ \t]*)?([\w-]+)$/.exec(value.trim())?.[1] || null;
}

export const isSafeUiMcpTool = (value) => SAFE_UI_MCP_TOOLS.includes(taskName(value));
export const isSafeSnippetTool = (value) => SAFE_SNIPPET_TOOLS.includes(taskName(value));
export const isSafeProjectTool = (value) => SAFE_PROJECT_TOOLS.includes(taskName(value));
export const isSafeTaskTool = (value) => isSafeUiMcpTool(value) || isSafeSnippetTool(value) || isSafeProjectTool(value)
  || SAFE_CONVERSATION_TOOLS.includes(taskName(value));
