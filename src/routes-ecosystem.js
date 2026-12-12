// HTTP routes for Unified Devices, Extensions/Skills/MCP Discovery, Doctor Self-Healing,
// Local Usage Analytics Ledger, and Browser Native Control Console.
import { runDoctor } from './doctor.js';
import {
  activateBrowserTab, captureBrowserScreenshot, closeBrowserTab, historyNavBrowserTab,
  listBrowserTabs, navigateBrowserTab, newBrowserTab,
} from './browser-control.js';
import { HttpError, readBody, sendJson } from './http.js';

export const ECOSYSTEM_PATH = /^\/api\/(devices|extensions|doctor|usage\/analytics|browser\/control)(\/|$)/;

export function createEcosystemRoutes({
  cfg, devices, extensions, usageLedger, projects, runtimeList, notifications, machines, browser, uploads, clis = null,
}) {
  async function api(req, res, url, method) {
    const path = url.pathname;

    if (path === '/api/devices' && method === 'GET') {
      return sendJson(res, 200, await devices.snapshot());
    }
    if (path === '/api/devices/watchers' && method === 'POST') {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, { watcher: await devices.setWatcher(body.host, body) });
      } catch (err) { throw new HttpError(err.status || 400, err.message); }
    }

    if (path === '/api/extensions' && method === 'GET') {
      return sendJson(res, 200, await extensions.discover());
    }
    if (path === '/api/extensions/toggle' && method === 'PUT') {
      const body = await readBody(req);
      try {
        return sendJson(res, 200, await extensions.setEnabled(body.id, Boolean(body.enabled)));
      } catch (err) { throw new HttpError(err.status || 400, err.message); }
    }

    if (path === '/api/doctor' && method === 'GET') {
      return sendJson(res, 200, await runDoctor({ cfg, runtimeList, notifications, machines, browser, clis }));
    }

    if (path === '/api/usage/analytics' && method === 'GET') {
      const days = Number(url.searchParams.get('days')) || 30;
      return sendJson(res, 200, { analytics: usageLedger.summarize({ days, projects }) });
    }

    if (path.startsWith('/api/browser/control')) {
      if (!browser) throw new HttpError(404, '浏览器功能未启用');
      if (browser.snapshot().state !== 'ready') throw new HttpError(409, '浏览器尚未启动');
      try {
        if (path === '/api/browser/control/tabs' && method === 'GET') {
          const tabs = await listBrowserTabs();
          return sendJson(res, 200, { tabs: tabs.map(({ ws, ...rest }) => rest) });
        }
        if (method !== 'POST') throw new HttpError(405, '不支持的请求方法');
        const body = await readBody(req);
        if (path === '/api/browser/control/navigate') return sendJson(res, 200, await navigateBrowserTab(body.tabId, body.url));
        if (path === '/api/browser/control/nav') return sendJson(res, 200, await historyNavBrowserTab(body.tabId, body.action));
        if (path === '/api/browser/control/activate') return sendJson(res, 200, await activateBrowserTab(body.tabId));
        if (path === '/api/browser/control/new') return sendJson(res, 200, await newBrowserTab(body.url));
        if (path === '/api/browser/control/close') return sendJson(res, 200, await closeBrowserTab(body.tabId));
        if (path === '/api/browser/control/screenshot') return sendJson(res, 200, await captureBrowserScreenshot(body.tabId, uploads));
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(err.status || 502, err.message);
      }
    }

    throw new HttpError(404, '接口不存在');
  }

  return { api };
}
