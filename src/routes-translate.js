// POST /api/translate (发送前翻译) and DELETE /api/translate/:id to cancel one. The page says
// which account, model and effort to use, as they were when 发送 was pressed; nothing is ever
// swapped for something else.
import { HttpError, readBody, sendJson } from './http.js';
import { callTarget } from './one-shot.js';
import { langOf } from './translate-meta.js';

export const TRANSLATE_PATH = /^\/api\/translate(?:\/([A-Za-z0-9-]{8,64}))?$/;
const MAX_TEXT = 20000;
const RESELECT = '请在“翻译设置”里重新选择';

/** `accounts`: what one-shot.js needs to find an account and its model (callTarget). */
export function createTranslateRoutes({ translator, accounts }) {
  async function translate(req, res) {
    const body = await readBody(req);
    const requestId = /^[A-Za-z0-9-]{8,64}$/.test(body.requestId) ? body.requestId : null;
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!requestId || !text) throw new HttpError(400, '翻译请求不完整');
    if (text.length > MAX_TEXT) throw new HttpError(400, `消息过长（最多 ${MAX_TEXT} 字）`);
    if (!langOf(body.lang)) throw new HttpError(400, '不支持这个目标语言');
    let target;
    try {
      target = callTarget({ runtime: body.runtime, model: body.model, effort: typeof body.effort === 'string' && body.effort ? body.effort : null }, accounts);
    } catch (err) {
      throw new HttpError(409, err.gone ? `翻译用的账号不可用，${RESELECT}` : `${err.message || '翻译服务暂不可用'}。${RESELECT}`);
    }
    try {
      const out = await translator.run({ requestId, text, lang: body.lang, ...target });
      return sendJson(res, 200, { text: out });
    } catch (err) {
      throw new HttpError(err.status || 422, err.message);
    }
  }

  return {
    api(req, res, path, method) {
      const id = TRANSLATE_PATH.exec(path)?.[1];
      if (!id && method === 'POST') return translate(req, res);
      if (id && method === 'DELETE') return sendJson(res, 200, { ok: translator.cancel(id) });
      throw new HttpError(405, '不支持的请求方法');
    },
  };
}
