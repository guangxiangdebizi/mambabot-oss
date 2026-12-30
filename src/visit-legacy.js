// Visits issued before 0.51 keep, per message, a digest of the text as it was filtered then. It
// tells whether the message is still the one that was shared. This is that filter, unchanged and
// only for the comparison: what the visitor reads goes through visit-text.js. New visits keep a
// digest of the message itself. Can go once no visit from before 0.51 is open any more.
const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]+PRIVATE KEY-----/g,
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|mbm_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,})\b/g,
  /((?:password|passwd|secret|api[_-]?key|access[_-]?token|bearer)\s*[:=]\s*)['"]?[^\s'"]{6,}['"]?/gi,
];

export function legacyVisitText(input) {
  let text = String(input || '').replace(/<mambabot-rules>[\s\S]*?(?:<\/mambabot-rules>|$)/gi, '');
  // Without a group `p1` is the position of the match, which ended up in the text. The digests have it.
  for (const re of SECRET_PATTERNS) text = text.replace(re, (m, p1) => (p1 ? `${p1}[REDACTED]` : '[REDACTED]'));
  return text
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^\n]*PRIVATE KEY-----|$)/gi, '[已隐藏]')
    .replace(/(?:https?:\/\/[^\s/]+)?\/(?:team#|s\/|api\/share\/|api\/task-hooks\/)[^\s]+/gi, '[邀请或分享链接已隐藏]')
    .replace(/\bMB1\.[\w-]+\.(?:admin\.|visit\.)?[\w-]+/g, '[邀请码已隐藏]')
    .replace(/^(?:.*(?:口令|密钥|验证码|密码|私钥|授权码|登录码|邀请码|密码为|authorization|set-cookie|cookie|password|passwd|secret|token|api[_ -]?key|bearer)\s*(?:[:：=]|为|是|\s)\s*.+)$/gim, '[敏感行已隐藏]')
    .replace(/\b[A-Za-z0-9_+\/-]{32,}={0,2}/g, '[长标识已隐藏]')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]+/gi, '$1[参数已隐藏]')
    .trim();
}
