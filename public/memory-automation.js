import { el } from './dom.js';

export function buildAutomation({ api, toast }) {
  const host = el('section', 'mem-editor mem-automation');
  const path = '/api/memory/automation';
  const submit = async (method, body, btn) => {
    if (btn) btn.disabled = true;
    try {
      const state = await api(path, method ? { method, body } : {});
      delete host.dataset.dirty;
      render(state);
      if (btn) toast?.(method === 'PUT' ? '已保存' : '已处理');
    } catch (err) {
      if (btn) toast?.(err.message);
      else host.replaceChildren(el('span', 'sheet-error', err.message));
    } finally { if (btn) btn.disabled = false; }
  };
  const button = (label, action, id) => {
    const b = el('button', 'btn btn-sm', label);
    b.type = 'button';
    b.onclick = () => submit('POST', { action, id }, b);
    return b;
  };
  function render({ settings, indexed, total, bases, items, error, busy, lastRun }) {
    host.replaceChildren(el('h3', 'mem-sec-h', '语义检索与 AI 编译'));
    host.append(el('span', 'sheet-muted', '启用后将查询与共享卡正文发送至选定服务。私有卡和思维内核不参与。编译只生成提案。'));
    const fields = {};
    function field(key, label, options) {
      const check = typeof settings[key] === 'boolean';
      const wrap = el('label', check ? 'mem-check' : 'sheet-muted');
      const input = el(options ? 'select' : 'input');
      if (check) {
        input.type = 'checkbox';
        input.checked = settings[key];
        wrap.append(input, el('span', '', label));
      } else {
        for (const value of options || []) input.append(new Option(value || '请选择服务', value));
        input.value = settings[key];
        wrap.append(el('span', '', label), input);
      }
      input.name = key;
      input.oninput = () => { host.dataset.dirty = '1'; };
      fields[key] = input;
      host.append(wrap);
    }
    if (!bases.length) {
      host.append(el('span', 'sheet-muted', '服务未配置：管理员可用 AW_MEMORY_AI_BASES 指定可信服务地址。'));
    } else {
      field('base', '服务地址', ['', ...bases]);
      field('semanticSearch', '语义向量混合召回 · 已索引 ' + indexed + '/' + total + ' 张');
      field('embeddingModel', '向量模型');
      field('compiler', '定时巡检并生成提案');
      field('compilerModel', '编译模型');
      field('days', '巡检间隔（天）', [1, 3, 7, 14]);
      const acts = el('div', 'mem-editor-acts');
      const save = el('button', 'btn btn-primary btn-sm', '保存配置');
      save.type = 'button';
      save.onclick = () => submit('PUT', Object.fromEntries(Object.entries(fields).map(([k, f]) =>
        [k, f.type === 'checkbox' ? f.checked : k === 'days' ? Number(f.value) : f.value])), save);
      const scan = button('立即巡检', 'scan');
      scan.disabled = busy || !settings.compilerModel || !settings.base;
      acts.append(save, scan);
      host.append(acts);
    }
    if (lastRun) host.append(el('span', 'sheet-muted', '上次巡检：' + new Date(lastRun).toLocaleString()));
    if (error) host.append(el('span', 'sheet-error', error));
    const pending = items.filter(p => p.status === 'pending').length;
    host.append(el('h3', 'mem-sec-h', '待审批 · ' + pending));
    for (const p of items.filter(p => ['pending', 'approved'].includes(p.status))) {
      const [target, old] = p.cards;
      const approved = p.status === 'approved';
      const detail = el('details', 'mem-proposal');
      const archive = old ? ' · 归档 ' + old.title : '';
      detail.append(el('summary', '', (approved ? '已批准：' : '更新：') + target.title + archive));
      for (const c of p.cards) {
        detail.append(el('small', 'sheet-muted', c.id + ' · v' + c.version + ' · ' + (c.provenance?.actor || '本机')));
        detail.append(el('del', '', c.body));
      }
      detail.append(el('ins', '', p.body));
      const acts = el('div', 'mem-editor-acts');
      if (approved) acts.append(button('回滚此次变更', 'rollback', p.id));
      else acts.append(button('批准', 'approve', p.id), button('拒绝', 'reject', p.id));
      detail.append(acts);
      host.append(detail);
    }
  }
  submit();
  return host;
}
