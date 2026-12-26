// Only trusted, checked-in descriptors can define an invocation. No package,
// installer, login command, automatic update or permissive flags are inferred.
function adapter(id, name, args, docs) {
  return Object.freeze({
    id, name, args: Object.freeze(args), docs, bin: id, transport: 'stdio', protocol: 1,
    auth: 'negotiated', verifiedVersions: [], managed: false,
  });
}
export const ACP_ADAPTERS = [
  adapter('qwen', 'Qwen Code', ['--acp'], 'https://qwenlm.github.io/qwen-code-docs/en/users/configuration/settings/'),
  adapter('kimi', 'Kimi Code CLI', ['acp'], 'https://moonshotai.github.io/kimi-cli/en/guides/ides.html'),
  adapter('codebuddy', 'CodeBuddy', ['--acp'], 'https://www.codebuddy.ai/docs/cli/acp'),
  adapter('qoder', 'Qoder', ['--acp'], 'https://docs.qoder.com/cli/acp'),
];
export const acpAdapter = (id) => ACP_ADAPTERS.find((a) => a.id === id);

export function runnerKey(provider, cfg, remote) {
  if (acpAdapter(provider)) {
    const enabled = remote ? cfg.remoteAcpProviders : cfg.acpProviders;
    if (!enabled?.includes(provider)) throw new Error('该 ACP 服务未启用');
  } else if (!['claude', 'codex', 'gemini', 'webhook'].includes(provider)) throw new Error('未知 AI 服务');
  return provider;
}
export const adapterField = (key) => Object.fromEntries(ACP_ADAPTERS.map((a) => [a.id, a[key]]));
export const ACP_FEATURES = Object.fromEntries(ACP_ADAPTERS.map(({ id }) => [
  id, { compact: false, btw: false, context: false, commands: true, liveSteer: false },
]));

export function acpConfig(env) {
  function enabled(value) {
    const ids = String(value || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.some((id) => !acpAdapter(id))) throw new Error('未知 ACP 服务，请检查 AW_ACP_PROVIDERS 和 AW_REMOTE_ACP_PROVIDERS');
    return [...new Set(ids)];
  }
  return {
    acpProviders: enabled(env.AW_ACP_PROVIDERS),
    remoteAcpProviders: enabled(env.AW_REMOTE_ACP_PROVIDERS),
  };
}
