#!/usr/bin/env node
// 设备监控 › 线路, and a reply that waits for a computer that just dropped, on two phones and a desktop.
//   node scripts/e2e-lines.mjs [folder for screenshots]   (PLAYWRIGHT_PATH, CHROME_BIN as for e2e-geometry.mjs)
import path from 'node:path';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { client, makeDirs, startApp, until } from '../test/helpers.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_PATH || 'playwright');
const SHOTS = process.argv[2] || '';
const SCREENS = {
  'phone-360': { viewport: { width: 360, height: 780 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
  'phone-390': { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2, colorScheme: 'dark' },
  desktop: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 },
};
const HOUR = 3600 * 1000;

/** Three computers and a standby: steady (over two lines), down now, coming and going, not looked at yet. */
async function seed(dirs) {
  const now = Date.now();
  await mkdir(dirs.dataDir, { recursive: true });
  await mkdir(dirs.configDir, { recursive: true });
  await writeFile(path.join(dirs.dataDir, 'remote-runtimes.json'), JSON.stringify({ hosts: [{ host: 'desk', name: '书房台式机', tools: [] }, { host: 'laptop', name: '笔记本', tools: [] }] }));
  await writeFile(path.join(dirs.configDir, 'link-watch.json'), JSON.stringify([
    { id: 'office', name: '办公室电脑', ssh: 'office' },
    { id: 'office-standby', name: '办公室电脑（经笔记本）', via: 'laptop', host: '100.64.0.9', port: 22, backup: true, everySec: 300 },
  ]));
  const timeout = { up: false, stage: 'timeout', detail: 'SSH 连接超时' };
  const past = [];
  past.push({ id: 'laptop', from: now - 60 * HOUR, to: now - 0.2 * HOUR, up: true });
  let t = now - 50 * HOUR;
  while (t < now - 0.5 * HOUR) {
    past.push({ id: 'office', from: t, to: t + 0.09 * HOUR, up: true }, { id: 'office', from: t + 0.09 * HOUR, to: t + 0.166 * HOUR, ...timeout });
    t += 0.166 * HOUR;
  }
  await writeFile(path.join(dirs.dataDir, 'link-lines.jsonl'), past.map((s) => `${JSON.stringify(s)}\n`).join(''));
  await writeFile(path.join(dirs.dataDir, 'link-lines.json'), JSON.stringify({
    open: [
      { id: 'desk', from: now - 160 * HOUR, to: now, up: true },
      { id: 'laptop', from: now - 0.2 * HOUR, to: now, up: false, stage: 'refused', detail: 'SSH 连接被拒绝' },
      { id: 'office', from: t, to: now, up: true },
    ],
    alerts: { office: { alert: 'flaky', downAlertAt: 0 } },
  }));
}

let failed = 0;
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined, args: process.getuid?.() === 0 ? ['--no-sandbox'] : [] });

async function onScreen(name, screen) {
  const dirs = await makeDirs();
  await seed(dirs);
  const ssh = path.join(dirs.root, 'ssh_config');
  const ends = [1, 2].map(() => createServer((s) => { s.on('error', () => {}); s.end('SSH-2.0-test\r\n'); }).listen(0, '127.0.0.1'));
  await Promise.all(ends.map((s) => once(s, 'listening')));
  await writeFile(ssh, `Host desk\n  HostName 127.0.0.1\n  ProxyCommand /opt/link-path.py ${ends.map((s) => s.address().port).join(' ')}\n`);
  const ctx = await startApp(dirs, { sshConfigPath: ssh, remoteSshPrefixArgs: ['-F', ssh] });
  const { linkWatch } = ctx.app;
  await linkWatch.look(linkWatch.lines().find((l) => l.id === 'desk'));
  const c = await client(ctx);
  const context = await browser.newContext(screen);
  context.setDefaultTimeout(8000);
  const [cookie, value] = c.cookie.split('=');
  await context.addCookies([{ name: cookie, value, url: ctx.origin }]);
  const check = (what, ok, got = '') => { if (!ok) failed += 1; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${what}${ok ? '' : ` (${JSON.stringify(got)})`}`); };
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const shot = async (what) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${name}-${what}.png`) }); };
  try {
    // A reply that is waiting for its computer.
    const { id } = await c.start('slow');
    await until(async () => (await c.text(id)).includes('第3行'), 'the reply');
    const run = [...ctx.app.runs.active.values()][0];
    run.child.emit('link', { state: 'down', starting: true });
    await page.goto(`${ctx.origin}/#${id}`);
    const status = page.locator('.msg-status.status-running').last();
    await status.waitFor();
    check('the reply says what it waits for', /刚断开，正在等它连回来，连上就开始/.test(await status.innerText()), await status.innerText());
    check('and can be stopped', await page.locator('#stop-btn, [aria-label*="停止"]').first().isVisible());
    await shot('waiting');
    run.child.emit('link', { state: 'up', again: false });
    await page.waitForFunction(() => !/刚断开/.test(document.body.innerText));
    check('the notice goes when the computer is back', true);
    await c.api('POST', `/api/conversations/${id}/stop`, {});

    // The panel, opened by typing the command.
    const box = page.locator('textarea').first();
    await box.click();
    await box.fill('/monitor');
    await page.keyboard.press('Enter');
    const dlg = page.locator('#monitor-dialog');
    await dlg.waitFor();
    const group = dlg.locator('.dd-group', { hasText: '线路（近 7 天）' }).first();
    await group.waitFor();
    const rows = await group.locator('.dd-row').evaluateAll((els) => els.map((r) => ({
      text: r.innerText.replace(/\s+/g, ' ').trim(), badge: r.querySelector('.dd-badge')?.innerText || '',
      cut: [...r.querySelectorAll('.dd-row-title, .dd-row-sub, .dd-badge')].some((x) => x.scrollWidth > x.clientWidth + 1 && getComputedStyle(x).display !== 'inline'),
      over: r.getBoundingClientRect().right > innerWidth + 1,
    })));
    const by = (n) => rows.find((r) => r.text.startsWith(n)) || {};
    check('four lines, and the two one of them has', rows.length === 6, rows);
    check('steady', by('书房台式机').badge === '连通' && /连通 100%.*没有断过/.test(by('书房台式机').text), by('书房台式机'));
    check('over two lines', ['主线路', '备用线路'].every((n, i) => rows[i + 1].text.startsWith(`书房台式机 · ${n}`) && rows[i + 1].badge === '连通'), rows);
    check('down now', by('笔记本').badge === '断开' && /SSH 连接被拒绝，已断 12 分钟/.test(by('笔记本').text), by('笔记本'));
    check('coming and going', by('办公室电脑 ').badge === '时断时续' && /断过 \d+ 次，最长 5 分钟 · 多为 SSH 连接超时/.test(by('办公室电脑 ').text), by('办公室电脑 '));
    check('the standby', by('办公室电脑（经笔记本）').badge === '还没检查', by('办公室电脑（经笔记本）'));
    check('nothing cut off or outside the screen', rows.every((r) => !r.cut && !r.over), rows);
    check('no sideways scrolling', await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('#monitor-body, #monitor-dialog')].every((x) => x.scrollWidth <= x.clientWidth + 1)));
    await group.scrollIntoViewIfNeeded();
    await shot('lines');
    check('no page errors', !errors.length, errors);
  } catch (err) {
    check('the run', false, String(err.message).split('\n')[0]);
    await shot('failed');
  } finally {
    await context.close();
    await ctx.app.close();
    for (const s of ends) s.close();
    await dirs.cleanup().catch(() => {}); // Windows may still hold the folder of a process that just ended
  }
}

if (SHOTS) await mkdir(SHOTS, { recursive: true });
await Promise.all(Object.entries(SCREENS).map(([name, screen]) => onScreen(name, screen)));
await browser.close();
console.log(failed ? `${failed} failed` : 'all good');
process.exit(failed ? 1 : 0);
