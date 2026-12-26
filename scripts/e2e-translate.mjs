#!/usr/bin/env node
// 发送前翻译, as the owner uses it on a phone and on a desktop: switch it on, send, follow up
// while a reply runs, edit, cancel, fail, switch chats mid-translation, switch it off.
//   node scripts/e2e-translate.mjs [screenshot dir]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { login, makeDirs, startApp } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const out = process.argv[2] || '';
if (out) await mkdir(out, { recursive: true });
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : ['--disable-gpu'] });
let failed = 0;
const ASK = '只检查 `src/app.js`，不要修改文件，请用中文回答';

async function run(label, { width, height, touch }) {
  const dirs = await makeDirs();
  const log = join(dirs.root, 'translate.log');
  await writeFile(log, '');
  process.env.FAKE_TRANSLATE_LOG = log;
  const ctx = await startApp(dirs, { durableRuns: false });
  const [name, value] = (await login(ctx.port, ctx.password)).split('=');
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}: ${what}${ok || got === '' ? '' : ` (got ${JSON.stringify(got)})`}`); };
  const errors = [];
  const calls = async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length;
  const userMessages = () => ctx.app.store.list().flatMap((c) => c.messages.filter((m) => m.role === 'user').map((m) => ({ conv: c.id, ...m })));
  let page;
  try {
    const context = await browser.newContext({ viewport: { width, height }, isMobile: touch, hasTouch: touch });
    context.setDefaultTimeout(8000);
    await context.addCookies([{ name, value, url: ctx.origin }]);
    page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    // The quota and cancel cases answer 422/409 on purpose.
    page.on('console', (m) => { if (m.type() === 'error' && !/status of (409|422|500)|ERR_CONNECTION_FAILED/.test(m.text())) errors.push(m.text()); });
    await page.goto(ctx.origin);
    const press = (sel) => (touch ? page.tap(sel) : page.click(sel));
    const pressText = (sel, text) => { const l = page.locator(sel, { hasText: text }).first(); return touch ? l.tap() : l.click(); };
    const toggle = '.w-slot-btn[data-widget-id="translate"]';
    const send = async (text) => { await page.fill('#input', text); if (touch) await page.tap('#send'); else await page.press('#input', 'Enter'); };
    // Done when the server has `n` messages and no reply running, and the page knows it. (The
    // bubble shows before the server has the message, so the page alone says too little.)
    const idle = async (n = 0) => {
      const running = () => ctx.app.store.list().some((c) => c.messages.some((m) => m.status === 'running' || m.status === 'stopping'));
      for (let i = 0; i < 150 && (userMessages().length < n || running()); i += 1) await page.waitForTimeout(50);
      await page.waitForFunction(() => document.getElementById('stop').disabled || document.getElementById('stop').hidden);
    };
    const strip = () => page.locator('#translate-strip');
    const shot = async (n) => {
      await page.waitForTimeout(350);
      if (out) await page.screenshot({ path: join(out, `${label}-${n}.png`) });
      const bad = await page.evaluate(() => {
        const inside = (n) => { const r = n.getBoundingClientRect(); return r.left >= -1 && r.right <= innerWidth + 1 && r.top >= -1 && r.bottom <= innerHeight + 1; };
        const visible = (n) => n.getClientRects().length > 0;
        const off = [...document.querySelectorAll('.composer-bar button, #translate-strip button, .tr-dialog[open], .tr-dialog[open] select, .tr-dialog[open] button, #menu-pop:not([hidden])')]
          .filter((n) => visible(n) && !inside(n)).map((n) => n.textContent || n.id || n.className);
        const flat = [...document.querySelectorAll('.composer-bar button, #translate-strip button')].filter((n) => visible(n) && (n.getBoundingClientRect().height < 24 || n.getBoundingClientRect().width < 24)).map((n) => n.textContent || n.id);
        const boxes = [...document.querySelectorAll('.composer-bar button')].filter(visible).map((n) => n.getBoundingClientRect());
        const overlap = boxes.some((a, i) => boxes.slice(i + 1).some((b) => a.right - 1 > b.left && b.right - 1 > a.left && a.bottom - 1 > b.top && b.bottom - 1 > a.top));
        // Nothing on the row may be scrolled out of sight.
        const slot = document.getElementById('composer-slot');
        const hidden = !slot.hidden && [...slot.children].some((n) => n.getBoundingClientRect().right > slot.getBoundingClientRect().right + 1);
        return { wide: document.documentElement.scrollWidth > innerWidth + 1, off, flat, overlap, hidden };
      });
      check(`${n}: nothing cut off, squashed or overlapping`, !bad.wide && !bad.off.length && !bad.flat.length && !bad.overlap && !bad.hidden, bad);
    };

    await page.waitForSelector(toggle);
    check('off by default, icon only', await page.getAttribute(toggle, 'aria-pressed') === 'false' && !(await page.textContent(toggle)).trim());
    await shot('1-off');

    await press(toggle);
    await page.waitForSelector('.tr-dialog[open]');
    check('first use explains and defaults to English', await page.inputValue('#tr-lang') === 'en' && /多一次调用/.test(await page.textContent('.tr-dialog')));
    await page.selectOption('#tr-model', 'haiku');
    await page.selectOption('#tr-effort', 'low');
    await shot('2-setup');
    await pressText('.tr-dialog button', '开启');
    await page.waitForFunction((s) => document.querySelector(s)?.getAttribute('aria-pressed') === 'true', toggle);
    check('the switch says the target language', /译为英语/.test(await page.textContent(toggle)));
    check('the chat model is untouched', (await page.evaluate(() => fetch('/api/models').then((r) => r.json()))).prefs.model === 'default');
    await shot('3-on');

    await page.setInputFiles('#file-input', { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.waitForSelector('#attach-list:not([hidden])');
    await send(ASK);
    await idle(1);
    await page.waitForSelector('.msg-user .tr-sent');
    let msgs = userMessages();
    check('one message, sent translated, original kept, attachment with it', msgs.length === 1 && msgs[0].parts[0].text === `EN: ${ASK}` && msgs[0].translation.original === ASK && msgs[0].attachments.length === 1, msgs);
    check('the bubble shows what was written', (await page.textContent('.msg-user .bubble')) === ASK);
    check('the new chat keeps the switch on', await page.getAttribute(toggle, 'aria-pressed') === 'true');
    await press('.msg-user .tr-sent-head');
    check('what was sent can be opened', (await page.textContent('.msg-user .tr-sent-text')) === `EN: ${ASK}` && await page.locator('.msg-user .tr-sent-text').isVisible());
    await shot('4-sent');
    const convA = msgs[0].conv;

    await send('第二条');
    await idle(2);
    await page.waitForFunction(() => document.querySelectorAll('.msg-user .tr-sent').length === 2);
    check('a follow-on turn is translated too', userMessages().length === 2);

    await send('slow');
    await page.waitForFunction(() => !document.getElementById('stop').disabled && !document.getElementById('stop').hidden);
    await send('顺便补一句');
    await page.waitForSelector('.followup.queued .tr-sent');
    check('a follow-up while replying shows the original and carries the translation', (await page.textContent('.followup.queued .bubble')) === '顺便补一句');
    await shot('5-followup');
    await page.fill('#input', '还在写的一句');
    await shot('5b-followup-with-draft'); // the widest the row gets: 打断并发送 beside 补充/提问
    await page.fill('#input', '');
    await press('#stop');
    await idle();

    let before = userMessages().length;
    await send('translate-slow 这条要取消');
    await page.waitForFunction(() => document.getElementById('translate-strip').textContent.includes('正在译为英语'));
    check('while translating the text stays and cannot be sent twice', await page.inputValue('#input') === 'translate-slow 这条要取消' && await page.getAttribute('#input', 'readonly') !== null && await page.isDisabled('#send'));
    await shot('6-translating');
    await pressText('#translate-strip button', '取消');
    await page.waitForFunction(() => document.getElementById('translate-strip').hidden);
    check('cancel keeps the draft and sends nothing', await page.inputValue('#input') === 'translate-slow 这条要取消' && userMessages().length === before && await page.getAttribute('#input', 'readonly') === null);

    await send('translate-quota 额度');
    await page.waitForSelector('#translate-strip.is-failed');
    check('a failure keeps the draft and offers a way on', /重试翻译/.test(await strip().textContent()) && /本次发原文/.test(await strip().textContent()) && await page.inputValue('#input') === 'translate-quota 额度');
    await shot('7-failed');
    const beforeRetry = await calls();
    await pressText('#translate-strip button', '重试翻译');
    await page.waitForSelector('#translate-strip.is-failed');
    check('重试 asks again once', await calls() === beforeRetry + 1);
    await pressText('#translate-strip button', '本次发原文');
    await page.waitForFunction(() => document.getElementById('input').value === '');
    await idle(before + 1);
    msgs = userMessages();
    check('发原文 sends it as written', msgs.length === before + 1 && msgs.at(-1).parts[0].text === 'translate-quota 额度' && !msgs.at(-1).translation, msgs.at(-1));

    // Switch chats while it is translating: it still goes to the chat it was written in.
    before = userMessages().length;
    await send('translate-delay 发给甲对话');
    await page.waitForFunction(() => !document.getElementById('translate-strip').hidden);
    if (touch) await page.tap('#top-new'); else await page.click('#new-chat');
    await page.fill('#input', '乙页面正在写的草稿');
    check('the other chat has no strip and can be typed in', await page.locator('#translate-strip').isHidden() && await page.getAttribute('#input', 'readonly') === null);
    check('a new chat starts with the switch off', await page.getAttribute(toggle, 'aria-pressed') === 'false');
    for (let i = 0; i < 60 && userMessages().length === before; i += 1) await page.waitForTimeout(100);
    msgs = userMessages();
    check('sent once, into the chat it was written in', msgs.length === before + 1 && msgs.at(-1).conv === convA && msgs.at(-1).translation?.original === 'translate-delay 发给甲对话', msgs.at(-1));
    check('the other draft is untouched', await page.inputValue('#input') === '乙页面正在写的草稿');
    await page.goto(`${ctx.origin}/#${convA}`);
    await page.waitForSelector('#messages .msg');
    await idle();
    check('and the first chat’s composer is empty again', await page.inputValue('#input') === '', await page.inputValue('#input'));

    // Back in the chat while it is still being sent from elsewhere: locked, so it goes only once.
    await page.route('**/api/conversations/*/messages', async (route) => { await new Promise((r) => setTimeout(r, 1500)); await route.continue(); });
    before = userMessages().length;
    await send('translate-delay 回来太早');
    await page.waitForFunction(() => !document.getElementById('translate-strip').hidden);
    if (touch) await page.tap('#top-new'); else await page.click('#new-chat');
    await page.waitForTimeout(1900); // translated, the message still on its way
    await page.goto(`${ctx.origin}/#${convA}`);
    await page.waitForSelector('#messages .msg');
    check('coming back mid-send: still locked', await page.locator('#translate-strip').textContent().then((t) => t.includes('正在发送')) && await page.isDisabled('#send'), await page.locator('#translate-strip').textContent());
    await idle(before + 1);
    await page.waitForFunction(() => document.getElementById('input').value === '' && document.getElementById('translate-strip').hidden);
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-user .bubble')].some((n) => n.textContent === 'translate-delay 回来太早'));
    check('and it arrives there once', userMessages().length === before + 1);
    await page.unroute('**/api/conversations/*/messages');

    // Editing a translated message starts from what was written.
    const edit = page.locator('.msg-user [data-action="edit"]').last();
    if (touch) await edit.tap(); else await edit.click();
    await page.waitForSelector('.edit-box textarea');
    check('编辑 opens the original', await page.inputValue('.edit-box textarea') === 'translate-delay 回来太早');
    before = userMessages().length;
    await page.fill('.edit-box textarea', '改过的问题');
    await pressText('.edit-box button', '发送');
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-user .bubble')].some((n) => n.textContent === '改过的问题'));
    await idle(before + 1);
    check('the edit is translated as a new branch', userMessages().at(-1).parts[0].text === 'EN: 改过的问题');

    // The answer is lost on the way once: asked again under the same id, translated once.
    let lost = false;
    await page.route('**/api/translate', async (route) => {
      if (lost) return route.continue();
      lost = true;
      await route.fetch();
      return route.abort('connectionfailed');
    });
    let calledBefore = await calls();
    before = userMessages().length;
    await send('断网一次');
    await idle(before + 1);
    check('a lost answer: one translation, one message', lost && await calls() === calledBefore + 1 && userMessages().length === before + 1, [await calls() - calledBefore, userMessages().length - before]);
    await page.unroute('**/api/translate');

    // The send itself is refused after translating: pressing again uses the finished translation.
    await page.route('**/api/conversations/*/messages', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"测试：这次没发出去"}' }));
    calledBefore = await calls();
    before = userMessages().length;
    await send('发送失败再试');
    await page.waitForFunction(() => document.getElementById('composer-error').textContent.includes('发送失败'));
    check('a failed delivery puts the original back', await page.inputValue('#input') === '发送失败再试' && userMessages().length === before);
    await page.unroute('**/api/conversations/*/messages');
    await press('#send');
    await idle(before + 1);
    check('and is not translated twice', await calls() === calledBefore + 1 && userMessages().at(-1).parts[0].text === 'EN: 发送失败再试', await calls() - calledBefore);

    calledBefore = await calls();
    before = userMessages().length;
    await page.fill('#input', '连点两下');
    await page.evaluate(() => { const b = document.getElementById('send'); b.click(); b.click(); document.getElementById('composer').requestSubmit(); });
    await idle(before + 1);
    await page.waitForTimeout(500);
    check('pressed twice: one translation, one message', await calls() === calledBefore + 1 && userMessages().length === before + 1, [await calls() - calledBefore, userMessages().length - before]);

    if (!touch) {
      await send('slow');
      await page.waitForFunction(() => !document.getElementById('stop').disabled && !document.getElementById('stop').hidden);
      await page.fill('#input', '打断并改做这个');
      await page.press('#input', 'Control+Enter');
      for (let i = 0; i < 60 && userMessages().at(-1).translation?.original !== '打断并改做这个'; i += 1) await page.waitForTimeout(100);
      check('打断并发送 translates first', userMessages().at(-1).parts[0].text === 'EN: 打断并改做这个', userMessages().at(-1));
      await idle();
    }

    if (touch && !await page.evaluate(() => document.getElementById('sidebar').getBoundingClientRect().right > 50)) await press('#menu');
    await press('#account-btn');
    await pressText('#settings-dialog button', 'AI 服务与记忆');
    await pressText('.dd-row-main', '发送前翻译');
    await page.waitForSelector('.tr-dialog[open]');
    await page.selectOption('#tr-lang', 'ja');
    await pressText('.tr-dialog button', '保存');
    await page.waitForFunction(() => [...document.querySelectorAll('.dd-row')].some((n) => n.textContent.includes('发送前翻译') && n.textContent.includes('日语')));
    await page.waitForFunction((sel) => document.querySelector(sel)?.textContent.includes('译为日语'), toggle); // the bar redraws on the next frame
    check('settings: the choice can be changed, the row and the switch say so', true);
    await shot('7b-settings');
    await page.evaluate(() => document.getElementById('settings-dialog').close());

    await press(toggle);
    await page.waitForSelector('#menu-pop:not([hidden])');
    await shot('8-menu');
    await pressText('#menu-pop .menu-item', '关闭翻译');
    await page.waitForFunction((s) => document.querySelector(s)?.getAttribute('aria-pressed') === 'false', toggle);
    const off = await calls();
    before = userMessages().length;
    await send('关掉后直接发');
    await page.waitForFunction(() => [...document.querySelectorAll('.msg-user .bubble')].some((n) => n.textContent === '关掉后直接发'));
    await idle(before + 1);
    check('switched off: no translation call, sent as written', await calls() === off && userMessages().length === before + 1 && userMessages().at(-1).parts[0].text === '关掉后直接发');
    check('no errors in the page', !errors.length, errors);
  } catch (err) {
    failed += 1;
    console.log(`FAIL ${label}: ${err.message}`, errors);
    if (out && page) await page.screenshot({ path: join(out, `${label}-error.png`) });
  } finally {
    delete process.env.FAKE_TRANSLATE_LOG;
    await browser.contexts().at(-1)?.close();
    await ctx.app.close();
    await dirs.cleanup();
  }
}

await run('phone', { width: 390, height: 844, touch: true });
await run('small-phone', { width: 360, height: 640, touch: true });
await run('desktop', { width: 1280, height: 800, touch: false });
await browser.close();
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
