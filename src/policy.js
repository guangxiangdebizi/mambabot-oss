// Declarative fine-grained tool permission policy store (<dataDir>/policy.json).
// Supports scoped allow / ask / deny rules by tool name + substring/glob pattern, evaluated
// deterministically before falling back to the coarse permissionMode (manual/acceptEdits/auto/bypass).
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ensurePrivateDir, readJson, writeJsonAtomic } from './fsutil.js';

export const POLICY_EFFECTS = ['allow', 'ask', 'deny'];
const MAX_RULES = 100;

function globToRe(pattern) {
  const esc = String(pattern || '*').replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(esc, 'i');
}

export class PolicyStore {
  constructor(dataDir) {
    this.dir = dataDir;
    this.path = join(dataDir, 'policy.json');
    this.rules = [];
  }

  async load() {
    const saved = await readJson(this.path, { rules: [] });
    this.rules = Array.isArray(saved?.rules) ? saved.rules.filter((r) => r && r.id && r.tool && POLICY_EFFECTS.includes(r.effect)) : [];
  }

  list() {
    return this.rules.map((r) => ({ ...r }));
  }

  async replace(rawRules = []) {
    if (!Array.isArray(rawRules)) throw Object.assign(new Error('rules 必须是数组'), { status: 400 });
    const clean = [];
    for (const r of rawRules.slice(0, MAX_RULES)) {
      const tool = String(r?.tool || '').trim().slice(0, 64);
      const effect = String(r?.effect || '').trim();
      if (!tool || !POLICY_EFFECTS.includes(effect)) continue;
      clean.push({
        id: String(r.id || randomUUID()).slice(0, 64),
        scope: r.scope && r.scope !== 'global' ? String(r.scope).slice(0, 64) : 'global',
        tool,
        pattern: String(r.pattern || '*').trim().slice(0, 200) || '*',
        effect,
        note: String(r.note || '').trim().slice(0, 120),
      });
    }
    this.rules = clean;
    await ensurePrivateDir(this.dir);
    await writeJsonAtomic(this.path, { rules: this.rules });
    return this.list();
  }

  /**
   * Evaluates a tool invocation against declared rules.
   * Project-scoped rules take precedence over global rules; deny > ask > allow within same scope.
   * Returns `{ effect, rule }` or `null` when no rule matches (fall back to mode).
   */
  evaluate({ tool, summary = '', detail = '', projectId = null } = {}) {
    const toolName = String(tool || '').trim();
    if (!toolName) return null;
    const hay = `${summary}\n${detail}`;
    const checkScope = (scope) => {
      const hits = this.rules.filter((r) => r.scope === scope
        && (r.tool === '*' || r.tool.toLowerCase() === toolName.toLowerCase())
        && (r.pattern === '*' || globToRe(r.pattern).test(hay)));
      if (!hits.length) return null;
      for (const eff of ['deny', 'ask', 'allow']) {
        const hit = hits.find((r) => r.effect === eff);
        if (hit) return { effect: eff, rule: hit };
      }
      return null;
    };
    if (projectId) {
      const projHit = checkScope(projectId);
      if (projHit) return projHit;
    }
    return checkScope('global');
  }
}
