// Threads a Codex reply starts for its sub-agents. They report over the same connection as the
// reply's own thread, several at once, so every event is told apart by its thread id: only the
// main thread writes the reply and decides whether its turn is over. A sub-agent gets one entry in
// the activity list, holding its messages whole, however the pieces of several of them interleave.
import { appendToolText } from './retained-text.js';
import { clip } from './codex-protocol.js';

const SHOW_EVERY = 400; // characters between two updates of a message still being written

/** `params` belong to a sub-agent's thread, not to the one `client` runs the reply on. */
export const ofSubAgent = (client, params) => Boolean(params?.threadId && client?.threadId && params.threadId !== client.threadId);

/** Text of the reply itself: a message stays one part, whatever is shown while it is written. */
export function appendMain(run, itemId, delta) {
  if (!delta) return;
  const at = run.textPart.get(itemId);
  if (at !== undefined) { run.translator.extendText(at, delta); return; }
  run.translator.appendText(delta, itemId);
  run.textPart.set(itemId, run.msg.parts.length - 1);
}

function entryOf(run, threadId) {
  let agent = run.agents.get(threadId);
  if (!agent) {
    const index = run.translator.pushPart({ type: 'tool', id: `agent:${threadId}`, name: 'subAgent', summary: '', state: 'running', detail: '', output: '' });
    agent = { index, texts: [], shown: 0 };
    run.agents.set(threadId, agent);
  }
  return agent;
}

const lengthOf = (agent) => agent.texts.reduce((n, [, text]) => n + text.length, 0);

function show(run, agent) {
  const part = run.msg.parts[agent.index];
  part.output = clip(agent.texts.map(([, text]) => text).join('\n\n'));
  agent.shown = lengthOf(agent);
  run.translator.updatePart(agent.index);
}

function setState(run, threadId, state) {
  const agent = entryOf(run, threadId);
  run.msg.parts[agent.index].state = state;
  show(run, agent);
}

function write(run, threadId, itemId, text, { whole = false } = {}) {
  const agent = entryOf(run, threadId);
  let row = agent.texts.find(([id]) => id === itemId);
  if (!row) { row = [itemId, '']; agent.texts.push(row); }
  row[1] = whole ? clip(text || row[1]) : appendToolText(row[1], text);
  if (whole || lengthOf(agent) - agent.shown >= SHOW_EVERY) show(run, agent);
}

function describe(run, threadId, { summary = '', detail = '' }) {
  if (!threadId) return;
  const agent = entryOf(run, threadId);
  const part = run.msg.parts[agent.index];
  const name = clip(String(summary || '').replace(/\s+/g, ' ').trim(), 180);
  if ((!name || part.summary) && (!detail || part.detail)) return;
  part.summary ||= name;
  part.detail ||= clip(detail);
  run.translator.updatePart(agent.index);
}

/** What the main thread and the connection say about sub-agents: who they are and what they were asked. */
export function noteSubAgents(run, method, params) {
  if (method === 'thread/started') {
    const { id, parentThreadId, agentNickname, agentRole } = params.thread || {};
    if (id && parentThreadId && id !== run.client.threadId) describe(run, id, { summary: [agentNickname, agentRole].filter(Boolean).join(' · ') });
    return;
  }
  const item = params?.item;
  if (item?.type === 'subAgentActivity') { // Codex 0.179: named by its path, e.g. /root/reviewer
    describe(run, item.agentThreadId, { summary: String(item.agentPath || '').split('/').filter(Boolean).at(-1) });
    return;
  }
  if (item?.type !== 'collabAgentToolCall' || item.tool !== 'spawnAgent') return;
  for (const id of item.receiverThreadIds || []) describe(run, id, { summary: item.prompt, detail: item.prompt });
}

/**
 * Handles an event of a sub-agent's thread. True when that is all there is to it; false for its
 * tool calls, which are listed like the reply's own and may need the owner's approval.
 */
export function updateSubAgent(run, method, params) {
  const { threadId, item } = params;
  switch (method) {
    case 'turn/started': setState(run, threadId, 'running'); return true;
    case 'turn/completed': setState(run, threadId, params.turn?.status === 'completed' ? 'done' : 'error'); return true;
    case 'item/agentMessage/delta': write(run, threadId, params.itemId, params.delta || ''); return true;
    case 'item/started': case 'item/completed':
      if (item?.type === 'agentMessage') {
        if (method === 'item/completed') write(run, threadId, item.id, item.text || '', { whole: true });
        return true;
      }
      return item?.type === 'userMessage' || item?.type === 'contextCompaction';
    default: return false;
  }
}
