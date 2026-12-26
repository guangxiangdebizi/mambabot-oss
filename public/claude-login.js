// Signs in again to a Claude account, on the server or on another computer: the CLI there runs its own
// login (src/claude-login.js), the owner agrees on Claude's page and pastes back the code it shows.
import { createCodeLogin } from './code-login.js';

/** `hooks`: { api, reloadModels, runtime, email, where }; `where`: the other computer's name. */
export const openClaudeLogin = createCodeLogin({
  id: 'claude-login-title', path: '/api/claude-login', status: '/api/claude-login',
  start: ({ runtime }) => ({ action: 'start', runtime }),
  texts: ({ email, where }) => ({
    title: `重新登录 Claude${where ? `（${where}）` : ''}`,
    preparing: '正在生成 Claude 登录链接…',
    first: `打开 Claude 登录，${email ? `用 ${email} ` : ''}同意授权。现在的登录在这期间照常可用。`,
    open: '打开 Claude 登录',
    second: '同意之后页面会显示一串授权码，整串复制（中间带 #），粘贴到这里。',
    placeholder: '粘贴授权码',
    submit: '确认登录',
    done: (view) => view.message || '已重新登录。',
  }),
});
