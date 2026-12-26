// The line below a reply: what it is waiting for while it runs, and how it ended if not in the usual way.
import { agentStatus } from './agent-reply.js';
import { el } from './dom.js';

export function thinkingDots() {
  const d = el('span', 'thinking');
  d.append(el('i'), el('i'), el('i'));
  return d;
}

/**
 * @param h  { state, isLive, canRetry(msg), browserHelp(): the chat that waits for the owner in the browser,
 *   openAgent(id), sendAgain(msg): to the agent it went to, whatever the chat is on by now }
 * @returns (msg) → node, or null when there is nothing to say
 */
export function createReplyStatus(h) {
  const linkName = (msg) => h.state.runtimes.find((r) => r.machine && r.machine === msg.machine)?.machineName || msg.machine || '电脑';

  return function renderStatus(msg) {
    const again = !h.isLive() && h.canRetry(msg);
    if (msg.delivery) return agentStatus(msg, { again: again ? () => h.sendAgain(msg) : null, openAgent: h.openAgent, dots: thinkingDots });
    const p = el('div', `msg-status status-${msg.status}`);
    const waiting = msg.parts.some((x) => x.type === 'approval' && x.state === 'pending');
    switch (msg.status) {
      case 'running':
        if (msg.link) { p.append(thinkingDots(), el('span', '', msg.link.starting ? ` 「${linkName(msg)}」刚断开，正在等它连回来，连上就开始` : ` 和「${linkName(msg)}」的连接断了，正在重连。回复在那边继续进行`)); break; }
        if (waiting) { p.textContent = '等待你的授权…'; break; }
        if (h.browserHelp() === h.state.conv?.id) { p.textContent = '等待你在浏览器中操作…'; break; }
        if (msg.background) { p.textContent = `等待 ${msg.background} 个后台任务 · 可以继续发消息`; break; }
        if (msg.parts.some((x) => x.type !== 'carry')) return null;
        p.append(thinkingDots(), el('span', 'sr-only', '正在思考'));
        break;
      case 'stopping': p.textContent = '正在停止…'; break;
      case 'switching': p.textContent = '正在换用 AI 服务…'; break;
      case 'transferred': p.textContent = '已换用其他 AI 服务继续'; break;
      case 'stopped': p.textContent = '已停止生成'; break;
      case 'error': {
        p.setAttribute('role', 'alert');
        p.append(el('span', '', `出错了：${msg.error || '未知错误'}`));
        if (again) {
          const retry = el('button', 'btn btn-ghost btn-sm', '重试');
          retry.type = 'button';
          retry.dataset.action = 'regenerate';
          retry.dataset.id = msg.id;
          p.append(retry);
        }
        break;
      }
      case 'interrupted': p.textContent = msg.error || '这条回复已中断'; break;
      default: return null;
    }
    return p;
  };
}
