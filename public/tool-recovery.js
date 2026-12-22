import { el } from './dom.js';

export function appendRecovery(ul, tools, messageId, h) {
  for (const part of tools) {
    const ext = part.extension;
    if (!ext?.missing || !/^codex(:|$)/.test(ext.runtime) || ext.result !== 'error' || !ext.projectId ||
        h.currentProject()?.id !== ext.projectId) continue;
    const tool = ext.missing === true ? '' : ext.missing; // the exact tool, when it was named
    const label = [ext.name, tool].filter(Boolean).join(' · ');
    const key = 'skip-tool:' + JSON.stringify([ext.projectId, messageId, part.id]);
    if (sessionStorage.getItem(key)) continue;
    const row = el('li', 'tool-li');
    const info = el('p', 'eco-desc', `当前任务缺少 ${label}`);
    const actions = el('div', 'eco-group');
    row.append(info, actions);
    ul.append(row);
    const post = (op, extra = {}) => h.api('/api/extensions/' + op, { method: 'POST',
      body: { runtime: ext.runtime, projectId: ext.projectId, name: ext.name, ...extra } });
    const button = (label, fn) => {
      const b = el('button', 'btn btn-ghost btn-sm', label);
      b.type = 'button';
      b.onclick = async () => {
        if (h.currentProject()?.id !== ext.projectId || !row.isConnected) return;
        actions.replaceChildren();
        try { await fn(); } catch (err) { info.textContent = err.message + '。未重试原任务。'; }
      };
      actions.append(b);
    };
    const cancel = () => button('取消', () => { sessionStorage.setItem(key, '1'); row.remove(); });
    const verify = async () => {
      info.textContent = '已添加，正在核验工具…';
      const { verified } = await post('verify-tool', { tool, confirm: true });
      if (!verified) {
        info.textContent = '已添加，但未核实工具可用。原任务尚未继续。';
        button('重新核验', verify);
        return;
      }
      info.textContent = '已核实工具可用。核对进度后再发送，不会自动重跑。';
      button('回到原任务', () => h.resume(`请先核对已有产物与已完成步骤，用 ${label} 继续未完成的部分。不要重复提交或覆盖。 `));
    };
    button('检查可用来源', async () => {
      const result = await post('recover');
      if (result.state !== 'review') {
        info.textContent = result.state === 'configured' ? '已有配置，请在扩展页检查可用性。' : '当前没有可核实的匹配来源。';
        return;
      }
      info.textContent = '仅添加到工作空间「' + result.project + '」的 Codex 配置。核验时会启动服务。';
      for (const option of result.options) {
        const { sourceRuntime, source, revision } = option;
        actions.append(el('p', 'eco-desc', [option.label, source, option.access].join(' · ')));
        const details = el('details');
        details.append(el('summary', '', '版本与变更'), el('p', 'eco-desc', '新增 ' + ext.name + ' · ' + option.version.slice(0, 12)));
        actions.append(details);
        button('确认添加并核验', async () => {
          await post('apply', { sourceRuntime, source, revision, confirm: true });
          await verify();
        });
      }
      cancel();
    });
    cancel();
  }
}
