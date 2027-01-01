import { el } from './dom.js';
import { queueNotice } from './composer-mode.js';
import { attachmentsToComposerItems } from './steer.js';

/** Waiting for the end of a turn is a server-side operation. Never promote a row in the browser. */
export function createNextTurns({
  state, ui, api, deliver, toast, drafts, draftKey, keptDraft, saveComposer, loadComposer,
  renderAttachments, autosize, updateChrome, reloadCurrent,
}) {
  const box = document.getElementById('next-turns');
  const base = (id) => `/api/conversations/${id}/next-turns`;
  const shown = (conv) => state.conv?.id === conv.id;

  function restore(conv, text, files) {
    if (shown(conv)) saveComposer();
    drafts.giveBack(draftKey(conv), text, files, 'queue');
    if (shown(conv)) loadComposer();
  }

  async function send(replyId, text, ready, translation) {
    const conv = state.conv;
    const saved = { text: ui.input.value, attachments: state.attachments.slice() };
    const draft = { ...keptDraft(conv, saved), askMode: 'queue' };
    state.sending = true;
    ui.input.value = '';
    state.attachments = [];
    drafts.delete(draft.key);
    renderAttachments();
    autosize();
    try {
      const receipt = await deliver(base(conv.id), { replyId, text, translation, attachments: ready.map((f) => f.id) }, { draft });
      for (const f of saved.attachments) if (f.url) URL.revokeObjectURL(f.url);
      if (!shown(conv) || receipt?.queueStatus === 'withdrawn') toast(queueNotice(receipt?.queueStatus));
    } catch (err) {
      restore(conv, saved.text, saved.attachments);
      if (err.status !== 401) toast(`${err.message}。内容已放回原对话的输入框`);
    } finally {
      state.sending = false;
      updateChrome();
      if (shown(conv)) await reloadCurrent();
    }
  }

  function action(conv, job, resume = false) {
    const button = el('button', 'link-btn', resume ? '继续发送' : '撤回');
    button.type = 'button';
    button.title = resume ? '从队首开始，按顺序逐条发送' : '撤回这条消息，文字和附件放回输入框';
    button.onclick = async () => {
      if (!shown(conv) || button.disabled) return;
      if (!resume && ui.input.readOnly) { toast('请先完成或取消输入框里的翻译'); return; }
      button.disabled = true;
      try {
        await api(`${base(conv.id)}/${job.id}`, resume
          ? { method: 'POST', body: { replyId: conv.leafId } }
          : { method: 'DELETE' });
        if (!resume) {
          restore(conv, job.text, attachmentsToComposerItems(job.attachments));
          if (shown(conv)) ui.input.focus();
          else toast('已撤回，内容在原对话的输入框里');
        }
      } catch (err) {
        if (err.status !== 401) toast(err.message);
      } finally {
        if (shown(conv)) await reloadCurrent();
        button.disabled = false;
      }
    };
    return button;
  }

  function show(conv) {
    const jobs = conv?.nextTurns || [];
    const key = jobs.length ? `${conv.id}:${conv.nextRevision}:${conv.leafId}` : '';
    if (box.dataset.key === key) return;
    box.dataset.key = key;
    box.hidden = !jobs.length;
    box.replaceChildren();
    if (!jobs.length) return;
    const head = el('div', 'next-head');
    const title = el('span');
    title.setAttribute('role', 'status');
    const error = jobs[0].error;
    title.append(el('strong', '', `${error ? '已暂停' : '排队中'} · ${jobs.length} 条`),
      error ? `　${error}` : '　上一轮完成后逐条发送');
    head.append(title);
    if (error) head.append(action(conv, jobs[0], true));
    box.append(head);
    jobs.forEach((job, i) => {
      const row = el('div', 'next-turn');
      const details = el('details');
      const preview = [job.text, ...job.attachments.map((a) => a.name)].filter(Boolean).join(' · ');
      details.append(el('summary', '', `${i + 1}. ${preview}`));
      row.append(details, action(conv, job));
      box.append(row);
    });
  }

  return { show, send };
}
