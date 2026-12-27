import { el } from './dom.js';

function button(label, click, primary = false) {
  const b = el('button', 'btn btn-sm ' + (primary ? 'btn-primary' : 'btn-ghost'), label);
  b.type = 'button';
  b.onclick = click;
  return b;
}

function jsonValues(raw) {
  let value;
  try { value = JSON.parse(raw.trim() || '{}'); } catch { /* invalid */ }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('请输入 JSON 对象，例如 {"topic":"行业动态"}');
  return value;
}

export function promptControls(t, prompt) {
  const wrap = el('div', 'flow-fields');
  const toggle = el('label', 'radio');
  const enable = Object.assign(el('input'), { type: 'checkbox', id: 'task-dynamic', checked: !!t?.dynamicPrompt });
  toggle.append(enable, el('span', '', '动态指令 · 运行时填入变量'));
  const controls = el('div', 'flow-fields');
  const chips = el('div', 'dd-detail-acts');
  const insert = key => {
    const text = '{{' + key + '}}';
    prompt.setRangeText(text, prompt.selectionStart, prompt.selectionEnd, 'end');
    prompt.focus();
  };
  for (const [label, key] of [['日期', 'date'], ['时间', 'time'], ['任务名', 'task.name'], ['触发方式', 'trigger'],
    ['上游结果', 'upstream.output'], ['上游名称', 'upstream.name'], ['自定义', 'input.topic']]) {
    const chip = button('+ ' + label, () => insert(key));
    chip.title = '{{' + key + '}}';
    chips.append(chip);
  }
  const vars = Object.assign(el('textarea', 'task-textarea'), {
    rows: 2, id: 'task-variables', placeholder: '{"topic":"行业动态"}', maxLength: 16000,
    value: t?.variables && Object.keys(t.variables).length ? JSON.stringify(t.variables) : '',
  });
  const label = el('label', 'field-label', '默认变量（JSON，可留空）');
  label.htmlFor = vars.id;
  controls.append(chips, label, vars, el('p', 'sheet-muted', '用 {{input.topic}} 取值，运行参数可覆盖默认值。缺值会停止。变量会写入对话，请勿填写密钥。'));
  const sync = () => { controls.hidden = !enable.checked; };
  enable.onchange = sync;
  sync();
  wrap.append(toggle, controls);
  return { wrap, fields: () => ({ dynamicPrompt: enable.checked, variables: jsonValues(vars.value) }) };
}

export function manualInputs(t, run) {
  const wrap = el('div', 'task-form');
  const input = Object.assign(el('textarea', 'task-textarea'), { rows: 5, id: 'task-input', placeholder: '{"topic":"行业动态"}' });
  const err = el('p', 'sheet-error');
  const go = button('立即运行', async () => {
    try {
      go.disabled = true;
      await run(jsonValues(input.value));
    } catch (e) { err.textContent = e.message; go.disabled = false; }
  }, true);
  wrap.append(el('strong', '', t.name), el('p', 'sheet-muted', '仅本次覆盖默认变量，留空使用默认值。' +
    (t.requireOk ? '运行成功且 AI 明确报告完成后才会接力并发送回调。' : '成功后会触发接力与已连接的 Webhook。')),
    el('p', 'dd-detail-body', t.prompt), input, err, go);
  return wrap;
}

export function hookPanel(t, h, refresh) {
  const panel = el('div', 'task-form');
  const err = el('p', 'sheet-error');
  let { hasKey, webhookHost } = t;
  let issued;
  async function change(body) {
    if (panel.ariaBusy === 'true') return;
    panel.ariaBusy = 'true';
    try {
      const data = await h.api('/api/tasks/' + t.id + '/hook', { method: 'POST', body });
      ({ hasKey, webhookHost } = data);
      if (body.action === 'issue' || body.action === 'revoke') issued = data.token;
      refresh();
      err.textContent = '';
      render();
      h.toast('已更新 Webhook');
    } catch (e) { err.textContent = e.message; }
    finally { panel.ariaBusy = 'false'; }
  }
  function copy(label, text) {
    return button(label, async () => {
      try { await navigator.clipboard.writeText(text); h.toast('已复制'); }
      catch { h.toast('请长按文字手动复制'); }
    });
  }
  function render() {
    panel.replaceChildren(el('strong', '', t.name));
    if (t.scheduleKind === 'webhook') {
      const url = location.origin + '/api/task-hooks/' + t.id;
      const incoming = el('section', 'flow-fields dd-detail-card');
      incoming.append(el('strong', '', 'n8n → 触发此任务'),
        el('p', 'sheet-muted', 'HTTP Request 选择 POST，使用 Bearer 鉴权。JSON 请求体对应 {{input}}。仅连接可信流程，外部输入会使用此任务的执行权限。'),
        el('code', 'flow-host', url));
      const actions = el('div', 'dd-detail-acts');
      actions.append(copy('复制地址', url), button(hasKey ? '重新生成密钥' : '生成密钥', async () => {
        if (!hasKey || await h.confirm('重新生成密钥？', '旧密钥会立即失效。')) change({ action: 'issue' });
      }));
      if (hasKey) actions.append(button('撤销密钥', () => change({ action: 'revoke' })));
      incoming.append(actions);
      if (issued) incoming.append(el('p', 'sheet-muted', '密钥仅本次显示，请保存到 n8n 凭据。'),
        el('code', 'flow-host', issued), copy('复制密钥', issued));
      panel.append(incoming);
    } else panel.append(el('p', 'sheet-muted', '如需由 n8n 发起，请在编辑中选择「外部」触发。'));
    const out = el('section', 'flow-fields dd-detail-card');
    out.append(el('strong', '', t.requireOk ? '明确报告完成后 → 发送到 n8n' : '成功后 → 发送到 n8n'),
      el('p', 'sheet-muted', (t.requireOk ? '仅在运行成功且 AI 明确报告完成后' : '每次成功后') +
        '（含手动运行）向此地址发送任务名、运行标识与完整回复正文。仅使用可信的公网 HTTPS 生产地址。'));
    if (webhookHost) out.append(el('p', 'flow-host', '已连接 · ' + webhookHost),
      button('断开连接', () => change({ action: 'disconnect' })));
    else {
      const url = Object.assign(el('input'), { type: 'url', placeholder: 'https://…/webhook/…', ariaLabel: 'Webhook 地址', autocomplete: 'off' });
      const secret = Object.assign(el('input'), { type: 'password', placeholder: 'Bearer 鉴权值（可选）', ariaLabel: '鉴权值', autocomplete: 'new-password' });
      out.append(url, secret, button('连接并允许发送结果', () => change({ action: 'connect', url: url.value.trim(), secret: secret.value }), true));
    }
    panel.append(out, err);
  }
  render();
  return panel;
}
