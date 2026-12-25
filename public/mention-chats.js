// The 对话 group of the composer's @ list: the owner's other chats by title. Picking one puts in a
// link to it, which is also what the AI gets: the server tells it which chat that is and how to
// read it (src/conversation-read.js).
import { shortTime } from './time.js';

const SHOWN = 10; // like the files above them

/** Brackets would end the link's text early. */
const linkText = (title) => title.replace(/\[/g, '【').replace(/\]/g, '】');

/**
 * With nothing typed yet, the latest chats; the runs of scheduled tasks are left out then, as they
 * are of the sidebar's list.
 * @param h  { api, currentConvId(), projectName(id) }
 */
export async function findChats(h, q) {
  const p = new URLSearchParams({ limit: String(SHOWN + 1), ...(q ? { q, in: 'title' } : { scheduled: '0' }) });
  const { conversations } = await h.api(`/api/conversations?${p}`);
  const here = h.currentConvId?.();
  return conversations.filter((c) => c.id !== here).slice(0, SHOWN).map((c) => {
    const title = c.title || '新对话';
    return {
      group: '对话', title,
      desc: [shortTime(c.updatedAt), h.projectName?.(c.projectId)].filter(Boolean).join(' · '),
      insert: `[${linkText(title)}](${location.origin}/#${c.id})`,
    };
  });
}
