import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commonFrom, examine, hiddenSpans, reachOf } from '../src/secret-batch.js';
import { findSecrets } from '../src/secret-values.js';
import { readTogether, readable } from '../src/visit-text.js';

/** Every document as the texts a reader gets. */
function read(documents) {
  const result = examine(documents);
  return result.documents.map(({ cuts, secrets }, d) => documents[d].map((text, t) => readable(text, cuts[t], secrets[t])));
}

test('a value recognised in one text is hidden wherever another one quotes it', () => {
  const [, quoting] = read([
    ['密码用 `DemoPass2026`，大小写都有'],
    ['Why does DemoPass2026 fail?', 'mysql -uroot -pDemoPass2026', '第二行\nDemoPass2026 不行', 'nothing here'],
  ]);
  assert.deepEqual(quoting, ['Why does [已隐藏] fail?', 'mysql -uroot -p[已隐藏]', '第二行\n[已隐藏] 不行', 'nothing here']);
});

test('the same value is known inside JSON and in an address', () => {
  const [, quoting] = read([
    ['password: "Demo&pass/91%"'],
    ['https://example.test/x/Demo%26pass%2F91%25', 'Demo&pass/91%'],
  ]);
  assert.ok(!quoting.join().includes('pass'), quoting.join());
  const [, json] = read([['{"password":"a\\"b1-c2-d3"}'], ['typed a"b1-c2-d3 by hand']]);
  assert.equal(json[0], 'typed [已隐藏] by hand');
});

test('the end of a title that was cut off inside a value is hidden', () => {
  const [, [title]] = read([['密码：DemoPass2026'], ['帮我登录 demo-user DemoPas…']]);
  assert.equal(title, '帮我登录 demo-user [已隐藏]…');
});

test('how far a value is looked for depends on what it looks like', () => {
  const reach = { DemoPass2026: 'anywhere', 'Demo-pass-91%': 'anywhere', 'apple river stone cloud': 'anywhere',
    demo2026: 'alone', 834512: 'alone', 'letMeInNow': 'alone', '9f-31': null, 1234: null, abc1: null,
    hunter: null, production: null, 20261228: null };
  for (const [value, expected] of Object.entries(reach)) assert.equal(reachOf(value, 'password'), expected, value);
  assert.equal(reachOf('110101199003070011', 'id-card'), 'alone');
});

test('short values, plain words and dates stay where nobody calls them a password', () => {
  const ordinary = ['提取码在第 1234 行', 'the hunter is in production', '20261228 的日报', 'abc1 and abc12'];
  const [, after] = read([['提取码: 1234\npassword: "hunter"\npassword: "production"\n密码：20261228\n密码：abc1'], ordinary]);
  assert.deepEqual(after, ordinary);
});

test('a weak value counts only where it stands alone', () => {
  const [, after] = read([['密码：demo2026\n密码 834512'], ['demo2026 again', 'mydemo2026x', '订单 18345129', 'code 834512.']]);
  assert.deepEqual(after, ['[已隐藏] again', 'mydemo2026x', '订单 18345129', 'code [已隐藏].']);
});

test('a weak value that turns out to be common is left alone, a strong one never is', () => {
  const quote = (value, times) => Array.from({ length: times }, () => [`release ${value} is out`]);
  const limit = commonFrom(40);
  assert.equal(limit, 5);
  const label = (value) => [[`密码：${value}`]];
  const rare = examine([...label('version2'), ...quote('version2', limit), ...Array(30).fill(['-'])]);
  assert.equal(rare.common, 0);
  assert.equal(rare.documents[1].quotes, 1);
  const common = examine([...label('version2'), ...quote('version2', limit + 1), ...Array(30).fill(['-'])]);
  assert.equal(common.common, 1);
  assert.deepEqual(common.documents.map((d) => d.quotes).filter(Boolean), []);
  assert.deepEqual(common.documents[0].found, { password: 1 }, 'still hidden next to its label');
  const strong = examine([...label('DemoPass2026'), ...quote('DemoPass2026', 30)]);
  assert.equal(strong.documents.filter((d) => d.quotes).length, 30);
  assert.equal(commonFrom(1300), 13);
});

test('hidden stretches never overlap and a line swallows the values in it', () => {
  const text = 'a\n密码：DemoPass2026 and DemoPass2027\nb DemoPass2026';
  assert.deepEqual(hiddenSpans(text, findSecrets(text), [[text.lastIndexOf('Demo'), text.length]]), [
    [2, text.indexOf('\nb'), 'line'], [text.lastIndexOf('Demo'), text.length, 'value'],
  ]);
});

test('texts filtered before lose what a new conversation gives away', () => {
  const say = (title, text) => ({ id: title, title, leafId: 'm', messages: [{ id: 'm', role: 'user', parentId: null, parts: [{ type: 'text', text }] }] });
  const [fresh, old] = readTogether([say('One', '密码：DemoPass2026')], [{ title: 'With DemoPass2026', messages: [{ role: 'user', text: 'tried DemoPass2026' }] }]);
  assert.deepEqual(fresh, { title: 'One', messages: [{ role: 'user', text: '[敏感行已隐藏]' }] });
  assert.deepEqual(old, { title: 'With [已隐藏]', messages: [{ role: 'user', text: 'tried [已隐藏]' }] });
});

test('1,300 conversations with 6 million characters take seconds', (t) => {
  const words = '把报告里的数字核对一遍，密码页面的样式也要改。The next step is to review the token usage of build 12345 and update the docs. '.repeat(4);
  const documents = Array.from({ length: 1300 }, (_, i) => [`对话 ${i}`, ...Array.from({ length: 12 }, (_, j) =>
    `${words}${j % 5 ? '' : `\n账号 demo${i} 密码 Demo${i}Pass${j}x\n`}${i % 7 ? '' : `see Demo${i + 1}Pass0x`}`)]);
  const characters = documents.flat().reduce((n, s) => n + s.length, 0);
  assert.ok(characters > 5.5e6, String(characters));
  const start = performance.now();
  const { documents: rows } = examine(documents);
  const ms = Math.round(performance.now() - start);
  t.diagnostic(`${characters} characters: ${ms} ms`);
  assert.ok(rows[1].found.password === 3 && rows[7].quotes > 0);
  assert.ok(ms < 30000, `${ms} ms`);
});
