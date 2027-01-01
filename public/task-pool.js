import { el } from './dom.js';

const localCodex = r => r?.provider === 'codex' && !r.machine;

function checkbox(id, text, checked) {
  const label = el('label', 'radio');
  const input = Object.assign(el('input'), { type: 'checkbox', id, checked });
  const caption = el('span', '', text);
  label.append(input, caption);
  return { label, input, caption };
}

// An account removed since the last save stays visible until explicitly unselected.
export function poolControls(task, { runtimes, runtime, runtimeField, model, effort, fallback }) {
  const saved = Array.isArray(task?.accountPool);
  const selected = new Set(saved ? task.accountPool : []);
  const byId = new Map(runtimes.map(r => [r.id, r]));
  const eligible = runtimes.filter(r => localCodex(r) && r.poolEligible).map(r => r.id);
  const unchanged = () => saved && toggle.input.checked && selected.size === task.accountPool.length
    && task.accountPool.every(id => selected.has(id));
  const wrap = el('div', 'flow-fields task-pool');
  const toggle = checkbox('task-pool', '', saved);
  const controls = el('div', 'flow-fields');
  const accounts = el('fieldset');
  const summary = el('legend', 'field-label');
  const note = el('p', 'sheet-muted');
  const issue = el('p', 'sheet-error');
  issue.setAttribute('role', 'status');
  controls.append(note, issue, accounts);
  wrap.append(toggle.label, controls);

  const incompatible = new Set();
  const refresh = () => {
    const count = selected.size;
    summary.textContent = `调度账号 · 已选 ${count} 个`;
    const invalid = [...selected].some(id => incompatible.has(id));
    issue.textContent = !localCodex(byId.get(runtime.value))
      ? '请选择服务器上的 Codex，或关闭自动选择账号。'
      : !model.value ? '请在上方指定模型，不能跟随默认。'
        : !effort.disabled && !effort.value ? '请在上方指定推理强度，不能跟随默认。'
          : !count ? '请勾选至少一个账号。'
            : invalid ? '请取消勾选不支持当前设置的账号，或更改模型和推理强度。' : '';
    issue.hidden = !issue.textContent;
  };

  function render() {
    const on = toggle.input.checked;
    wrap.hidden = !on && (!eligible.length || !localCodex(byId.get(runtime.value)));
    runtimeField.querySelector('label').textContent = on ? '模型来源账号（关闭自动选择时使用）' : 'AI 服务与账号';
    controls.hidden = !on;
    fallback.show(on);
    const replacement = fallback.runtime.value ? '（替换指定后备）' : '';
    toggle.caption.textContent = '按额度自动选择账号' + replacement;
    if (!on) return;
    const warning = fallback.runtime.value ? `保存后将移除指定后备「${fallback.runtime.selectedOptions[0].textContent}」。` : '';
    note.textContent = warning + '开跑前比较预计用量与 5 小时、每周余量。只在勾选的账号间切换，不改变模型和推理强度，不使用全局换用顺序。';
    incompatible.clear();
    accounts.replaceChildren(summary);
    const ids = new Set([...eligible, ...selected]);
    for (const id of ids) {
      const r = byId.get(id);
      const m = r?.models?.find(a => a.value === model.value);
      const reason = !localCodex(r) || !r.poolEligible ? '无法使用'
        : model.value && !m ? '不支持此模型'
          : effort.value && !m?.efforts?.includes(effort.value) ? '不支持此强度' : '';
      const status = reason || (r?.available ? '' : '暂不可用');
      const name = r?.name || '已移除的账号';
      const row = checkbox(`task-pool-account-${accounts.childElementCount}`, status ? `${name}（${status}）` : name, selected.has(id));
      row.input.value = id;
      row.input.disabled = Boolean(reason && !row.input.checked);
      row.input.addEventListener('change', () => {
        if (row.input.checked) selected.add(id);
        else selected.delete(id);
        row.input.disabled = Boolean(reason && !row.input.checked);
        refresh();
      });
      if (reason) incompatible.add(id);
      accounts.append(row.label);
    }
    refresh();
  }
  for (const input of [runtime, model, effort, toggle.input, fallback.runtime]) input.addEventListener('change', render);
  render();
  return {
    wrap,
    validate(changedModel) {
      if (!toggle.input.checked || !changedModel && unchanged()) return true;
      refresh();
      if (issue.hidden) return true;
      if (!model.value && !model.disabled) model.focus();
      else if (!effort.disabled && !effort.value) effort.focus();
      else (accounts.querySelector('input:enabled') || toggle.input).focus();
      issue.scrollIntoView({ block: 'nearest' });
      return false;
    },
    fields() {
      if (unchanged()) return {};
      if (toggle.input.checked) return { accountPool: [...selected], fallback: null };
      return { ...fallback.fields(), ...(saved ? { accountPool: null } : {}) };
    },
  };
}
