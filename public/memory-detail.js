// L3 Memory Card Detail view, Card Editor, and single-CLI Connect snippet switcher.
// Extracted from memory.js to keep both modules concise (< 320 lines) and strictly acyclic.
import { el } from './dom.js';
import { drillGroup, drillRow } from './drilldown.js';

export const KIND_META = {
  profile: { label: '偏好画像', desc: '长期协作偏好与习惯' },
  project: { label: '项目决策', desc: '架构决策与关键约束' },
  lesson: { label: '经验教训', desc: '避坑与可复用方法' },
  distilled: { label: '对话蒸馏', desc: '从近期对话自动提炼' },
  shared: { label: '共享协作', desc: '跨设备跨模型共享背景' },
};

export function fmtMemTime(iso) {
  if (!iso) return '尚未运行';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
}

export function buildCardDetail(c, acts) {
  const wrap = el('div', 'dd-detail');

  const card = el('div', 'dd-detail-card');
  const head = el('div', 'dd-detail-head');
  head.append(el('h3', 'dd-detail-title', c.title));
  const badges = el('div', 'mem-badges');
  if (c.pinned) badges.append(el('span', 'dd-badge tone-accent', '已置顶'));
  badges.append(el('span', 'mem-badge kind', KIND_META[c.kind]?.label || c.kind));
  badges.append(el('span', `mem-badge ${c.scope === 'private' ? 'priv' : 'shared'}`, c.scope === 'private' ? '仅本机' : '跨端共享'));
  if (c.status === 'candidate') badges.append(el('span', 'mem-badge warn', '待确认'));
  if (c.status === 'archived') badges.append(el('span', 'mem-badge', '已归档'));
  head.append(badges);

  const prov = c.provenance || {};
  const srcLabel = prov.source === 'distill' ? '自动蒸馏' : prov.source === 'sync' ? `跨端同步 (${prov.device || 'peer'})` : prov.source === 'agent' ? `AI (${prov.provider || 'agent'})` : '手动编辑';
  const meta = el('div', 'dd-detail-meta');
  meta.append(
    el('span', '', c.id),
    el('span', '', `v${c.version || 1}`),
    el('span', '', srcLabel),
    el('span', '', fmtMemTime(c.updatedAt)),
  );
  if (c.tags?.length) meta.append(el('span', '', `#${c.tags.join(' #')}`));

  card.append(head, meta, el('p', 'dd-detail-body', c.body || ''));

  const btnRow = el('div', 'dd-detail-acts');
  const isConflict = c.status === 'candidate' && (c.tags || []).includes('conflict');
  if (isConflict) {
    const keepL = el('button', 'btn btn-ghost btn-sm', '保留本地版');
    keepL.type = 'button';
    keepL.addEventListener('click', () => acts.resolveConflict(c.id, 'keep_local'));
    const useR = el('button', 'btn btn-primary btn-sm', '采纳冲突版');
    useR.type = 'button';
    useR.addEventListener('click', () => acts.resolveConflict(c.id, 'accept_conflict'));
    btnRow.append(keepL, useR);
  } else if (c.status === 'candidate') {
    const ratify = el('button', 'btn btn-primary btn-sm', '确认生效');
    ratify.type = 'button';
    ratify.addEventListener('click', () => acts.patchCard(c.id, { status: 'active', baseRev: c.rev }, '记忆卡已确认生效'));
    btnRow.append(ratify);
  }

  if (c.status === 'archived') {
    const rest = el('button', 'btn btn-primary btn-sm', '恢复生效');
    rest.type = 'button';
    rest.addEventListener('click', () => acts.patchCard(c.id, { status: 'active' }, '已恢复生效'));
    const hardDel = el('button', 'btn btn-ghost btn-sm danger-text', '彻底删除');
    hardDel.type = 'button';
    hardDel.addEventListener('click', () => acts.hardDelete(c));
    btnRow.append(rest, hardDel);
  } else {
    const editBtn = el('button', 'btn btn-primary btn-sm', '编辑内容');
    editBtn.type = 'button';
    editBtn.addEventListener('click', () => acts.editCard(c));
    const pinBtn = el('button', 'btn btn-ghost btn-sm', c.pinned ? '取消置顶' : '置顶注入');
    pinBtn.type = 'button';
    pinBtn.addEventListener('click', () => acts.patchCard(c.id, { pinned: !c.pinned, baseRev: c.rev }, c.pinned ? '已取消置顶' : '已置顶到每次对话核心记忆'));
    const archBtn = el('button', 'btn btn-ghost btn-sm danger-text', '归档');
    archBtn.type = 'button';
    archBtn.addEventListener('click', () => acts.archiveCard(c));
    btnRow.append(editBtn, pinBtn, archBtn);
  }
  card.append(btnRow);
  wrap.append(card);

  const snaps = (c.history || []).filter((x) => x.body);
  if (snaps.length) {
    wrap.append(drillGroup(`历史版本快照 (${snaps.length})`, snaps.map((ver) => {
      const rb = el('button', 'btn btn-ghost btn-sm', '回滚');
      rb.type = 'button';
      rb.addEventListener('click', () => acts.rollbackCard(c.id, ver.version));
      return drillRow({
        title: `v${ver.version} · ${ver.actor || 'owner'}`,
        subtitle: fmtMemTime(ver.updatedAt),
        trailing: rb,
        chevron: false,
      });
    })));
  }
  return wrap;
}

export function buildCardEditor(card, { onSave, onCancel }) {
  const form = el('form', 'mem-editor');

  const row1 = el('div', 'mem-form-grid');
  const titleIn = el('input');
  titleIn.placeholder = '标题（例如：个人开发规范与审美偏好）';
  titleIn.value = card?.title || '';
  titleIn.required = true;

  const idIn = el('input');
  idIn.placeholder = '英文 slug（可选，如 owner-profile）';
  idIn.value = card?.id || '';
  if (card) idIn.disabled = true;
  row1.append(titleIn, idIn);

  const row2 = el('div', 'mem-form-grid three');
  const kindSel = el('select');
  for (const [k, v] of Object.entries(KIND_META)) {
    const o = el('option', '', v.label);
    o.value = k;
    if ((card?.kind || 'shared') === k) o.selected = true;
    kindSel.append(o);
  }
  const scopeSel = el('select');
  for (const [v, t] of [['shared', '跨端共享'], ['private', '仅本机私有']]) {
    const o = el('option', '', t);
    o.value = v;
    if ((card?.scope || 'shared') === v) o.selected = true;
    scopeSel.append(o);
  }
  const tagsIn = el('input');
  tagsIn.placeholder = '标签（逗号分隔）';
  tagsIn.value = (card?.tags || []).join(', ');
  row2.append(kindSel, scopeSel, tagsIn);

  const bodyIn = el('textarea');
  bodyIn.rows = 8;
  bodyIn.placeholder = '支持 Markdown；写清楚稳定事实、决策或避坑经验，切勿写入密码或私钥。';
  bodyIn.value = card?.body || '';
  bodyIn.required = true;

  const pinLbl = el('label', 'mem-check');
  const pinChk = el('input');
  pinChk.type = 'checkbox';
  pinChk.checked = Boolean(card?.pinned);
  pinLbl.append(pinChk, el('span', '', '置顶到核心记忆（新对话自动注入）'));

  const foot = el('div', 'mem-editor-acts');
  const saveBtn = el('button', 'btn btn-primary btn-sm', card ? '保存更新' : '创建记忆卡');
  saveBtn.type = 'submit';
  const cancelBtn = el('button', 'btn btn-ghost btn-sm', '取消');
  cancelBtn.type = 'button';
  cancelBtn.addEventListener('click', onCancel);
  foot.append(saveBtn, cancelBtn);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      ...(idIn.value.trim() ? { id: idIn.value.trim() } : {}),
      title: titleIn.value.trim(),
      kind: kindSel.value,
      scope: scopeSel.value,
      pinned: pinChk.checked,
      tags: tagsIn.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
      body: bodyIn.value.trim(),
      ...(card?.rev ? { baseRev: card.rev } : {}),
    };
    saveBtn.disabled = true;
    const ok = await onSave(payload, Boolean(card));
    if (!ok) saveBtn.disabled = false;
  });

  form.append(row1, row2, bodyIn, pinLbl, foot);
  return form;
}

export function buildCliConnectBox(ep, sampleTok, copyText) {
  const snWrap = el('div', 'mem-panel');
  let cli = 'claude';
  const snippets = {
    claude: {
      label: 'Claude Code CLI',
      hint: '一行命令接入 HTTP MCP：',
      code: `claude mcp add --transport http mambabot-memory "${ep.mcp}" --header "Authorization: Bearer ${sampleTok}"`,
    },
    codex: {
      label: 'Codex CLI',
      hint: '写入 ~/.codex/config.toml：',
      code: `[mcp_servers.mambabot-memory]\nurl = "${ep.mcp}"\nbearer_token_env_var = "MAMBAMEM_TOKEN"\n# export MAMBAMEM_TOKEN="${sampleTok}"`,
    },
    agy: {
      label: 'Antigravity / Cursor',
      hint: '添加到通用 MCP JSON 配置：',
      code: JSON.stringify({ mcpServers: { 'mambabot-memory': { type: 'http', url: ep.mcp, headers: { Authorization: `Bearer ${sampleTok}` } } } }, null, 2),
    },
    bridge: {
      label: '去中心化同步',
      hint: '自动同步到 CLAUDE.md / AGENTS.md / GEMINI.md：',
      code: `curl -fsSL -H "Authorization: Bearer ${sampleTok}" "${ep.bridge}" -o memory-bridge.mjs && MAMBAMEM_TOKEN="${sampleTok}" node memory-bridge.mjs apply-cli`,
    },
  };

  const renderSnip = () => {
    snWrap.replaceChildren();
    snWrap.append(el('h4', 'mem-sec-h', '快速接入配置'));
    const seg = el('div', 'seg');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', '选择要接入的客户端');
    for (const [id, item] of Object.entries(snippets)) {
      const b = el('button', '', item.label);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(cli === id));
      b.addEventListener('click', () => { cli = id; renderSnip(); });
      seg.append(b);
    }
    const cur = snippets[cli];
    const sh = el('div', 'mem-snip-head');
    sh.append(el('span', '', cur.hint));
    const cp = el('button', 'link-btn', '复制命令');
    cp.type = 'button';
    cp.addEventListener('click', () => copyText(cur.code));
    sh.append(cp);
    const pre = el('pre', 'mem-code');
    pre.textContent = cur.code;
    snWrap.append(seg, sh, pre);
  };
  renderSnip();
  return snWrap;
}
