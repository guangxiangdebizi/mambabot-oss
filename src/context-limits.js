import { execFile } from 'node:child_process';
import { CodexClient, codexProcessConfig } from './codex.js';

// How large a context one chat may use (「上下文额度」 in the context ring's popover). Only sizes
// the engine itself names are offered, and the choice is handed to the engine with each reply, so
// what the ring shows is still what the engine reports back:
//   Claude Code: the model's own window, and the window it reports with its 1M context turned off
//     (CLAUDE_CODE_DISABLE_1M_CONTEXT, through `--settings`). Asked with `get_context_usage`,
//     which makes no model call. A model whose window does not change has one size.
//   Codex: `context_window` and `max_context_window` of the model in its own catalogue
//     (`codex debug models`), set as the thread's `model_context_window`.
// Antigravity has no such setting. When to compact stays a setting of its own (cli-settings.js).

const FRESH_MS = 60 * 60 * 1000;
const COMMAND_TIMEOUT_MS = 20000;
const CLAUDE_KEY = 'CLAUDE_CODE_DISABLE_1M_CONTEXT';
export const CODEX_LIMIT_KEY = 'model_context_window';

export const claudeLimitSettings = (limit) => (limit ? { env: { [CLAUDE_KEY]: '1' } } : null);

const positive = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.round(Number(v)) : 0);
const one = (tokens) => ({ stops: [{ tokens, usable: tokens, default: true }] });

/** The sizes of one catalogue entry, smallest first. `own`: the default set in Codex's own config. */
export function codexStops(entry, own = 0) {
  const max = positive(entry?.max_context_window) || positive(entry?.context_window);
  const usual = positive(entry?.context_window) || max;
  if (!max) return [];
  const byDefault = positive(own) ? Math.min(positive(own), max) : usual;
  const share = positive(entry.effective_context_window_percent) || 100; // Codex keeps the rest free
  return [...new Set([byDefault, usual, max])].sort((a, b) => a - b)
    .map((tokens) => ({ tokens, usable: Math.floor((tokens * share) / 100), ...(tokens === byDefault ? { default: true } : {}) }));
}

export class ContextLimits {
  /** @param dirOf / codexHomeOf  the CLI's directory of an account */
  constructor({ cfg, probe, dirOf, codexHomeOf }) {
    Object.assign(this, { cfg, probe, dirOf, codexHomeOf });
    this.cliSettings = null; // set by routes-cli.js
    this.cache = new Map();
  }

  /** { stops: [{ tokens, usable, default? }], reason? }; fewer than two stops: nothing to choose. */
  async of(rt, model) {
    if (rt.machine) return { stops: [], reason: '其他电脑上的 AI 暂时不能在这里调' };
    if (rt.provider === 'claude') return this.cached(`claude|${this.dirOf(rt.account ?? null) ?? ''}|${model}|${this.claudeOwn() ?? ''}`, () => this.claude(rt, model));
    if (rt.provider === 'codex') {
      if (this.cfg.codexProvider) return { stops: [], reason: 'Codex 接的是自定义服务商，查不到这个模型有哪几档' };
      const { entries, own } = await this.cached(`codex|${this.codexHomeOf(rt.account ?? null) ?? ''}`, () => this.codex(rt));
      const stops = codexStops(entries.find((m) => m?.slug === model), positive(this.cliSettings?.values?.codex?.[CODEX_LIMIT_KEY]) || own);
      return stops.length ? { stops } : { stops, reason: '这一版 Codex 没有给出这个模型的上下文档位' };
    }
    return { stops: [], reason: `${rt.provider === 'gemini' ? 'Antigravity' : '这个 AI'} 没有提供调整上下文上限的方法` };
  }

  cached(key, read) {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < FRESH_MS) return hit.value;
    const value = read();
    this.cache.set(key, { at: Date.now(), value });
    value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); }); // asked again next time
    if (this.cache.size > 60) this.cache.delete(this.cache.keys().next().value);
    return value;
  }

  /** The owner may have turned the 1M context off for every reply: that is then the default. */
  claudeOwn() { return this.cliSettings?.values?.claude?.[`env.${CLAUDE_KEY}`]; }

  async claude(rt, model) {
    const own = this.claudeOwn();
    const ask = (settings) => this.probe.get({ model, dir: this.dirOf(rt.account ?? null), settings }).then((c) => positive(c.maxTokens));
    const [usual, small] = await Promise.all([ask(own === undefined ? null : { env: { [CLAUDE_KEY]: String(own) } }), ask(claudeLimitSettings(true))]);
    if (!usual || !small) throw new Error('Claude Code 没有返回上下文上限');
    return small < usual ? { stops: [{ tokens: small, usable: small }, ...one(usual).stops] } : one(usual);
  }

  async codex(rt) {
    const codexHome = this.codexHomeOf(rt.account ?? null);
    const [entries, own] = await Promise.all([this.codexCatalogue(codexHome), this.codexOwn(codexHome).catch(() => 0)]);
    return { entries, own };
  }

  codexCatalogue(codexHome) {
    const { env } = codexProcessConfig(this.cfg, [], 'manual', null, { codexHome });
    return new Promise((resolve, reject) => {
      // The catalogue carries every model's instructions: about 1 MB.
      execFile(this.cfg.codexBin, [...(this.cfg.codexPrefixArgs || []), '-c', 'cli_auth_credentials_store="file"', 'debug', 'models'],
        { env, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (err, stdout) => {
          if (err?.killed) { reject(new Error('Codex 没有及时回答')); return; }
          let models = null;
          try { models = JSON.parse(stdout).models; } catch { /* a version without this command */ }
          resolve(Array.isArray(models) ? models : []);
        });
    });
  }

  /** `model_context_window` in the account's config.toml, 0 when it is not set. */
  async codexOwn(codexHome) {
    const client = new CodexClient(this.cfg, { codexHome });
    try {
      await client.open();
      return positive((await client.request('config/read', { includeLayers: false }, COMMAND_TIMEOUT_MS))?.config?.[CODEX_LIMIT_KEY]);
    } finally { await client.close(); }
  }

  /** Over the limit with this off, Claude Code answers 「Prompt is too long」 instead of compacting. */
  autoCompactOff(rt) { return rt.provider === 'claude' && this.cliSettings?.values?.claude?.autoCompactEnabled === false; }

  /**
   * The limit a selection keeps: null for the model's default. A limit the engine does not have for
   * this model is dropped, or refused when `strict` (chosen just now, not carried over).
   */
  async check(limit, rt, model, { strict = false } = {}) {
    if (!positive(limit)) return null;
    let found;
    try { found = await this.of(rt, model); } catch (err) {
      if (strict) throw Object.assign(new Error(`暂时读不到可用的上下文档位：${err.message}`), { status: 502 });
      return null;
    }
    const stop = found.stops.find((s) => s.tokens === positive(limit));
    if (!stop && strict) throw Object.assign(new Error(found.reason || '这个模型没有这一档上下文额度'), { status: 400 });
    return stop && !stop.default ? stop.tokens : null;
  }
}
