// The browser panel's own way to the browser (src/browser-control.js), against a stand-in for its debugging port.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { captureBrowserScreenshot } from '../src/browser-control.js';
import { UploadStore } from '../src/uploads.js';
import { FrameParser, acceptUpgrade, encodeFrame } from '../src/ws.js';
import { makeDirs } from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

test('a screenshot of the browser becomes an upload: the picture itself, under its name and type', async (t) => {
  const dirs = await makeDirs();
  const cdp = http.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => { cdp.once('listening', r); });
  cdp.on('upgrade', (req, socket) => {
    acceptUpgrade(req, socket);
    const frames = new FrameParser((_opcode, body) => {
      const { id, method } = JSON.parse(body);
      socket.write(encodeFrame(Buffer.from(JSON.stringify({ id, result: method === 'Page.captureScreenshot' ? { data: PNG.toString('base64') } : {} })), 1));
    });
    socket.on('data', (d) => frames.push(d)).on('error', () => {});
  });
  const real = globalThis.fetch;
  globalThis.fetch = async () => Response.json([{ type: 'page', id: 'T1', title: '路线图', url: 'https://example.com/', webSocketDebuggerUrl: `ws://127.0.0.1:${cdp.address().port}/devtools/page/T1` }]);
  t.after(async () => { globalThis.fetch = real; cdp.closeAllConnections(); cdp.close(); await dirs.cleanup(); });

  const uploads = new UploadStore({ dataDir: dirs.dataDir, claudeCwd: dirs.claudeCwd });
  await uploads.load();
  const { upload, tab } = await captureBrowserScreenshot('T1', uploads);
  assert.match(upload.name, /^browser-[\d-]+\.png$/);
  assert.deepEqual([upload.type, upload.size, upload.image, tab.title], ['image/png', PNG.length, true, '路线图']);
  assert.deepEqual(await readFile(uploads.get(upload.id).path), PNG);
});
