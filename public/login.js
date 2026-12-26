// The login page: the key, then (when two-step login is on) a code from the authenticator app.
const $ = (id) => document.getElementById(id);
let codeStep = false;
let recovery = false;

function setStep(next) {
  codeStep = next;
  recovery = false;
  $('login-key-step').hidden = next;
  $('login-code-step').hidden = !next;
  $('login-code').value = '';
  setCodeKind();
}

function setCodeKind() {
  const input = $('login-code');
  input.inputMode = recovery ? 'text' : 'numeric';
  input.autocomplete = recovery ? 'off' : 'one-time-code';
  input.maxLength = recovery ? 24 : 7;
  $('login-hint').textContent = !codeStep ? '请输入登录密钥继续。' : `密钥正确。再输入${recovery ? '一个没用过的恢复码' : '验证器里的 6 位数字'}。`;
  $('login-code-label').textContent = recovery ? '恢复码' : '验证码';
  $('login-code-kind').textContent = recovery ? '改用验证器' : '手机不在身边？用恢复码';
}

function waitText(sec) {
  if (sec < 60) return `请 ${sec} 秒后再试`;
  return sec < 90 * 60 ? `请 ${Math.ceil(sec / 60)} 分钟后再试` : `请 ${Math.ceil(sec / 3600)} 小时后再试`;
}

const fail = (message) => { $('login-error').textContent = message; $('login-error').hidden = !message; };

let over = null;

/**
 * A login that ran out while a dialog was open: everything outside that dialog is out of reach,
 * the login page too, so it goes in a dialog of its own on top. The one below keeps what was
 * typed in it and is there again after signing in.
 */
export function raiseLogin(view) {
  if (over || !document.querySelector('dialog[open]')) return;
  over = document.createElement('dialog');
  over.className = 'login-over';
  over.setAttribute('aria-label', '登录');
  over.addEventListener('cancel', (e) => e.preventDefault());
  view.before(over);
  over.append(view);
  over.showModal();
}

export function lowerLogin(view) {
  if (!over) return;
  over.before(view);
  over.remove();
  over = null;
}

/** Back to an empty key field, whenever the page asks to sign in. */
export function resetLogin() {
  $('password').value = '';
  fail('');
  setStep(false);
  $('password').focus();
}

export function initLogin({ api, onSignedIn }) {
  const submit = $('login-submit');
  $('login-code-kind').addEventListener('click', () => {
    recovery = !recovery;
    setCodeKind();
    $('login-code').value = '';
    $('login-code').focus();
  });
  $('login-code').addEventListener('input', () => {
    if (!recovery && /^\d{6}$/.test($('login-code').value) && !submit.disabled) $('login-form').requestSubmit();
  });
  $('login-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const password = $('password').value;
    const code = $('login-code').value.trim();
    if (!password) { fail('请输入登录密钥'); return; }
    if (codeStep && !code) { fail(recovery ? '请输入恢复码' : '请输入验证码'); return; }
    fail('');
    submit.disabled = true;
    submit.textContent = '登录中…';
    try {
      await api('/api/login', { method: 'POST', body: { password, ...(codeStep ? { code } : {}) } });
      await onSignedIn();
    } catch (err) {
      if (err.data?.needCode && !codeStep) {
        setStep(true);
      } else {
        const wait = err.data?.retryAfterSec;
        fail(err.status === 429 && wait ? `尝试次数过多，${waitText(wait)}` : err.message);
      }
      const input = $(codeStep ? 'login-code' : 'password');
      input.focus();
      input.select();
    } finally {
      submit.disabled = false;
      submit.textContent = '登录';
    }
  });
}
