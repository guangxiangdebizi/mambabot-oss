// Finds credentials and identity numbers in what people write: JSON, env and YAML lines, tables,
// commands, chat in Chinese or English. One scanner reads "label, link, value"; what is a label and
// what is an ordinary word is data (LABELS, ORDINARY). It looks at values, not at sentences, so
// text that only talks about passwords stays as it is.
// Every step reads a bounded stretch, so the time grows with the length of the text and nothing else.
// Keep it that way: no `(a|ab)*`, no two open repetitions next to each other.

const LOOK = 96; // how far behind its label a value may start
const LONGEST = 256; // longest value read
const QUOTES = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '「': '」', '『': '』', '（': '）', '(': ')', '[': ']', '【': '】' };
const OPENERS = '"\'`“‘「『（([【*_\\ \t\r\n';

/* ---------- shapes that are secret wherever they stand ---------- */

export const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g;
export const TOKEN = /\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|mbm_[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{24,}|npm_[A-Za-z0-9]{30,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[abeprs]-[0-9A-Za-z-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/g;
const PASSWORD_HASH = /\$(?:2[abxy]|5|6|argon2(?:id|i|d))\$[\w$.,=+/-]{20,}/g;

const compact = (s) => s.replace(/[ -]/g, '');

/** Citizen ID, 18 characters: the last one is a check digit (GB 11643, ISO 7064 mod 11-2). */
export function isIdCard(value) {
  const s = compact(value).toUpperCase();
  if (!/^[1-9]\d{5}(?:18|19|20)\d\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dX]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 17; i++) sum += Number(s[i]) * (2 ** (17 - i) % 11);
  return '10X98765432'[sum % 11] === s[17];
}

/** Bank card: an issuer's prefix, the length that goes with it and the Luhn check digit. */
export function isBankCard(value) {
  const s = compact(value);
  if (!/^(?:62\d{14,17}|9558\d{15}|(?:4\d|5[1-5]|2[2-7]|35|65)\d{14}|3[47]\d{13})$/.test(s)) return false;
  let sum = 0;
  for (let i = s.length - 1, twice = false; i >= 0; i--, twice = !twice) {
    const n = Number(s[i]) * (twice ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0;
}

/* ---------- labels ---------- */

// `digits`: how long a value of digits only has to be, `least`: any other value; each for an
// assignment ("密码：…") and for a sentence ("密码用 …"). `words`: a plain word can be the value.
// `form`: letters that look like this are a value too.
// `assigned`: also an everyday word, a label only in an assignment. `phrase`: any words can follow.
const LABELS = [
  { kind: 'password', digits: [4, 6], least: [4, 6], words: true,
    names: '密 ?码|密碼|账密|password|passwd|passcode' },
  { kind: 'password', digits: [6, 99], least: [4, 99], words: true, assigned: true, names: 'pwd|pass' },
  { kind: 'password', digits: [6, 99], least: [6, 99], words: false, assigned: true, names: 'credentials?' },
  { kind: 'password', digits: [4, 6], least: [4, 6], words: true, phrase: true,
    names: '口令|助记词|passphrase|mnemonic|(?:seed|recovery)[ _-]phrase' },
  { kind: 'code', digits: [4, 4], least: [4, 4], words: false, form: /^[a-z]{16}$/, // a mail provider's 授权码
    names: '验证码|驗證碼|动态码|授权码|登录码|邀请码|提取码|访问码|激活码|pin ?码|(?:verification|security|auth|login|one[ -]time|2fa)[ _-]?code' },
  { kind: 'code', digits: [4, 99], least: [4, 99], words: false, assigned: true, names: 'pin|otp' },
  { kind: 'key', digits: [99, 99], least: [6, 8], words: false,
    names: '密钥|秘钥|私钥|令牌|(?:api|access|secret|private|license|signing|encryption|auth)[ _-]?key|secret|token|bearer' },
  { kind: 'header', digits: [99, 99], least: [6, 99], words: true, assigned: true, names: 'authorization|set-cookie|cookie' },
  { kind: 'identity', digits: [7, 7], least: [7, 7], words: false, pattern: /[A-Za-z]{0,2}\d(?:[ -]?[\dXx]){6,20}/y,
    names: '身份证号?码?|护照号?码?|银行卡号?|信用卡号?|卡号|(?:id|passport|card)[ _-]?number' },
];
const LABEL = new RegExp(LABELS.map((l) => `(${l.names})`).join('|'), 'gi');
const LABEL_WORD = /pass|pwd|secret|token|key|credential|cookie|密|码/i;
// What may follow a label inside one identifier: password2, passwordConfirm, password_new.
const TAIL = /^(?:s|[_-]?(?:\d{1,3}|confirm(?:ation)?|new|old|value|plain|text)?)$/i;
// Counters of the language models people talk about here: max_tokens, inputToken.
const COUNTER = /(?:max|min|num|count|total|input|output|prompt|completion|cached?|per|used|remaining|context|budget)[_-]?$/i;
const WHOLE_WORD = /^(?:pass|pin|otp|pwd|token)$/i; // not compass, spin, tiktoken
const COMPOUND = /(?:access|refresh|session|auth|api|app|bot|user|id|db|root|ssh|my)$/i; // but accesstoken, dbpass

/* ---------- links between a label and its value ---------- */

const ASSIGN = /^["'`”’」』）)\]】*_\\?]{0,4}\s{0,8}(?::=|=>|->|→|[:：]|={1,3})$/;
const ENTRY = /^["'`]?[\s,;]{0,12}["']?(?:value|val|值)["']?\s{0,4}[:：=]$/i; // { "name": "DB_PASSWORD", "value": … }
const SAY = /(?:(?:为|是|用|成|叫|填|即|改|换|设)了?|[:：=→|]|->|=>|\b(?:is|was|be|to|as|now|equals))$/i;
const PLAIN_SAY = /^["'`”’」』）)\]】*_\s]{0,4}(?:(?:就|还|仍|仍然|都)?是|(?:改|设|换|设置)?[为成]|is|was|[:：=])$/i;
const NEXT_LINE = /^["'`”’」』）)\]】*_]{0,4}[ \t]{0,4}([:：]?)[ \t]{0,4}[|>]?[-+]?[ \t]{0,4}\r?\n\s{0,12}(?:```\w{0,12}\s{1,4}|[-*>] )?["'`*]{0,3}$/;
const TOPIC = /长度|强度|位数|规则|策略|算法|类型|格式|文件|路径|目录|接口|字段|名称|地址|页面|版本|数量|用量|单价|价格|费用|有效期|时间|次数|哈希|指纹|链接|错误码|状态码|\b(?:length|size|count|polic(?:y|ies)|files?|paths?|fields?|hash(?:es)?|format|version|url|usage|prices?|costs?|expir\w{1,6}|ttl|limits?)\b/i;
const PLACE = /(?:在|从|对|给|被|把|到|里|于|见|看|跑|装|\b(?:at|in|on|from|by|with|for|see|via|version))$/i;
const SENTENCE_END = /[。！？!?\n；;]|\.\s/;
const BESIDE = /^["'`”’」』）)\]】*]{0,3}(?:[\s,，、/|+:：]|和|或|and|or|->|→){1,6}["'`“‘「『（([【*]{0,3}$/;
const SCHEME = /\b(?:bearer|basic|digest|token)\s{1,4}$/i; // Authorization: Bearer …
const SCHEME_WORD = /^(?:bearer|basic|digest|token)$/i;
const NEXT_KEY = /^[\w.-]{1,40}=(?:[^=]|$)/;
const NEUTRAL_KEY = /^(?:is|was|default|value|val|new|old|current|temp|temporary|initial)$/i;

/* ---------- values that are ordinary ---------- */

const ORDINARY = [
  /^[a-z][a-z0-9+.-]{1,20}:\/\//i, // address
  /^[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}$/i, // mail address
  /^(?:<[^<>]*>?|\{\{.*|\$\{.*|\$\(.*|\$[A-Z_][A-Z0-9_]*|\$[a-z_]+(?:[A-Z][a-z]+)*|%[\w()]{1,40}%?|\{\w*\}?)$|\$\{/, // placeholder
  /x{4,}|\*{3,}|\.{3,}|^([^0-9])\1+$/i, // sk-xxxx, ****
  /^your[ _-]/i,
  /^[A-Z]+(?:_[A-Z]+)+$/, // DB_PASS
  /^v?\d+(?:\.\d+){1,3}(?:[-+][\w.]+)?$/i, // version, decimal
  /^\d{4}([-/.])\d{1,2}(?:\1\d{1,2})?(?:T.*)?$/, // date
  /^\d{1,2}:\d{2}(?::\d{2})?$/,
  /^\d+(?:\.\d+)?(?:ms|s|sec|min|h|hours?|days?|d|k|m|w|[kmgt]i?b|px|r?em|%|bits?|bytes?|b|x|chars?|characters?|digits?|tokens?|fps|[kmg]?hz|st|nd|rd|th)$/i,
  /^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?$/,
  /^@?(?:localhost|(?:[\w-]+\.)+(?:com|cn|net|org|io|dev|ai|app|top|co|test|local|example|invalid|info|me|xyz))(?::\d+)?(?:\/.*)?$/i,
  /^(?:[a-z]:|~|\.{1,2})?[\\/][\w.@~:\\/-]*$/i, // path
  /^[\w@.~+\\/-]*\.(?:[cm]?[jt]sx?|json[lc5]?|ya?ml|toml|ini|conf|env|local|md|txt|log|py|sh|ps1|bat|go|rs|java|rb|php|css|html?|vue|sql|db|csv|xlsx?|docx?|pptx?|pdf|pem|key|crt|png|jpe?g|svg|zip|gz)(?::\d+)*$|^id_(?:rsa|dsa|ecdsa|ed25519)$/i, // file
  /^#\d+$/, // issue
  /^(?:(?:hmac|pbkdf2?|ecdsa|dsa)[-_]?)?(?:sha|md|aes|rsa|des|hmac|argon|base|utf|iso|rfc|oauth|https?|tls|ssl|ipv|pkcs|ed|curve|hs|rs|es|css|html|vue|node|python|py|java|php|web|win|windows|ubuntu|debian|ios|android|macos|1password|recaptcha|hcaptcha)[-_]?v?(?:\d{1,3}(?:\.\d+)*|1024|2048|3072|4096|20[12]\d)?(?:[-_]?(?:id|i|d|url|gcm|cbc|ctr|hmac|sha\d{1,3}|\d{3}|le|be|h|js|lts)){0,3}$/i, // SHA-256, argon2id
  /^(?:gpt|claude|gemini|qwen|llama|deepseek|glm|kimi|grok|codex|sonnet|opus|haiku)[-_ ]?[\w.-]*$/i,
];
// Outside string quotes the same characters are code: a call or subscript, a property, a variable,
// a pattern, a list of alternatives.
const CODE = [
  /^[!.?+(]{0,3}[A-Za-z_$][\w$.?]*[([](?:$|\D|\d{1,4}[),])|\.[A-Za-z]+\(\d/,
  /^[!(]?\/[\^\\([]|\\[sSdDwWb](?![A-Za-z0-9])|\)\$?\/[a-z]*\.|^\/[a-z]*\.[a-z]|[\])]\{\d|^\?:|[\w)}\]]\|[\w(]|^\+\+/i,
  /^![A-Za-z_$][\w$]*\./,
  /^(?:process|os|self|this|req|request|res|config|cfg|env|settings|import|window|ctx|user|data|opts|options|params|args|body|form|state|props)\??\.[\w$.?]+$/,
  /^[?.!]{0,2}[A-Za-z_$]+(?:\??\.[A-Za-z_$]+)+$/,
  /^(?:pass(?:word|wd)?|pwd|token|secret|key|cookie)_?\d$/i,
];
// Fine as `password: 0ad8dba1`, but in a sentence these are a commit, an issue, a path, a range.
const IN_A_SENTENCE = [/^[0-9a-f]{7,12}$/, /^(?:[a-z][\w./-]*|PR|Issue)#\d{1,5}$/, /^[\w.-]*[\\/][\w.\\/-]*$/, /^\d+(?:[-~/]\d+)+$/];
const PLAIN_WORD = /^(?:null|none|nil|true|false|undefined|unknown|empty|blank|string|str|text|varchar|char|number|integer|bool|boolean|object|array|any|input|hidden|label|placeholder|value|example|sample|default|required|optional|missing|invalid|incorrect|wrong|expired|changed?|updated?|reset|saved|stored|hashed|encrypted|masked|redacted|enter|please|must|should|same|both|only|this|that|here|there|with|from|when|then|error|failed|login|user|username|email|admin panel|n\/a|tbd|todo|async|await|return|function|const|bcrypt|scrypt|base|random|uuid|httponly|secure|enabled|disabled)$/i;
const FUNCTION_WORD = /\b(?:the|an?|is|are|be|to|of|in|on|at|for|with|and|or|not|must|should|can|will|your|my|it|if|when|please|enter|at least|minimum|than)\b/i;
const UNIT = /^\s?(?:位|个|次|条|秒|分|小时|天|元|万|千|亿|字|倍|人|年|月|日|号|行|%|[.,]\d|(?:ms|s|k|m|x|sec\w*|min\w*|hours?|days?|chars?|characters?|digits?|bits?|bytes?|tokens?|times?)\b)/i;
const METHOD = /^["'`]?\s?(?:加密|哈希|处理|存储|编码|实现|算法|签名|哈|hash|encrypt|encod)/i;
const CLAUSE_END = /^["'`”’」』）)\]】*_]{0,3}[ \t]*(?:$|[\r\n，。；…]|<\/)/;

const isOrdinary = (s) => [ORDINARY, CODE, IN_A_SENTENCE].some((list) => list.some((re) => re.test(s)));
const isDigits = (s) => /^\d+$/.test(s);
const mark = /[^A-Za-z0-9\s_.\\/-]/;

/** Made up of so many kinds of characters that it is hardly a word, a name or a number. */
export function isStrong(value) {
  return value.length >= 8 && /\d/.test(value) && /[A-Za-z]/.test(value)
    && (mark.test(value) || (/\d.*\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value)));
}

/** A few plain words in a row, none of which holds a sentence together. */
export const isPassphrase = (s) => /^[a-z]+(?:[ -][a-z]+){3,23}$/.test(s) && !FUNCTION_WORD.test(s);

/* ---------- reading one value ---------- */

const START = /[A-Za-z0-9!#$%&+./?@^{<~]/g;
const RUN = /[!-~]{1,256}/y;
const CUT = /["'`]|<\/|\\[nrt](?![A-Za-z])|[)\]}]+[,;]|[,;&|](?=["']?[\w-]{1,40}["']?\s?[:=])/;

/** The value starting at `at`, whose opening quote (if any) stands right before it. */
function readValue(text, at, label) {
  if (label.pattern) {
    label.pattern.lastIndex = at;
    const m = label.pattern.exec(text);
    return m && { value: m[0].trim(), raw: m[0], start: at, end: at + m[0].length, quote: '' };
  }
  const quote = text[at - 1];
  const close = QUOTES[quote];
  if (close) {
    const span = text.slice(at, at + LONGEST);
    let end = span.indexOf(close);
    if (quote === '"' && text[at - 2] !== '\\') while (end > 0 && span[end - 1] === '\\') end = span.indexOf(close, end + 1);
    const line = span.indexOf('\n');
    if (end > 0 && (line < 0 || end < line)) {
      if (span[end - 1] === '\\') end -= 1;
      const raw = span.slice(0, end);
      // Brackets hold a value only when it is all they hold: （DemoPass）, not (default: DemoPass).
      if ('"\'`“‘「『'.includes(quote) || !/\s/.test(raw)) return { value: raw.trim(), raw, start: at, end: at + end, quote };
    }
  }
  RUN.lastIndex = at;
  let raw = RUN.exec(text)?.[0];
  if (!raw) return null;
  const cut = raw.search(CUT);
  if (cut === 0) return null;
  if (cut > 0) raw = raw.slice(0, cut);
  let end = raw.length;
  while (end && '.,;:!?)]}>*_\\'.includes(raw[end - 1])) end -= 1;
  const value = raw.slice(0, end);
  return { value, raw, start: at, end: at + end, quote: '' };
}

/** Whether `v` can be the value of `label`, tied to it by `link`: set, said or near. */
function isValue(v, link, label, { gap, bare, after }) {
  const { value, raw, quote } = v;
  if (label.pattern) return link !== 'near';
  if (!gap && !quote && /^[^A-Za-z0-9]/.test(value)) return false; // user:password@host
  if (link === 'near' && label.kind !== 'password' && bare.length > 6) return false;
  if (value.length < 4 || ORDINARY.some((re) => re.test(value))) return false;
  const literal = quote === '"' || quote === "'";
  if (!literal && CODE.some((re) => re.test(raw) || re.test(value))) return false;
  if (!literal && gap === '(' && !isStrong(value)) return false; // an argument: setPassword(next)
  const digit = /\d/.test(value);
  if (!digit && LABEL_WORD.test(value) && !mark.test(value)) return false;
  if (/[^\x20-\x7e]/.test(value)) return false;
  if (link === 'near') return !/\s/.test(value) && isStrong(value) && !IN_A_SENTENCE.some((re) => re.test(value));
  const how = link === 'set' ? 0 : 1;
  if (isDigits(value)) return value.length >= label.digits[how] && !UNIT.test(after);
  if (isPassphrase(value)) return label.words;
  if (/\s/.test(value)) return label.kind === 'password' && literal && !how && digit && !FUNCTION_WORD.test(value);
  if (value.length < label.least[how]) return false;
  if (!digit && !mark.test(value)) { // letters only
    if (label.form?.test(value)) return true;
    if (!label.words || PLAIN_WORD.test(value) || /[\\/]/.test(value)) return false;
    if (how) return Boolean(quote) && PLAIN_SAY.test(bare);
    if (literal) return label.kind === 'password';
    return CLAUSE_END.test(after) && !/\s=/.test(gap); // `password = next` is code
  }
  if (!/[A-Za-z]/.test(value)) return !how && mark.test(value);
  if (!how) return true;
  if (!digit && !/[!@#$%^&*+=?~]/.test(value)) return false;
  if ((IN_A_SENTENCE.some((re) => re.test(value)) && (bare || !/^\w{10,}$/.test(value))) || METHOD.test(after)) return false;
  // "password field2 …": a word with a number behind it is a name unless the clause ends there.
  return Boolean(bare) || Boolean(quote) || !/^[a-z]+\d$/.test(value) || CLAUSE_END.test(after);
}

function linkOf(gap, bare, quote, flag) {
  if (ASSIGN.test(bare) || ENTRY.test(bare) || (bare === '>' && gap === '>') || (flag && !bare && gap)) return 'set';
  if (!/[^"'`”’」』）)\]】*_\\\s]/.test(bare) || SAY.test(bare)) return 'said';
  if (quote && bare.length <= 12 && !/[,，、]$/.test(bare)) return 'said';
  return (bare.length <= 16 || (quote && bare.length <= 40)) && !PLACE.test(bare) ? 'near' : null;
}

function withoutOpeners(gap) {
  let end = gap.length;
  while (end && OPENERS.includes(gap[end - 1])) end -= 1;
  return gap.slice(0, end);
}

/** The values that belong to a label ending at `from`: several when an account comes along. */
function valuesAfter(text, from, label, { shortLine, flag }) {
  const window = text.slice(from, from + LOOK);
  const found = [];
  let next = 0;
  let last = null; // the token before, when it was tied to the label
  for (let tries = 0; tries < 10; tries++) {
    START.lastIndex = next;
    const m = START.exec(window);
    if (!m) break;
    const gap = window.slice(0, m.index).replace(SCHEME, '');
    const at = from + m.index;
    const v = readValue(text, at, label);
    if (!v || !v.value) { next = m.index + 1; continue; }
    const after = text.slice(v.end, v.end + 24);
    if ((NEUTRAL_KEY.test(v.value) && /^["'`]?\s{0,2}[:：=]/.test(after)) || SCHEME_WORD.test(v.value)) { next = v.end - from; continue; }
    const quote = v.quote || (QUOTES[window[m.index - 1]] ? window[m.index - 1] : '');
    const bare = withoutOpeners(gap);
    let link = null;
    const line = gap.includes('\n') && !ENTRY.test(bare) ? NEXT_LINE.exec(gap) : null;
    if (line) {
      if ((!line[1] && !shortLine) || !CLAUSE_END.test(after)) break;
      link = 'said';
    } else if (last && BESIDE.test(window.slice(last.end - from, m.index))) link = 'said';
    else if (!ENTRY.test(bare) && !ASSIGN.test(bare) && SENTENCE_END.test(gap)) break;
    else link = TOPIC.test(bare) ? null : linkOf(gap, bare, quote, flag);
    if (label.assigned && link !== 'set' && !last) link = null;
    // Whatever follows the next key belongs to that one.
    if (link !== 'set' && !v.quote && NEXT_KEY.test(v.raw) && (!v.raw.endsWith('=') || /^["'`]/.test(after))) break;
    const good = link && isValue(v, link, label, { gap, bare, after });
    if (good) found.push(v);
    else if (found.length || !link) { if (found.length || bare.length > 40) break; }
    if (!good && /^["'`]?\s{0,2}[:=]/.test(after) && (link === 'set' || /[,;:=，；：{}"'`]/.test(gap))) break;
    if (good || (link && link !== 'near' && /[@\d_-]/.test(v.value))) last = v; else last = null;
    if (!good && link === 'set' && label.assigned) break;
    next = Math.max(v.end - from, m.index + v.raw.length);
    if (found.length >= 4 || next >= window.length) break;
  }
  return found;
}

/** A value of several words fills the rest of its line: a passphrase, or whatever stands behind 口令. */
function wordsAfter(text, from, label) {
  const m = /^["'`”*]{0,3}\s?[:：=]\s?([^\s"'`][^\n]{1,200})/.exec(text.slice(from, from + LONGEST));
  if (!m) return [];
  const value = m[1].trim();
  const said = label.phrase && value.length <= 24 && !PLAIN_WORD.test(value)
    && !/^(?:无|见|请|同|如|已|待|暂|需|不|必填|可选|为空|[<$[{【])/.test(value);
  if (!said && !isPassphrase(value)) return [];
  const start = from + m[0].length - m[1].length;
  return [{ value, start, end: start + value.length }];
}

const TIED_BEFORE = /(?:是|作为|当作?|做|为|[（(]|\b(?:as|is))\s{0,2}(?:[\w\u4e00-\u9fff ]{1,12}的)?(?:(?:the|my|your|this|new|old|我|你|他|新|旧|登录|账号|默认|后台|管理员)\s{0,2}){0,3}$/i;

/** "用 X 作为密码", "X（密码）": the value stands before its label. */
function valueBefore(text, from) {
  const before = text.slice(Math.max(0, from - 24), from);
  const tie = TIED_BEFORE.exec(before);
  if (!tie) return null;
  let end = from - before.length + tie.index;
  while (end && ' "\'`)]'.includes(text[end - 1])) end -= 1;
  let start = end;
  while (start && end - start < 64 && /[!-~]/.test(text[start - 1])) start -= 1;
  while (start < end && '"\'`(['.includes(text[start])) start += 1;
  const value = text.slice(start, end);
  return isStrong(value) && !isOrdinary(value) ? { value, start, end } : null;
}

/** Pieces of "name:password" and "name / password" that are values themselves. */
const pieces = (value) => (/[:/,]/.test(value) ? value.split(/[:/,]/).filter((s) => s !== value && isStrong(s)) : []);

function* labelled(text) {
  LABEL.lastIndex = 0;
  let from = 0;
  for (let m; (m = LABEL.exec(text));) {
    const label = LABELS[m.slice(1).findIndex(Boolean)];
    const start = m.index;
    let end = LABEL.lastIndex;
    let head = start;
    if (/^[a-z]/i.test(m[0])) {
      while (head > from && start - head < 48 && /[\w-]/.test(text[head - 1])) head -= 1;
      let stop = end;
      while (stop - end < 24 && stop < text.length && /[\w-]/.test(text[stop])) stop += 1;
      const prefix = text.slice(head, start);
      if (!TAIL.test(text.slice(end, stop)) || (label.kind === 'key' && (/^s/i.test(text.slice(end, stop)) || COUNTER.test(prefix)))
        || (WHOLE_WORD.test(m[0]) && /[a-z]$/i.test(prefix) && !COMPOUND.test(prefix) && !/^[A-Z][a-z]/.test(m[0]))) { LABEL.lastIndex = Math.max(end, stop); continue; }
      end = stop;
    }
    const lead = text.slice(Math.max(from, head - 13), head);
    const shortLine = lead.length < 13 || lead.includes('\n');
    const values = valuesAfter(text, end, label, { shortLine, flag: /(?:^|\s)--$/.test(text.slice(Math.max(0, head - 1), head + 2)) });
    if (label.words && !values.length) values.push(...wordsAfter(text, end, label));
    const before = label.assigned || label.pattern || values.length ? null : valueBefore(text, head);
    if (before) yield { ...before, kind: label.kind };
    for (const v of values) yield { start: v.start, end: v.end, value: v.value, kind: label.kind, parts: pieces(v.value) };
    from = values.length ? values.at(-1).end : end;
    LABEL.lastIndex = from;
  }
}

/* ---------- tables: the label is the head of a column ---------- */

const CELL_LABEL = new RegExp(`^(?:[\\w -]{0,16}|[\\u4e00-\\u9fff]{0,6})(?:${LABELS.filter((l) => l.kind !== 'header').map((l) => l.names).join('|')})$`, 'i');
const cellsOf = (line, by) => line.split(by).map((s) => s.trim().replace(/^["'`*]+|["'`*]+$/g, ''));
const DIVIDER = /^[\s|:-]+$/;

function* columns(text) {
  let head = null; // { by, width, at: [column] }
  for (let start = 0; start <= text.length;) {
    let end = text.indexOf('\n', start);
    if (end < 0) end = text.length;
    const line = end - start <= 2000 ? text.slice(start, end) : '';
    const by = head?.by || ['|', '\t', ',', '，'].find((c) => line.includes(c));
    const cells = by && line.includes(by) ? cellsOf(line, by) : [];
    if (head && cells.length === head.width) {
      if (!DIVIDER.test(line)) {
        let from = start;
        for (const [i, cell] of cells.entries()) {
          const at = cell ? text.indexOf(cell, from) : from;
          if (head.at.includes(i) && isCell(cell)) yield { start: at, end: at + cell.length, value: cell, kind: head.kinds[i], parts: [] };
          from = at + cell.length;
        }
      }
    } else {
      head = null;
      const at = line.length <= 400 ? cells.flatMap((c, i) => (c.length <= 24 && CELL_LABEL.test(c) ? [i] : [])) : [];
      if (at.length && cells.length > 1) head = { by, width: cells.length, at, kinds: cells.map((c) => (at.length ? kindOf(c) : null)) };
    }
    start = end + 1;
  }
}

function kindOf(cell) {
  LABEL.lastIndex = 0;
  const m = LABEL.exec(cell);
  return m ? LABELS[m.slice(1).findIndex(Boolean)].kind : null;
}

const isCell = (s) => s.length >= 4 && s.length <= 128 && !/[^\x21-\x7e]/.test(s) && /\d/.test(s)
  && (isDigits(s) ? s.length >= 6 : /[A-Za-z]/.test(s) && s.length >= 6)
  && !isOrdinary(s);

/* ---------- the list ---------- */

function* shape(re, text, group = 0) {
  for (const m of text.matchAll(re)) {
    const start = m.index + (group ? m[0].lastIndexOf(m[group]) : 0);
    yield { start, end: start + m[group].length, value: m[group] };
  }
}
const real = (value) => value.length >= 4 && ![...ORDINARY, ...CODE].some((re) => re.test(value)) && (/\d/.test(value) || !LABEL_WORD.test(value));

// `hide`: the value alone, or the line it stands in, where a name, an address or an account is next to it.
// `spread`: the value is looked for in everything else that is read together with this text.
const DETECTORS = [
  { kind: 'private-key', hide: 'value', find: (text) => shape(PRIVATE_KEY, text) },
  { kind: 'token', hide: 'value', check: (value) => !/(.)\1{7,}$/.test(value), find: (text) => shape(TOKEN, text) }, // not sk-xxxxxxxx
  { kind: 'password-hash', hide: 'value', find: (text) => shape(PASSWORD_HASH, text) },
  { kind: 'password', hide: 'line', spread: true, find: labelled },
  { kind: 'password', hide: 'line', spread: true, find: columns },
  { kind: 'password', hide: 'value', spread: true, check: real, // scheme://name:password@host
    find: (text) => shape(/\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@]{0,64}:([^\s/@]{1,128})@/gi, text, 1) },
  { kind: 'password', hide: 'line', spread: true, check: real,
    find: (text) => shape(/\bsshpass\s{1,4}-p\s{0,4}["']?([^\s"']{4,128})/g, text, 1) },
  { kind: 'password', hide: 'line', spread: true, check: real,
    find: (text) => shape(/\bcurl\s[^\n]{0,200}?\s(?:-u|--user)\s{1,4}["']?[^\s"':]{1,64}:([^\s"']{4,128})/g, text, 1) },
  { kind: 'id-card', hide: 'line', spread: true, check: isIdCard,
    find: (text) => shape(/(?<!\d|\d\.)[1-9]\d{5}[ -]?(?:18|19|20)\d{6}[ -]?\d{3}[\dXx](?!\d)/g, text) },
  { kind: 'bank-card', hide: 'line', spread: true, check: isBankCard,
    find: (text) => shape(/(?<!\d|\d[.-])(?:\d{15,19}|\d{4}(?:[ -]\d{4}){3}(?:[ -]?\d{1,3})?|\d{4}[ -]\d{6}[ -]\d{5})(?!\d|[.-]\d)/g, text) },
];

/** Everything secret in `text`: `{ start, end, value, kind, hide, spread, parts }`, in the order of the text. */
export function findSecrets(text) {
  const found = [];
  for (const { kind, hide, spread = false, check, find } of DETECTORS) {
    for (const hit of find(text)) {
      if (!check || check(hit.value)) found.push({ kind, hide, spread, parts: [], ...hit });
    }
  }
  return found.sort((a, b) => a.start - b.start || b.end - a.end);
}

/** Replaces the values themselves and leaves the words around them. */
export function redactSecrets(input, sign = '[REDACTED]') {
  const text = String(input || '');
  let out = '';
  let from = 0;
  for (const { start, end } of findSecrets(text)) {
    if (end <= from) continue;
    if (start >= from) out += text.slice(from, start) + sign;
    from = end;
  }
  return out + text.slice(from);
}
