import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PING, STREAM_HEADERS } from '../src/events.js';
import { createPanelRoutes } from '../src/routes-panels.js';
import { createTakeoverRoutes } from '../src/routes-takeover.js';

for (const path of ['/api/takeover/events', '/api/browser/events']) {
  test(path + ': twelve tabs, one change, a dropped tab, reconnect and teardown', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval'] });
    const hub = new EventEmitter();
    let reads = 0;
    let state = 'before';
    hub.list = () => { reads += 1; return [state]; };
    hub.snapshot = () => { reads += 1; return { state }; };
    const takeover = path.includes('takeover');
    const open = takeover
      ? createTakeoverRoutes({ hub }).api
      : createPanelRoutes({ browser: hub }).browserApi;
    const tab = async () => {
      const res = Object.assign(new EventEmitter(), {
        frames: [],
        writeHead(code, headers) { assert.equal(code, 200); assert.deepEqual(headers, STREAM_HEADERS); },
        write(frame) { this.frames.push(frame); },
      });
      await open({}, res, takeover ? { pathname: path } : path, 'GET');
      return res;
    };
    const frame = (s) => 'data: ' + JSON.stringify(takeover ? { items: [s] } : { state: s }) + '\n\n';
    const tabs = await Promise.all(Array.from({ length: 12 }, tab));
    assert.equal(hub.listenerCount('change'), 1);
    reads = 0;
    state = 'after';
    hub.emit('change');
    assert.equal(reads, 1);
    t.mock.timers.tick(15000);
    for (const res of tabs) assert.deepEqual(res.frames, [frame('before'), frame('after'), PING]);
    tabs[0].emit('close');
    tabs[1].emit('error', new Error('lost'));
    tabs[2].write = () => { throw new Error('closed'); };
    hub.emit('change');
    assert.deepEqual(tabs.map((r) => r.frames.length), [3, 3, 3, ...Array(9).fill(4)]);
    for (const r of tabs.slice(3)) r.emit('close');
    assert.equal(hub.listenerCount('change'), 0);
    const again = await tab();
    assert.deepEqual(again.frames, [frame('after')]);
    assert.equal(hub.listenerCount('change'), 1);
    again.emit('close');
    assert.equal(hub.listenerCount('change'), 0);
  });
}
