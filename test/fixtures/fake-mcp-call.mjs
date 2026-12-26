// What the fake CLIs do for a prompt `mcp:<tool>:<argument>`: call one of MambaBot's MCP tools the
// way a real CLI does (JSON-RPC over HTTP, with the bearer token it was given) and answer with what
// came back, plus the token (so a test can check it no longer works once the reply has ended).
// `servers`: { name: { url, headers: { Authorization } } }.
import http from 'node:http';

const SERVER_OF = { show_file: 'assistant-media' };
const ARGS = { add_todo: (a) => ({ text: a }), show_file: (a) => ({ path: a }), memory_search: (a) => ({ query: a }),
  read_conversation: (a) => ({ id: a.split(/\s/)[0] }),
  report_task_outcome: (a) => { const [, outcome, summary] = /^(\S*) ?(.*)/.exec(a); return { outcome, summary }; } };

export const isMcpPrompt = (text) => String(text).startsWith('mcp:');

function post(url, headers, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', agent: false, headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text.match(/^data: ?(.*)$/m)?.[1] || text); } catch { /* not json */ }
        resolve({ status: res.statusCode, json, text, session: res.headers['mcp-session-id'] });
      });
    });
    req.on('error', reject);
    req.end(data);
  });
}

export async function mcpPrompt(text, servers) {
  const [, tool, arg = ''] = String(text).match(/^mcp:([a-z_]+):?([\s\S]*)$/) || [];
  if (tool === 'browse') return browse(servers?.['project-browser'], arg.split(/\s/)[0]).catch((err) => `BROWSER_FAIL:${err.stack}`);
  const name = SERVER_OF[tool] || 'assistant-tasks';
  const s = servers?.[name];
  if (!s) return `MCP_NONE:${name}`;
  try {
    const res = await post(s.url, s.headers || {}, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: (ARGS[tool] || (() => ({})))(arg) } });
    const result = res.json?.result;
    return `MCP:${res.status}:${result?.isError ? 'ERR:' : ''}${result?.content?.[0]?.text || res.text} AUTH:${s.headers?.Authorization || ''} URL:${s.url}`;
  } catch (err) {
    return `MCP_FAIL:${err.message}`;
  }
}

/** `mcp:browse:<url>`: the project's browser, from the handshake to a call, as a CLI goes about it. */
async function browse(s, url) {
  if (!s) return 'MCP_NONE:project-browser';
  const init = await post(s.url, s.headers || {}, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
  const headers = { ...s.headers, 'mcp-session-id': init.session };
  const list = await post(s.url, headers, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const tool = list.json.result.tools[0].name;
  const res = await post(s.url, headers, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: tool, arguments: { url } } });
  return `BROWSER:${init.json.result.serverInfo.name}:${tool}:${res.json.result.isError ? 'ERR:' : ''}${res.json.result.content[0].text}`;
}

/** ACP's server list ({ name, url, headers: [{ name, value }] }) in the form above. */
export const fromAcp = (list) => Object.fromEntries((list || []).map((s) => [s.name, { url: s.url, headers: Object.fromEntries((s.headers || []).map((h) => [h.name, h.value])) }]));
