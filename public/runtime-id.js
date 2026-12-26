// The id of the AI service a chat's settings, a task or a reply is bound to, as the server makes it
// (src/runtimes.js). A leaf: the model menu, the task form and others read the same binding.
const BY_ACCOUNT = new Set(['claude', 'codex', 'gemini', 'webhook']);

export function runtimeIdOf(at) {
  if (!at?.provider) return null;
  if (at.machine) return `${at.provider}@${at.machine}`;
  return BY_ACCOUNT.has(at.provider) && at.account ? `${at.provider}:${at.account}` : at.provider;
}

/** An agent on another platform (src/webhook-agents.js): one text goes out, one answer comes back. */
export const isAgentId = (id) => String(id || '').startsWith('webhook:');
