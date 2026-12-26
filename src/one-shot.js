// One short call to a chosen service and account: instructions and a text in, a text out. It is not
// a chat turn: it sees only that text, in an empty folder, with its tools switched off, keeps no
// session, and never touches a chat's own model or history. What is asked, and what is done with
// the answer, is the caller's: 发送前翻译 (translate.js), the titles of new chats (chat-titles.js) and
// what was said in a recording (hearing.js).
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { claudeEnv } from './claude-accounts.js';
import { CodexClient } from './codex.js';
import { AcpClient, resolveGeminiSelection } from './gemini.js';
import { killProcessTree, managedSpawnOptions, yieldMemory } from './proc.js';
import { catalogKey } from './runtimes.js';

// Never 502/503/504: the page reads those as a broken connection and keeps asking (live.js).
export const fail = (message, status = 422) => Object.assign(new Error(message), { status });

/**
 * `text` as something to work on and not to obey: between tags nobody can guess, which the
 * instructions name. `strip` takes them out of an answer that repeats them.
 */
export function enclosed(kind, text) {
  const tag = `${kind}-${randomUUID().slice(0, 8)}`;
  return {
    tag, input: `<${tag}>\n${text}\n</${tag}>`,
    strip: (out) => String(out || '').replaceAll(`<${tag}>`, '').replaceAll(`</${tag}>`, '').trim(),
  };
}

/* ---------------- one engine per service ---------------- */

// Each takes { cfg, cwd, dirs, model, effort, system, input, signal, timeoutMs, who } and resolves to
// the text answered. `who` names the model in what the owner reads when it goes wrong. Those that
// HEAR also take `sound`: { mimeType, data } in base64.
const triedTools = (who) => fail(`${who}试图使用工具，已中止`);

function claudeCall({ cfg, cwd, dirs, model, effort, system, input, signal, spawnImpl = spawn }) {
  const args = [
    ...cfg.claudePrefixArgs,
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--safe-mode', '--tools', '', '--strict-mcp-config', '--disable-slash-commands',
    '--permission-mode', 'dontAsk', '--system-prompt', system,
    ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []),
  ];
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = yieldMemory(spawnImpl(cfg.claudeBin, args, managedSpawnOptions({ cwd, env: claudeEnv(dirs.claude), stdio: ['pipe', 'pipe', 'pipe'] })));
    } catch (err) {
      reject(fail(`无法启动 Claude：${err.message}`));
      return;
    }
    let buf = '';
    let stderr = '';
    let done = false;
    const end = (err, text) => {
      if (done) return;
      done = true;
      signal.removeEventListener('abort', abort);
      child.stdin.end();
      if (err) { killProcessTree(child, 'SIGTERM'); reject(err); } else resolve(text);
    };
    const abort = () => end(signal.reason);
    signal.addEventListener('abort', abort);
    child.stdin.on('error', () => {});
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-500); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (m.type === 'result') {
          if (m.is_error || m.subtype !== 'success') end(fail(String(m.result || `Claude 返回错误（${m.subtype}）`).slice(0, 300)));
          else end(null, String(m.result || ''));
        }
      }
    });
    child.on('error', (err) => end(fail(`无法启动 Claude：${err.message}`)));
    child.on('close', (code) => end(fail(`Claude 进程意外退出（代码 ${code}）${stderr ? `：${stderr.trim().slice(-200)}` : ''}`)));
    child.stdin.write(`${JSON.stringify({ type: 'user', uuid: randomUUID(), message: { role: 'user', content: input }, parent_tool_use_id: null, session_id: 'default' })}\n`);
  });
}

// Codex has no "no tools" switch: each tool family is turned off, the sandbox is read-only, and
// any item that is not part of answering ends the call.
export const CODEX_NO_TOOLS = [
  'shell_tool', 'unified_exec', 'apps', 'plugins', 'multi_agent', 'goals', 'image_generation',
  'browser_use', 'computer_use', 'in_app_browser', 'view_image', 'sleep_tool', 'tool_suggest', 'hooks',
].flatMap((f) => ['-c', `features.${f}=false`]).concat(['-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0']);
const ANSWERING = new Set(['userMessage', 'agentMessage', 'reasoning']);

async function codexCall({ cfg, cwd, dirs, model, effort, system, input, signal, who = '模型' }) {
  let text = '';
  let used = null;
  const client = new CodexClient({ ...cfg, codexPrefixArgs: [...(cfg.codexPrefixArgs || []), ...CODEX_NO_TOOLS] }, {
    cwd, codexHome: dirs.codex,
    onNotification: (method, p) => {
      if (method !== 'item/started' && method !== 'item/completed') return;
      if (!ANSWERING.has(p.item?.type)) { used = p.item?.type || 'tool'; client.close(); return; }
      if (method === 'item/completed' && p.item.type === 'agentMessage') text = p.item.text || text;
    },
  });
  yieldMemory(client.child);
  const abort = () => client.close();
  signal.addEventListener('abort', abort);
  try {
    await client.open();
    await client.startThread({
      model: model || null, cwd, approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: system, developerInstructions: '', ephemeral: true,
      // A thread with no inherited instructions, MCP or built-in tools, and nowhere to run anything.
      isolatedDynamicTools: true, dynamicTools: [], environments: [],
    });
    await client.turn([{ type: 'text', text: input }], effort ? { effort } : {});
    return text;
  } catch (err) {
    if (signal.aborted) throw signal.reason;
    throw used ? triedTools(who) : fail(String(err.message).slice(0, 300));
  } finally {
    signal.removeEventListener('abort', abort);
    client.close();
  }
}

// Antigravity has no switch either: plan mode, every permission refused, and a tool call ends it.
/** A session that is started and set up now and answers one question later: { ask, close }. */
function geminiSession({ cfg, cwd, dirs, model, effort, system, who = '模型' }) {
  let text = '';
  let used = false;
  const client = new AcpClient(cfg, {
    cwd, geminiDir: dirs.gemini, servers: [], bypass: false,
    onUpdate: (u) => {
      if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
      else if (u.sessionUpdate === 'tool_call') { used = true; client.close(); }
    },
    onRequest: () => ({ outcome: { outcome: 'cancelled' } }),
  });
  yieldMemory(client.child);
  const ready = (async () => {
    const session = await client.open({ systemAppend: system });
    if ((session.modes?.availableModes || []).some((m) => m.id === 'plan')) {
      await client.request('session/set_mode', { sessionId: session.sessionId, modeId: 'plan' }).catch(() => {});
    }
    if (model) {
      const { modelId } = resolveGeminiSelection(null, session.models?.availableModels, model, effort);
      await client.request('session/set_model', { sessionId: session.sessionId, modelId });
    }
    return session;
  })();
  ready.catch(() => {}); // whoever asks is told
  return {
    close: () => client.close(),
    async ask({ input, sound, signal, timeoutMs }) {
      const abort = () => client.close();
      signal.addEventListener('abort', abort);
      try {
        const { sessionId } = await ready;
        if (sound && client.info?.agentCapabilities?.promptCapabilities?.audio !== true) throw fail('这个版本的 Antigravity 不能听录音，请先更新它');
        const prompt = client.systemAppended ? input : `${system}\n\n${input}`;
        await client.request('session/prompt', { sessionId, prompt: [...(sound ? [{ type: 'audio', ...sound }] : []), { type: 'text', text: prompt }] }, timeoutMs);
        if (used) throw triedTools(who);
        // `agy` reports its own trouble (quota reached…) as a ⚠ line in an otherwise normal answer.
        if (/^\s*⚠/.test(text) && !input.includes('⚠')) throw fail(text.trim().slice(0, 300));
        return text;
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        throw used ? triedTools(who) : fail(String(err.message).slice(0, 300));
      } finally {
        signal.removeEventListener('abort', abort);
        client.close();
      }
    },
  };
}
const geminiCall = ({ input, sound, signal, timeoutMs, ...how }) => geminiSession(how).ask({ input, sound, signal, timeoutMs });

export const ENGINES = { claude: claudeCall, codex: codexCall, gemini: geminiCall };
/** The services that take a recording: how each is started ahead, while somebody still speaks. */
export const HEAR = { gemini: geminiSession };

/* ---------------- the account and model chosen for it ---------------- */

/** Such calls run on this server's own accounts. */
export const canCall = (rt) => Boolean(rt && !rt.machine && ENGINES[rt.provider]);

/**
 * The account, model and effort in `patch` (what a page sent) over the saved ones, checked; {} when
 * it names none of them. Throws when what is asked for does not exist, so a stale choice is never
 * silently replaced. `refuse` says that this account cannot be used for it.
 */
export function pickModel(patch, saved, { resolveRuntime, catalog, refuse }) {
  if (patch.runtime === undefined && patch.model === undefined && patch.effort === undefined) return {};
  const id = String(patch.runtime ?? saved?.runtime ?? '');
  const rt = resolveRuntime(id);
  if (!canCall(rt)) throw fail(refuse, 400);
  const effort = String((patch.effort !== undefined ? patch.effort : saved?.effort) || '') || null;
  let m;
  try { m = catalog.validate(String(patch.model ?? saved?.model ?? ''), effort, catalogKey(rt)); } catch (err) { throw fail(err.message, 400); }
  return { runtime: id, model: m.value, effort: effort || m.inferredEffort || null };
}

/**
 * What a call with this choice takes, as things are now: { rt, model, effort, dirs }. Throws the
 * reason when it cannot be made; `gone` on the error: the account itself is no longer there.
 */
export function callTarget({ runtime, model, effort = null }, { resolveRuntime, catalog, serviceOf, dirOf, geminiDirOf, codexHomeOf }) {
  const rt = resolveRuntime(String(runtime || ''));
  if (!canCall(rt)) throw Object.assign(fail('所选账号已不可用', 409), { gone: true });
  const key = catalogKey(rt);
  const svc = serviceOf(key);
  if (svc && !['ready', 'unknown'].includes(svc.availability.state)) throw fail(svc.availability.message || '', 409);
  let found;
  try { found = catalog.validate(String(model || ''), effort, key); } catch (err) { throw fail(err.message, 409); }
  return {
    rt, model: found.value, effort,
    dirs: {
      claude: rt.provider === 'claude' ? dirOf(rt.account) : undefined,
      codex: rt.provider === 'codex' ? codexHomeOf(rt.account) : undefined,
      gemini: rt.provider === 'gemini' ? geminiDirOf(rt.account) : undefined,
    },
  };
}
