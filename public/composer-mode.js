export function queueNotice(status) {
  if (status === 'withdrawn') return '这条消息已撤回，不会再次发送';
  if (status === 'started') return '这条消息已在原对话中开始处理';
  if (status === 'pending') return '已加入原对话的队列';
  return '已核对上次的排队请求';
}

export function composerPlaceholder({ queueing, asking, hasNext, live, outside, gone, who,
  onboarding, touch, project, hasChat, waits, liveSteer }) {
  if (queueing) return hasNext ? '添加到队尾…' : live ? '本轮完成后单独发送…' : '排队发送…';
  if (asking) return '旁路提问，不写入主对话…';
  if (!live) {
    if (outside) return gone ? '先换一个服务' : `发给「${who}」，只发这段文字`;
    if (onboarding) return touch ? '输入消息，或点 + 传文件与用指令' : '问点什么，支持粘贴图片、拖入文件或输入 / 指令';
    if (project && !hasChat) return `在「${project.name}」中发消息…`;
    return hasChat ? '继续对话…' : '有什么想聊的？';
  }
  if (waits) return '等它回应后再发下一条';
  if (onboarding) return liveSteer ? `发送后将追加到 ${who} 的下一步` : `排队补充给 ${who}（快进键立即打断）`;
  return liveSteer ? '追加到下一步…' : '继续补充…';
}

/** Queue and Add remain available together even if the side panel is turned off. */
export function showComposerMode(group, { live, enabled, queue, mode }) {
  group.hidden = !enabled && !queue;
  group.querySelector('[data-mode="ask"]').hidden = !enabled;
  group.querySelector('[data-mode="queue"]').hidden = !queue;
  const main = group.querySelector('[data-mode="add"]');
  const label = live ? '补充' : '对话';
  if (main.textContent !== label) {
    main.textContent = label;
    main.title = live ? '补充要求：AI 完成当前步骤后看到，进入主任务' : '发送到主对话';
  }
  const buttons = [...group.querySelectorAll('button')];
  const active = buttons.find((b) => !b.hidden && b.dataset.mode === mode);
  for (const b of buttons) {
    const selected = b === active;
    b.setAttribute('aria-checked', String(selected));
    b.tabIndex = b === (active || main) ? 0 : -1;
  }
}

export function bindComposerMode(group, input, unavailable, select) {
  unavailable.querySelector('button').addEventListener('click', () => {
    select('add');
    input.focus();
  });
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-mode]');
    if (!b || b.hidden || input.readOnly) return;
    select(b.dataset.mode);
    input.focus();
  });
  group.addEventListener('keydown', (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    if (input.readOnly) return;
    const buttons = [...group.querySelectorAll('button')].filter((b) => !b.hidden);
    const step = ['ArrowRight', 'ArrowDown'].includes(e.key) ? 1 : -1;
    const next = buttons[(buttons.indexOf(e.target) + step + buttons.length) % buttons.length];
    if (!next) return;
    select(next.dataset.mode);
    next.focus();
  });
}

export function showSendAction(ui, { live, waits, asking, queueing, hasNext, blocked, liveSteer, steerHint }) {
  const queueHint = document.getElementById('next-hint');
  const paused = !live && hasNext && !asking && !queueing;
  queueHint.hidden = (!queueing || hasNext) && !paused;
  const hint = paused ? '选「排队」继续添加，或先撤回待发消息。'
    : live ? '本轮完成后单独发送，不打断当前任务' : '上一轮正常完成才会自动发送，否则暂停';
  if (!queueHint.hidden && queueHint.textContent !== hint) queueHint.textContent = hint;
  const label = waits ? '等它回应后再发下一条' : asking ? '旁路提问' : paused ? hint
    : queueing ? (hasNext ? '加入队尾' : live ? '排队，本轮完成后单独发送' : '加入发送队列')
      : live ? (liveSteer ? '追加到当前任务的下一步' : '排队补充到当前任务') : '发送';
  ui.send.setAttribute('aria-label', label);
  ui.send.title = blocked || label;
  if (ui.composerHint) {
    ui.composerHint.hidden = queueing || paused;
    if (steerHint) {
      ui.composerHint.textContent = liveSteer ? 'Enter 追加到下一步 · ⌘/Ctrl + Enter 立即打断' : 'Enter 排队补充 · ⌘/Ctrl + Enter 立即打断';
      ui.composerHint.dataset.mode = 'steer';
    } else {
      ui.composerHint.textContent = waits ? label : 'Enter 发送 · Shift + Enter 换行 · / 调出指令';
      delete ui.composerHint.dataset.mode;
    }
  }
  return paused;
}
