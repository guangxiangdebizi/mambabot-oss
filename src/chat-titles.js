// AI 自动生成会话标题: once a new chat's first message has gone out, one short call (one-shot.js) to the
// account and model chosen for this makes a title from it, which takes the place of the message's
// first characters. Off unless the owner switches it on. The reply neither waits for it nor hears of
// its failure: the title there is stays.
//
// `conv.autoTitle` marks a chat whose title is still being made. It is saved with the chat, so a
// restart in the middle goes on, and it is taken off by whatever settles the title first: the
// answer, a failure, or the owner's own title. Only the chat that still has it gets a new one.
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { lookupPublicPricing } from './analytics-pricing.js';
import { ENGINES, callTarget, canCall, enclosed, fail, pickModel } from './one-shot.js';
import { catalogKey, idOfRuntime } from './runtimes.js';
import { cleanTitle, titlePrompt, titleSource } from './title-text.js';

// They are made one at a time: each is a process of some 300 MB beside the replies. One that hangs
// must not keep the next from its turn; a small model answers within a few seconds.
const TIMEOUT_MS = 60 * 1000;

/**
 * A small, quick model for this among `models`: the cheapest by list price, at its lowest effort.
 * Where there are no two prices to compare, the account's own default.
 */
export function smallModel(models, fallback = null) {
  const priced = models.map((m) => [m, lookupPublicPricing(m.resolvedModel || m.value)?.output]).filter(([, usd]) => usd);
  const m = (priced.length > 1 && priced.sort((a, b) => a[1] - b[1])[0][0]) || models.find((x) => x.value === fallback) || models[0];
  return m ? { model: m.value, effort: m.efforts?.[0] || null } : null;
}

/** `prefs.autoTitle` ({ enabled, runtime, model, effort }) with `patch` applied; it can only be on with an account to use. */
export function titlePrefs(patch, prev, { resolveRuntime, catalog }) {
  if (!patch || typeof patch !== 'object') throw fail('标题设置格式错误', 400);
  const next = { enabled: false, ...prev, ...pickModel(patch, prev, { resolveRuntime, catalog, refuse: '这个服务不能用来生成标题，请选服务器上的账号' }) };
  if (patch.enabled !== undefined) next.enabled = patch.enabled === true;
  if (next.enabled && !next.runtime) throw fail('先选好用哪个账号和模型生成标题', 400);
  return next;
}

export class ChatTitles {
  /**
   * @param accounts  what one-shot.js needs to find an account and its model (callTarget)
   * @param choice    () => prefs.autoTitle
   * @param onTitled  (conv) when a chat has got its title
   * @param ready     when the accounts' model lists have been read: nothing can be asked before
   */
  constructor({ cfg, store, accounts, choice, onTitled = () => {}, ready = null, log = console, engines = ENGINES, timeoutMs = TIMEOUT_MS }) {
    Object.assign(this, { cfg, store, accounts, choice, onTitled, log, engines, timeoutMs });
    this.queue = Promise.resolve(ready);
    this.now = null; // { id, controller } of the call under way
    this.last = null; // { at, error } of the latest one, for the settings page
    this.closed = false;
  }

  /** For the settings page: the small model offered for each account that can do it, and how the latest title went. */
  view(runtimes) {
    const suggestions = Object.fromEntries(runtimes.filter(canCall).map((r) => [r.id, smallModel(r.models, r.defaultModel?.model)]).filter(([, m]) => m));
    return { suggestions, last: this.last };
  }

  /** The first message of `conv` is out, under a title cut from it. The caller saves the chat. */
  begin(conv) {
    if (!this.choice()?.enabled) return;
    conv.autoTitle = 'new';
    this.#add(conv.id);
  }

  /** The owner named the chat. The caller saves it. */
  named(conv) {
    delete conv.autoTitle;
    if (this.now?.id === conv.id) this.now.controller.abort(fail('所有者已经起了标题'));
  }

  /**
   * After a start of the server: titles it had not finished. Each gets one more try and no third, so
   * a call that takes the server down with it cannot do that at every start.
   */
  resume() {
    for (const { id, autoTitle } of this.store.list().filter((c) => c.autoTitle)) {
      const conv = this.store.get(id);
      if (autoTitle === 'again') delete conv.autoTitle; else conv.autoTitle = 'again';
      const saved = this.store.saveNow(conv);
      if (conv.autoTitle) saved.then(() => this.#add(id), () => {});
      else saved.catch(() => {});
    }
  }

  stop() {
    this.closed = true;
    this.now?.controller.abort(fail('服务正在停止'));
  }

  #add(id) {
    this.queue = this.queue.then(() => this.#make(id)).catch((err) => this.log.error('标题没有存进对话', id, err.message));
  }

  async #make(id) {
    const conv = this.store.get(id);
    // Not once the owner has named or deleted it, nor while the server stops: the next start goes on.
    const wanted = () => !this.closed && Boolean(conv?.autoTitle) && this.store.get(id) === conv;
    if (!wanted()) return;
    let title = null;
    if (this.choice()?.enabled) {
      try {
        title = await this.#ask(conv);
        this.last = { at: new Date().toISOString(), error: null };
      } catch (err) {
        if (!wanted()) return;
        this.last = { at: new Date().toISOString(), error: err.message };
        this.log.warn(`标题没有生成 conv=${id}: ${err.message}`);
      }
    }
    if (!wanted()) return;
    delete conv.autoTitle;
    if (title && this.choice()?.enabled) conv.title = title;
    await this.store.saveNow(conv);
    if (conv.title === title) this.onTitled(conv);
  }

  /** The title for `conv`, or null when its first message has no topic. */
  async #ask(conv) {
    const text = titleSource(conv.messages.find((m) => m.role === 'user'));
    if (!text) return null;
    const choice = this.choice();
    const { rt, model, effort, dirs } = callTarget(choice, this.accounts);
    if (idOfRuntime(rt) !== choice.runtime) throw fail('所选账号已不可用'); // not the one the settings show
    const cwd = join(this.cfg.dataDir, 'chat-titles');
    await mkdir(cwd, { recursive: true });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(fail('生成标题超时')), this.timeoutMs);
    this.now = { id: conv.id, controller };
    const started = Date.now();
    try {
      const source = enclosed('message', text);
      const out = await this.engines[rt.provider]({
        cfg: this.cfg, cwd, dirs, model, effort, signal: controller.signal, timeoutMs: this.timeoutMs, who: '标题模型',
        system: titlePrompt(source.tag), input: source.input,
      });
      const title = cleanTitle(source.strip(out));
      this.log.info(`标题${title ? '已生成' : '沿用原来的'} conv=${conv.id} runtime=${idOfRuntime(rt)} model=${model} ${Date.now() - started}ms`);
      return title;
    } finally {
      clearTimeout(timer);
      this.now = null;
    }
  }
}
