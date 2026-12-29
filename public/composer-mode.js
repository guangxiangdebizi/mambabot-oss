/** Chat and Add are the same destination. Only a user action selects a side question. */
export function showComposerMode(group, { live, enabled, mode }) {
  group.hidden = !enabled;
  const main = group.querySelector('[data-mode="add"]');
  const label = live ? '补充' : '对话';
  if (main.textContent !== label) {
    main.textContent = label;
    main.title = live ? '补充要求：AI 完成当前步骤后看到，进入主任务' : '发送到主对话';
  }
  for (const b of group.querySelectorAll('button')) {
    const selected = b.dataset.mode === mode;
    b.setAttribute('aria-checked', String(selected));
    b.tabIndex = selected ? 0 : -1;
  }
}

export function bindComposerMode(group, input, unavailable, select) {
  unavailable.querySelector('button').addEventListener('click', () => {
    select('add');
    input.focus();
  });
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b) return;
    select(b.dataset.mode);
    input.focus();
  });
  group.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const next = group.querySelector('button[aria-checked="false"]');
    select(next.dataset.mode);
    next.focus();
  });
}
