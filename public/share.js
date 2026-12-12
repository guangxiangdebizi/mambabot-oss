import { installCodeCopyHandler, renderMarkdown } from './markdown.js';
import { highlight } from './highlight.js';
import { el } from './dom.js';

const $ = (id) => document.getElementById(id);

function fmt(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function render(data) {
  document.title = `${data.title} · 分享的对话`;
  $('share-title').textContent = data.title;
  $('share-meta').textContent = `分享于 ${fmt(data.updatedAt)} · ${data.messages.length} 条消息`;
  const box = $('share-messages');
  box.replaceChildren();
  for (const m of data.messages) {
    const node = el('article', `msg msg-${m.role}`);
    node.append(el('h2', 'sr-only', m.role === 'user' ? '提问' : '回答'));
    if (m.role === 'user') {
      if (m.attachments.length) node.append(el('p', 'share-note', `附件：${m.attachments.join('、')}`));
      if (m.text) node.append(el('div', 'bubble', m.text));
    } else {
      if (m.tools) node.append(el('p', 'share-note', `使用了 ${m.tools} 个工具`));
      const body = el('div', 'msg-body md');
      body.append(renderMarkdown(m.text, document, { highlight }));
      node.append(body);
    }
    box.append(node);
  }
}

installCodeCopyHandler();

(async () => {
  const token = location.pathname.split('/').pop();
  try {
    const res = await fetch(`/api/share/${encodeURIComponent(token)}`, { credentials: 'omit' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '无法打开这个分享');
    render(data);
  } catch (err) {
    $('share-title').textContent = '无法打开这个分享';
    $('share-meta').textContent = err.message;
  }
})();
