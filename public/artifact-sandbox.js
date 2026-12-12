// Isolated opaque-origin Artifact Sandbox for HTML / SVG interactive preview.
// NEVER uses `allow-same-origin` so untrusted/generated JS can NEVER access cookies,
// localStorage, or MambaBot `/api/*` endpoints.
import { el } from './dom.js';

function wrapDocument(code, kind) {
  const raw = String(code || '');
  if (kind === 'svg') {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
      + `<style>html,body{margin:0;padding:12px;min-height:100vh;box-sizing:border-box;display:flex;align-items:center;justify-content:center;background:#fafafa;color:#111}svg{max-width:100%;height:auto}</style>`
      + `</head><body>${raw}</body></html>`;
  }
  if (/<!doctype|<html\b/i.test(raw)) return raw;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`
    + `<style>body{font-family:system-ui,-apple-system,sans-serif;margin:16px;line-height:1.5}</style>`
    + `</head><body>${raw}</body></html>`;
}

/** Builds a safely sandboxed opaque-origin iframe + toolbar for interactive HTML/SVG preview. */
export function buildSandboxPreview(code, kind = 'html', { height = 420 } = {}) {
  const wrap = el('div', 'artifact-box');
  const bar = el('div', 'artifact-bar');
  bar.append(el('span', 'artifact-badge', `隔离沙箱 (${kind.toUpperCase()} · 无同源权限)`));

  const frame = el('iframe', 'artifact-frame');
  // Strict opaque origin: scripts and forms allowed, NO allow-same-origin, NO top-navigation!
  frame.setAttribute('sandbox', 'allow-scripts allow-forms');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.title = '交互式沙箱预览';
  frame.style.height = `${height}px`;
  frame.srcdoc = wrapDocument(code, kind);

  const reload = el('button', 'btn btn-ghost btn-sm', '重载');
  reload.type = 'button';
  reload.addEventListener('click', () => { frame.srcdoc = wrapDocument(code, kind); });

  const taller = el('button', 'btn btn-ghost btn-sm', '加高');
  taller.type = 'button';
  let curH = height;
  taller.addEventListener('click', () => {
    curH = curH >= 720 ? 360 : curH + 180;
    frame.style.height = `${curH}px`;
  });

  bar.append(reload, taller);
  wrap.append(bar, frame);
  return wrap;
}

let installed = false;

/** Delegated click handler for "沙箱预览" buttons rendered on fenced HTML/SVG code blocks. */
export function installArtifactSandboxHandler() {
  if (installed) return;
  installed = true;
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-action="run-artifact"]');
    if (!btn) return;
    const block = btn.closest('.code-block');
    if (!block) return;
    const existing = block.querySelector(':scope > .artifact-box');
    if (existing) {
      existing.remove();
      btn.textContent = '沙箱预览';
      return;
    }
    const code = block.querySelector('pre code')?.textContent || '';
    const lang = (btn.dataset.lang || 'html').toLowerCase() === 'svg' ? 'svg' : 'html';
    block.append(buildSandboxPreview(code, lang, { height: 380 }));
    btn.textContent = '收起预览';
  });
}
