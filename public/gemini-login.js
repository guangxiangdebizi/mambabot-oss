// Adds an Antigravity (Google AI) account from the web page: the server runs `agy login
// --no-browser` in a new profile (src/gemini-accounts.js); the owner opens Google's sign-in,
// signs in with the account to add, and pastes back the code Google's page shows. The account
// then appears in the picker and in Settings without any restart. Opened from both places.
import { createCodeLogin } from './code-login.js';

/** `hooks`: { api, reloadModels, target }; `target`: the account to sign in to again, else one is added. */
export const openGeminiLogin = createCodeLogin({
  id: 'glogin-title', path: '/api/gemini-accounts/login', status: '/api/gemini-accounts',
  start: ({ target }) => (target ? { action: 'renew', account: target.id } : { action: 'start' }),
  texts: ({ target }) => ({
    title: target ? '重新登录 Antigravity' : '添加 Antigravity 账号',
    preparing: '正在生成 Google 登录链接…',
    first: target ? `使用 ${target.email} 重新授权。登录其他邮箱不会更新原账号。` : '打开 Google 登录，用要添加的账号登录并同意授权。',
    open: '打开 Google 登录',
    second: '登录完成后页面会显示一串授权码，复制后粘贴到这里。',
    placeholder: '粘贴授权码（或整个回调网址）',
    submit: target ? '确认授权' : '完成添加',
    done: (view) => view.message || `已添加 ${view.email || '新账号'}。在模型菜单里选它就能用。`,
  }),
});
