// HTTP surface of a project's default browser (project-browser.js):
//   GET /api/project-browsers?host=      browsers running on a computer (empty: this server)
//   GET /api/projects/<id>/browser       the project's choice and state (?check=1 looks now)
import { HttpError, sendJson } from './http.js';

const PROJECT_RE = /^\/api\/projects\/([^/]+)\/browser$/;

export function createProjectBrowserRoutes({ browsers, projects }) {
  return async (req, res, url, method) => {
    const m = url.pathname.match(PROJECT_RE);
    if ((!m && url.pathname !== '/api/project-browsers') || method !== 'GET') return false;
    try {
      if (!m) sendJson(res, 200, { browsers: await browsers.find(url.searchParams.get('host') || null) });
      else {
        if (!projects.get(m[1])) throw new HttpError(404, '项目不存在');
        sendJson(res, 200, await browsers.view(m[1], { check: url.searchParams.get('check') === '1' }));
      }
    } catch (err) {
      throw err.status && !(err instanceof HttpError) ? new HttpError(err.status, err.message) : err;
    }
    return true;
  };
}
