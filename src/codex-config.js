// How a Codex app-server is started (arguments, environment, MambaBot's MCP servers) and how a
// message's content becomes Codex input. Split from codex.js, which keeps the protocol and runner.
import { sanitizeChildEnv } from './proc.js';

function toml(value) {
  if (Array.isArray(value)) return `[${value.map(toml).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${toml(v)}`).join(', ')} }`;
  return JSON.stringify(value);
}

/** MCP servers as Codex `-c` options, header values in `env`; `merge`: added to another computer's own list, optional. */
export function codexMcpConfig(servers = [], permissionMode = 'manual', { merge = false, plan = null } = {}) {
  const env = {};
  const mcp = {};
  if (plan && !merge) {
    for (const name of plan.disabled) mcp[name] = { enabled: false };
    for (const [name, spec] of Object.entries(plan.additions)) {
      mcp[name] = { ...spec, required: false, default_tools_approval_mode: 'prompt' };
    }
  }
  servers.forEach((server, index) => {
    const headers = {};
    for (const [i, header] of (server.headers || []).entries()) {
      const name = `AW_CODEX_MCP_${index}_${i}`;
      env[name] = header.value; headers[header.name] = name;
    }
    mcp[server.name] = { url: server.url, env_http_headers: headers, required: !merge,
      default_tools_approval_mode: permissionMode === 'bypassPermissions' ? 'auto' : permissionMode === 'auto' ? 'writes' : 'prompt' };
  });
  const args = merge ? Object.entries(mcp).flatMap(([name, s]) => ['-c', `mcp_servers.${name}=${toml(s)}`]) : ['-c', `mcp_servers=${toml(mcp)}`];
  return { env, args };
}

export function codexProcessConfig(cfg, servers = [], permissionMode = 'manual', plan = null, { codexHome = cfg.codexHome } = {}) {
  const mcp = codexMcpConfig(servers, permissionMode, { plan });
  const env = sanitizeChildEnv(process.env, { CODEX_HOME: codexHome || cfg.codexHome, NO_COLOR: '1', ...mcp.env });
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'OPENAI_BASE_URL']) delete env[key];
  const provider = [];
  if (cfg.codexProvider) {
    if (!/^[A-Za-z][\w-]{0,63}$/.test(cfg.codexProvider) || ['openai', 'ollama', 'lmstudio'].includes(cfg.codexProvider)
      || !/^[a-zA-Z0-9][\w.:/-]{0,127}$/.test(cfg.codexProviderModel || '') || cfg.codexEmail) {
      throw new Error('请配置独立的 Codex 服务商和模型，并取消 ChatGPT 邮箱绑定');
    }
    if (!process.env.AW_CODEX_PROVIDER_KEY) throw new Error('缺少 Codex 服务商凭据');
    env.MAMBABOT_PROVIDER_KEY = process.env.AW_CODEX_PROVIDER_KEY;
    provider.push('-c', 'model_provider=' + toml(cfg.codexProvider), '-c', 'model=' + toml(cfg.codexProviderModel),
      '-c', 'model_providers.' + cfg.codexProvider + '.env_key="MAMBABOT_PROVIDER_KEY"');
  }
  return { env, args: [...(cfg.codexPrefixArgs || []), ...provider, '-c', 'cli_auth_credentials_store="file"',
    ...mcp.args, '-c', 'mcp_optional_startup_grace_ms=0', 'app-server', '--stdio'] };
}

export function codexInput(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'image' && part.source?.type === 'base64') return { type: 'image', url: `data:${part.source.media_type};base64,${part.source.data}` };
    throw new Error('Codex 暂不支持这个附件格式，请改用文本或图片');
  });
}
