import { cleanedFile } from './attachment-view.js';
import { installCodeCopyHandler, renderMarkdown } from './markdown.js';
import { highlight } from './highlight.js';
import { el } from './dom.js';

const $ = (id) => document.getElementById(id);

function fmt(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function render(data, token) {
  document.title = `${data.title} · 分享的对话`;
  $('share-title').textContent = data.title;
  const metaParts = [`分享于 ${fmt(data.updatedAt)}`, `${data.messages.length} 条消息`];
  if (data.expiresAt) metaParts.push(`有效期至 ${fmt(data.expiresAt)}`);
  $('share-meta').textContent = metaParts.join(' · ');

  const mediaUrl = (id, download = false) => `/api/share/${encodeURIComponent(token)}/media/${encodeURIComponent(id)}${download ? '?download=1' : ''}`;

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
      body.append(renderMarkdown(m.text, document, {
        highlight,
        image: (tok) => {
          const gone = m.mediaCleaned?.[tok.src];
          if (gone) return cleanedFile({ name: gone.name, cleaned: gone });
          const uploadId = m.media?.[tok.src];
          if (!uploadId) return null;
          const img = el('img', 'md-img');
          img.src = mediaUrl(uploadId);
          img.alt = tok.alt || tok.title || '图片';
          img.loading = 'lazy';
          return img;
        },
      }));
      if (Array.isArray(m.files) && m.files.length) {
        const filesWrap = el('div', 'share-files');
        for (const f of m.files) {
          if (f.cleaned) filesWrap.append(cleanedFile(f));
          else if (f.image) {
            const fig = el('figure', 'md-figure');
            const img = el('img', 'md-img');
            img.src = mediaUrl(f.id);
            img.alt = f.caption || f.name;
            img.loading = 'lazy';
            fig.append(img);
            if (f.caption || f.name) fig.append(el('figcaption', '', f.caption || f.name));
            filesWrap.append(fig);
          } else {
            const a = el('a', 'share-file-card');
            a.href = mediaUrl(f.id, true);
            a.download = f.name;
            a.append(el('strong', '', f.name), el('span', 'share-note', [f.size ? fmtBytes(f.size) : '', f.caption].filter(Boolean).join(' · ') || '点击下载'));
            filesWrap.append(a);
          }
        }
        body.append(filesWrap);
      }
      node.append(body);
    }
    box.append(node);
  }
}

installCodeCopyHandler();
$('share-print')?.addEventListener('click', () => window.print());

(async () => {
  const token = location.pathname.split('/').pop();
  try {
    const res = await fetch(`/api/share/${encodeURIComponent(token)}`, { credentials: 'omit' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '无法打开这个分享');
    render(data, token);
  } catch (err) {
    $('share-title').textContent = '无法打开这个分享';
    $('share-meta').textContent = err.message;
  }
})();
