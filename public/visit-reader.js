import { el } from './dom.js';
import { button } from './team-view.js';
import { until } from './workspace-access.js';

const $ = (id) => document.getElementById(id);

export async function previewVisit(link, { api, gate, noWayIn, toast }) {
  const request = (step) => api('/visit/' + step, { method: 'POST', body: { link } });
  try {
    const grant = await request('preview');
    if (grant.resume) return location.replace('/visit');
    const enter = button('进入只读参观', 'btn btn-primary btn-block', async () => {
      enter.disabled = true;
      try {
        await request('join');
        location.replace('/visit');
      } catch (err) { enter.disabled = false; toast(err.message); }
    });
    gate(grant.name + '，你好', '你可以阅读 ' + grant.count + ' 个对话的文字。' + until(grant.expiresAt) + '。只限本浏览器使用。', enter);
  } catch (err) { noWayIn(err.message); }
}

export async function openVisit({ api, gate }) {
  const space = $('space');
  const view = $('view');
  const head = space.querySelector('.jt-head');
  const tools = $('tabs');
  const deadline = $('deadline');
  document.title = '对话参观 · MambaBot';
  let channel, timer, current;
  let items = [];
  let ended = false;
  const finish = (text = '参观已结束或已撤销。') => {
    ended = true;
    current?.abort();
    channel?.close();
    clearTimeout(timer);
    items = [];
    space.replaceChildren();
    gate('只读参观已结束', text, button('使用其他邀请码', 'btn btn-ghost', () => location.replace('/team')));
  };
  let grant;
  try { grant = await api('/visit/conversations'); }
  catch (err) {
    if (err.status === 410) return finish(err.message);
    gate('暂时打不开', err.message, button('重试', 'btn btn-primary', () => location.reload()));
    return;
  }
  items = grant.conversations;
  const expires = performance.now() + Math.max(0, grant.expiresAt - grant.now);
  function expire() {
    const left = expires - performance.now();
    if (left <= 0) finish('访问期限已到，请联系邀请人。');
    else timer = setTimeout(expire, Math.min(left, 2147483647));
  }
  expire();
  if (ended) return;
  const verify = async () => {
    try { await api('/visit/status'); }
    catch (err) { if (err.status === 410) finish(); }
  };
  channel = new EventSource('/api/visit/events');
  channel.addEventListener('ended', () => finish());
  channel.onerror = verify;
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !ended) verify(); });
  window.addEventListener('pagehide', () => { channel.close(); space.hidden = true; });
  window.addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
  const title = el('h1', 'visit-heading', '全部对话');
  const back = button('返回', 'btn btn-ghost btn-sm', () => history.back(), 'chevron-left');
  const exit = button('退出', 'btn btn-ghost btn-sm', async () => {
    if (!window.confirm('退出后此邀请将失效，确定退出？')) return;
    try { await api('/visit/logout', { method: 'POST', body: {} }); finish(); }
    catch (err) { if (err.status === 410) finish(); else window.alert('未能退出，请检查网络后重试。'); }
  });
  head.replaceChildren(back, title, exit);
  const input = el('input', 'visit-search');
  input.type = 'search';
  input.autocomplete = 'off';
  input.placeholder = '搜索对话标题';
  input.setAttribute('aria-label', input.placeholder);
  tools.removeAttribute('role');
  tools.className = 'visit-tools';
  tools.replaceChildren(input);
  deadline.hidden = false;
  deadline.textContent = '只读 · ' + until(grant.expiresAt);
  $('gate').hidden = true;
  space.hidden = false;
  view.classList.add('visit-view');
  let position = 0;
  function list() {
    if (ended) return;
    current?.abort();
    back.hidden = true;
    tools.hidden = false;
    const q = input.value.trim().toLocaleLowerCase();
    const matches = items.filter((row) => row.title.toLocaleLowerCase().includes(q));
    title.textContent = '对话 · ' + matches.length;
    const rows = document.createDocumentFragment();
    for (const row of matches) {
      const link = button(row.title, 'visit-item', () => {
        position = view.scrollTop;
        history.pushState({ id: row.id }, '', '/visit');
        open(row.id);
      });
      link.append(el('time', '', new Date(row.updatedAt).toLocaleDateString('zh-CN')));
      rows.append(link);
    }
    view.replaceChildren(matches.length ? rows : el('p', 'jt-empty', '没有匹配的对话'));
    view.scrollTop = position;
  }

  async function open(id) {
    if (ended) return;
    current?.abort();
    const read = current = new AbortController();
    tools.hidden = true;
    back.hidden = false;
    title.textContent = '对话正文';
    view.replaceChildren(el('p', 'jt-empty', '正在打开…'));
    try {
      const result = await api('/visit/conversations/' + id, { signal: read.signal });
      if (read !== current || ended) return;
      const blocks = document.createDocumentFragment();
      blocks.append(el('h2', 'visit-title', result.title));
      if (!result.messages.length) blocks.append(el('p', 'jt-empty', '这条对话没有可展示的文字'));
      for (const msg of result.messages) {
        const card = el('article', 'visit-message');
        card.append(el('h3', '', msg.role === 'user' ? '提问' : '回复'), el('p', '', msg.text));
        blocks.append(card);
      }
      view.replaceChildren(blocks);
      view.scrollTop = 0;
    } catch (err) {
      if (read !== current || read.signal.aborted || ended) return;
      if (err.status === 410) finish();
      else view.replaceChildren(el('p', 'jt-empty', err.message), button('重试', 'btn btn-ghost', () => open(id)));
    }
  }
  input.oninput = () => { position = 0; list(); };
  window.addEventListener('popstate', (e) => { if (e.state?.id != null) open(e.state.id); else list(); });
  if (history.state?.id != null) await open(history.state.id); else list();
}
