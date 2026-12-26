import { el } from './dom.js';

export function showWaiting(conv, { state, api, toast, reloadCurrent, restoreComposer, saveComposer, stashDraft }) {
  const node = document.getElementById('pending-send');
  const job = conv?.waitingSend;
  const key = job ? job.id + (job.error || '') : '';
  if (node.dataset.key === key) return;
  node.dataset.key = key;
  node.hidden = !job;
  node.replaceChildren();
  if (!job) return;
  const label = job.error ? '未能发送：' + job.error : '排队中，有空位后自动发送';
  const note = el('div', 'chat-advice-note');
  note.append(el('strong', '', label), el('div', '', [job.text, ...job.attachments.map((a) => a.name)].filter(Boolean).join(' · ')));
  const cancel = el('button', 'btn btn-ghost btn-sm', job.error ? '放回输入框' : '撤回');
  cancel.type = 'button';
  cancel.onclick = async () => {
    cancel.disabled = true;
    try {
      await api('/api/conversations/' + conv.id + '/stop', { method: 'POST', body: { pendingId: job.id } });
      const files = job.attachments.map((a) => ({ ...a, key: 'back-' + a.id, status: 'ready', url: a.image ? '/api/uploads/' + encodeURIComponent(a.id) : null }));
      if (state.conv?.id === conv.id) {
        restoreComposer(job.text, files);
        saveComposer();
        await reloadCurrent();
      } else stashDraft(conv, job.text, files);
    } catch (e) { toast(e.message); cancel.disabled = false; }
  };
  node.append(note, cancel);
}
