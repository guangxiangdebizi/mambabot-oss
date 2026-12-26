// Only these labels may leave the SSH boundary. Never copy endpoints, file paths or stderr.
const stages = [
  ['identity', 'SSH 主机身份验证失败', /host key verification failed|remote host identification has changed/i],
  ['auth', 'SSH 认证失败', /permission denied \(|too many authentication failures|no supported authentication methods/i],
  ['dns', '无法解析 SSH 主机名', /could not resolve hostname/i],
  ['refused', 'SSH 连接被拒绝', /connection refused/i],
  ['handshakeTimeout', 'SSH 握手超时', /timed out during (?:banner exchange|key exchange)|(?:banner exchange|kex_exchange_identification).*timed out/i],
  ['handshake', 'SSH 握手中断', /banner exchange|kex_exchange_identification|no matching (?:host key|key exchange|cipher)/i],
  ['timeout', 'SSH 连接超时', /connection timed out|timeout, server .*not responding/i],
  ['network', '网络不可达', /no route to host|network is unreachable/i],
  ['closed', 'SSH 连接中断', /connection (?:closed|reset|aborted)|client_loop: .*broken pipe/i],
  ['via', '中转的电脑连不上', /(?!)/], // only a standby line says this (link-probe.js)
  ['unknown', 'SSH 连接失败', /^ssh: /im],
];

// OpenSSH also relays remote command stderr and its exit status. Only
// interpret diagnostics at an SSH boundary, never on a framed CLI exit.
export function sshFailure({ stderr = '', code, timedOut = false }) {
  if (timedOut || code !== 255) return null;
  return failureOf(stages.find(([, , pattern]) => pattern.test(stderr))?.[0]);
}

/** A failure whose stage is known without any text from ssh. */
export function failureOf(stage) {
  const known = stages.find(([id]) => id === stage) || stages.at(-1);
  return { stage: known[0], detail: known[1] };
}

export function operationError({ code, timedOut }) {
  if (timedOut) return '远程操作超时';
  if (code === -1 || code === null) return '本机 SSH 客户端未能正常运行';
  return null;
}

export function launcherError(stderr) {
  return /node(\.exe)?.*(not recognized|not found|找不到)|无法将[“"]?node/i.test(stderr)
    ? '远程电脑上未找到 Node.js，无法启动 CLI' : null;
}

// Non-durable runs only have the exit status of the SSH subprocess.
export function remoteExit(child, stderr, code) {
  return child?.outcome || { kind: 'direct', failure: sshFailure({ stderr, code }), stderr, error: operationError({ code }) };
}

export function connectionStage(outcome) {
  if (outcome?.kind === 'lost') return 'lost';
  const stage = outcome?.failure?.stage;
  return stage && stage !== 'unknown' ? stage : null;
}

export const connectionMessage = (name, failure) => `暂时连不上「${name}」。${failure.detail}。`;
