// 额度用完时自动换用 (src/failover.js) on the page: the Settings › AI 服务 row, the page that edits
// the ordered chain (add, remove, reorder; model and effort per service), and the card a reply
// that moved to another service opens with.
import { el } from './dom.js';
import { MAX_CHAIN } from './failover-limits.js';
import { icon } from './icons.js';
import { drillGroup, drillRow } from './drilldown.js';
import { segControl, toggleRow } from './settings-sections.js';
import { EFFORT_LABEL } from './model-picker.js';

const SCOPES = [['all', '全部回复'], ['scheduledOnly', '仅定时任务'], ['codexChat', '仅 Codex 对话']];

function current(h) {
  const f = h.prefs?.()?.failover || {};
  return { enabled: f.enabled === true, scope: SCOPES.some(([id]) => id === f.scope) ? f.scope : 'all', chain: Array.isArray(f.chain) ? f.chain : [] };
}

const nameOf = (r, id) => (r ? r.short || r.name : id);

function option(value, text) {
  const o = el('option', '', text);
  o.value = value;
  return o;
}

/** The card a reply that moved to another service opens with (a `notice` part with `failover`). */
export function failoverCard(part) {
  const card = el('div', 'fo-card');
  card.setAttribute('role', 'note');
  const ico = el('span', 'fo-card-ico');
  ico.append(icon('refresh', 15));
  const body = el('div', 'fo-card-body');
  body.append(el('span', 'fo-card-title', part.text));
  if (part.failover?.detail) body.append(el('span', 'fo-card-detail', part.failover.detail));
  card.append(ico, body);
  return card;
}

/** Settings › AI 服务: one row; its page holds the chain. */
export function failoverRow(h, nav) {
  const f = current(h);
  const rts = h.runtimes?.() || [];
  const names = f.chain.map((e) => nameOf(rts.find((r) => r.id === e.runtime), e.runtime));
  const on = f.enabled && names.length > 0;
  return drillGroup('', [drillRow({
    iconName: 'refresh',
    title: '额度用完时自动换用',
    subtitle: on ? `依次换用 ${names.join('、')}` : '额度用完或电脑连不上时，换下一个服务继续',
    value: on ? '已开启' : '已关闭',
    onClick: () => nav.openSub('failover'),
  })]);
}

/** The page: on/off, which replies, and the ordered chain. Every change is saved at once. */
export function failoverPage(section, h) {
  const page = el('div', 'fo-page');
  let cfg = current(h);
  let busy = false;

  async function save(patch) {
    if (busy) return;
    busy = true;
    page.classList.add('is-busy');
    try {
      const { failover } = await h.api('/api/failover', { method: 'PUT', body: patch });
      cfg = failover;
      h.setPrefs?.({ failover });
    } catch (err) {
      if (err.status !== 401) h.toast?.(err.message);
    } finally {
      busy = false;
      page.classList.remove('is-busy');
      render();
    }
  }
  const setChain = (chain) => save({ chain });
  const change = (i, patch) => setChain(cfg.chain.map((e, j) => (j === i ? { ...e, ...patch } : e)));
  const move = (i, d) => {
    const chain = [...cfg.chain];
    [chain[i], chain[i + d]] = [chain[i + d], chain[i]];
    setChain(chain);
  };

  function actButton(name, label, disabled, onClick) {
    const b = el('button', 'icon-btn');
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.disabled = disabled;
    b.append(icon(name, 17));
    b.addEventListener('click', onClick);
    return b;
  }

  function pickers(e, i, rt) {
    const row = el('div', 'fo-pick');
    const models = rt?.models || [];
    const label = nameOf(rt, e.runtime);
    const model = el('select', 'fo-select');
    model.setAttribute('aria-label', `${label} 用的模型`);
    // Claude's `default` model is the runtime's default itself: offered once, as 默认模型.
    const def = models.find((m) => m.value === rt?.defaultModel?.model);
    model.append(option('', def && def.value !== 'default' ? `默认（${def.displayName}）` : '默认模型'));
    for (const m of models) if (m.value !== 'default') model.append(option(m.value, m.displayName || m.value));
    if (e.model && e.model !== 'default' && !models.some((m) => m.value === e.model)) model.append(option(e.model, e.model));
    model.value = e.model === 'default' ? '' : e.model || '';
    model.addEventListener('change', () => change(i, { model: model.value || null, effort: null }));
    row.append(model);
    const efforts = models.find((m) => m.value === e.model)?.efforts || [];
    if (efforts.length) {
      const effort = el('select', 'fo-select fo-effort');
      effort.setAttribute('aria-label', `${label} 的推理强度`);
      effort.append(option('', '默认强度'));
      for (const x of efforts) effort.append(option(x, EFFORT_LABEL[x] || x));
      effort.value = e.effort || '';
      effort.addEventListener('change', () => change(i, { effort: effort.value || null }));
      row.append(effort);
    }
    return row;
  }

  function item(e, i, rts) {
    const rt = rts.find((r) => r.id === e.runtime);
    const li = el('li', 'fo-item');
    li.dataset.runtime = e.runtime;
    const main = el('div', 'fo-main');
    const head = el('div', 'fo-head');
    head.append(el('span', 'fo-num', String(i + 1)), el('span', 'fo-name', nameOf(rt, e.runtime)));
    if (!rt || !rt.available) {
      const tag = el('span', 'fo-tag', rt ? '暂不可用' : '已移除');
      if (rt?.message) tag.title = rt.message;
      head.append(tag);
    }
    const acts = el('div', 'fo-acts');
    acts.append(
      actButton('arrow-up', '上移', i === 0, () => move(i, -1)),
      actButton('arrow-down', '下移', i === cfg.chain.length - 1, () => move(i, 1)),
      actButton('x', '移除', false, () => setChain(cfg.chain.filter((_, j) => j !== i))),
    );
    head.append(acts);
    main.append(head, pickers(e, i, rt));
    li.append(main);
    return li;
  }

  function adder(rts) {
    const left = rts.filter((r) => !cfg.chain.some((e) => e.runtime === r.id));
    if (!left.length || cfg.chain.length >= MAX_CHAIN) return null;
    const add = el('select', 'fo-select fo-add');
    add.setAttribute('aria-label', '添加服务');
    add.append(option('', '＋ 添加服务'));
    for (const r of left) add.append(option(r.id, `${nameOf(r, r.id)}${r.available ? '' : '（暂不可用）'}`));
    add.addEventListener('change', () => { if (add.value) setChain([...cfg.chain, { runtime: add.value }]); });
    return add;
  }

  function render() {
    const rts = h.runtimes?.() || [];
    const head = el('section', 'set-section');
    const toggles = el('div', 'ui-toggle-list');
    const scoped = cfg.scope === 'codexChat';
    toggles.append(toggleRow('自动换用', scoped ? '仅当列表内的本机 Codex 空间额度用完时切换，不影响定时任务和其他电脑。' : '额度用完、余额不足、登录失效或电脑连不上时，这条回复换下一个服务继续', cfg.enabled, (v) => save({ enabled: v })));
    head.append(toggles);

    const scope = section('适用范围');
    scope.append(segControl(SCOPES, cfg.scope, '适用范围', (v) => save({ scope: v })));
    if (scoped) scope.append(el('p', 'sheet-muted', '把起始空间和备用空间都加入列表。仅本机 Codex 条目生效。切换时，当前分支的文字及部分附件会发送到目标空间。'));

    const chain = section('换用顺序');
    const list = el('ol', 'fo-list');
    cfg.chain.forEach((e, i) => list.append(item(e, i, rts)));
    if (!cfg.chain.length) list.append(el('li', 'fo-empty', '还没有添加服务'));
    chain.append(list);
    // Never an agent on another platform: nothing goes there that was not meant for it (src/failover.js).
    const add = adder(rts.filter((r) => (scoped ? r.id === 'codex' || r.id.startsWith('codex:') : !r.agent)));
    if (add) chain.append(add);
    chain.append(el('p', 'sheet-muted', '从上到下依次尝试，每条回复每个服务最多用一次。换用时带上对话内容，并在对话里留一张卡片说明原因；普通出错和手动停止不换。'));
    page.replaceChildren(head, scope, chain);
  }

  render();
  h.api('/api/failover').then(({ failover }) => {
    cfg = failover;
    h.setPrefs?.({ failover });
    if (!busy) render();
  }).catch(() => {});
  return page;
}
