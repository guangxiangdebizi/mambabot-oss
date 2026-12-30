import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findSecrets, isBankCard, isIdCard, redactSecrets } from '../src/secret-values.js';
import { visitText } from '../src/visit-text.js';

const valuesIn = (text) => findSecrets(text).flatMap((f) => [f.value, ...f.parts]);

// [text, the value a reader must not see]. All values are made up.
const SECRET = {
  'the inputs of the report': [
    ['{"email":"a@b.co","password":"Demo-pass-91%"} log in', 'Demo-pass-91%'],
    ['密码用 `DemoPass2026`，大小写都有', 'DemoPass2026'],
    ['`demo-user`：密码错误（`DemoPass2026`）', 'DemoPass2026'],
    ['张三 13800000000 a@b.co 110101199003070011 某路 1 号', '110101199003070011'],
    ['密码：DemoPass2026', 'DemoPass2026'],
  ],
  'JSON, env, YAML, code and commands': [
    ['{\\"password\\":\\"Demo2026x\\"}', 'Demo2026x'],
    ['{"password":"a\\"b1c2"}', 'a\\"b1c2'],
    ['{"name":"DB_PASSWORD","value":"Demo2026x"}', 'Demo2026x'],
    ['- name: DB_PASSWORD\n  value: Demo2026x', 'Demo2026x'],
    ['DB_PASSWORD=Demo2026', 'Demo2026'],
    ['export MYSQL_ROOT_PASSWORD="two words 9"', 'two words 9'],
    ['  password: "hunter"', 'hunter'],
    ['password: hunter2', 'hunter2'],
    ['password: correct horse battery staple', 'correct horse battery staple'],
    ["passwd = 'abc(12'", 'abc(12'],
    ["user: 'demo', pass: 'Demo2026x'", 'Demo2026x'],
    ["'password' => 'Demo2026x'", 'Demo2026x'],
    ['accessToken: "abCD12efGH34"', 'abCD12efGH34'],
    ['api_key: demo-key-0001', 'demo-key-0001'],
    ['Server=x;Uid=a;Pwd=Demo2026x;Port=1', 'Demo2026x'],
    ['login?user=a&password=Demo2026x&next=1', 'Demo2026x'],
    ['<password>Demo2026x</password>', 'Demo2026x'],
    ['postgres://app:Demo2026x@db.example:5432/x', 'Demo2026x'],
    ['mysql --password DemoX2026', 'DemoX2026'],
    ['sshpass -p "DemoX2026" ssh a@b', 'DemoX2026'],
    ['curl -s -u demo:DemoX2026 https://example.test', 'DemoX2026'],
    ['http://demo:Zx12cv34@192.0.2.2:7890', 'Zx12cv34'],
    ['deploy --pass Rd15pass', 'Rd15pass'],
    ['spring.datasource.password=Root@2026', 'Root@2026'],
    ["passwords = ['Alpha1234', 'Beta5678']", 'Beta5678'],
    ['* **Password:** Zx12cv34', 'Zx12cv34'],
    ['smtp_pass = "abcd efgh 1234"', 'abcd efgh 1234'],
    ["APP_SECRET: 'f3a9c1d2e4b5'", 'f3a9c1d2e4b5'],
    ['Cookie: sid=abc123def; a=b', 'sid=abc123def'],
    ['Authorization: Bearer hiddenValue', 'hiddenValue'],
  ],
  'prose': [
    ['密码改成了 demo2026', 'demo2026'],
    ['密码我改了，现在是 demo2026', 'demo2026'],
    ['密码为“demo2026”', 'demo2026'],
    ['密码是 `letmein`', 'letmein'],
    ['密码 123456', '123456'],
    ['密码（临时）：demo2026', 'demo2026'],
    ['密码 admin：DemoPass2026', 'DemoPass2026'],
    ['账号密码：a@b.co / DemoPass2026', 'DemoPass2026'],
    ['账号密码：demo2026 DemoPass2026', 'DemoPass2026'],
    ['账号密码分别是 demo-user 和 DemoPass2026', 'DemoPass2026'],
    ['用 DemoPass2026 作为登录密码', 'DemoPass2026'],
    ['DemoPass2026（密码）', 'DemoPass2026'],
    ['The password for the demo account is DemoPass2026.', 'DemoPass2026'],
    ['my password is hunter2, thanks', 'hunter2'],
    ['Password (default: Demo2026)', 'Demo2026'],
    ['口令：芝麻开门', '芝麻开门'],
    ['助记词：apple river stone cloud paper green', 'apple river stone cloud paper green'],
    ['API key 是 demo0key0001', 'demo0key0001'],
    ['验证码为 123456', '123456'],
    ['The verification code is 834512', '834512'],
    ['提取码: 1234', '1234'],
    ['邀请码 AB12CD', 'AB12CD'],
    ['用户名demo，密码demo@2026', 'demo@2026'],
    ['把密码改为 Demo#1234 吧', 'Demo#1234'],
    ['密码试过 Zx12cv34 和 Zx12cv35 都不行', 'Zx12cv35'],
    ['旧密码 Zx12cv34 → 新密码 Zx12cv36', 'Zx12cv36'],
    ['数据库 root / Rt#55sql 是 MySQL 的密码', 'Rt#55sql'],
    ['邮箱的授权码是 abcdqwertyuiopzx', 'abcdqwertyuiopzx'],
    ['password for wifi: sunny-day-42', 'sunny-day-42'],
    ['短信验证码 482913，快填', '482913'],
    ['护照号 E12345678', 'E12345678'],
  ],
  'a value on the next line or in a table': [
    ['密码：\nDemoPass2026', 'DemoPass2026'],
    ['密码：\n```\nDemoPass2026\n```', 'DemoPass2026'],
    ['账号\ndemo\n密码\nDemoPass2026', 'DemoPass2026'],
    ['| 密码 | DemoPass2026 |', 'DemoPass2026'],
    ['| 账号 | 密码 |\n|---|---|\n| demo | demo20266 |', 'demo20266'],
    ['账号,密码\ndemo,demo20266', 'demo20266'],
  ],
  'a title that was cut off': [['密码：DemoPa…', 'DemoPa'], ['密码用 `DemoPass20…', 'DemoPass20']],
};

const ORDINARY = {
  'Chinese sentences that mention passwords': [
    '忘记密码怎么办？',
    '密码错误，请重试（错误码 401）',
    '登录页的密码框要支持粘贴，最少 8 位',
    '密码用 bcrypt 加密后再存库，密钥长度 256 位',
    '密码用 SHA256 加密，盐值 16 字节',
    '验证码 60 秒内有效，最多重发 5 次',
    '验证码为 6 位数字',
    '每个 token 的价格是 0.003 美元，共用了 128000 token',
    'token 用量：输入 12345，输出 678',
    '密码长度：8 到 64 位',
    '密码：必填',
    '密码：请联系管理员',
    '密钥文件放在 /etc/app/keys 目录，别提交到 git',
    '密钥用 RSA-2048 生成，签名用 HS256',
    '把密码写进 `.env.local`，代码里用 `process.env.DB_PASSWORD` 读',
    '邀请码已使用或已失效',
    '2026-12-28 修了密码泄露的问题（mambabot#94，v0.49.0）',
    '密码在 0ad8dba 里改过一次',
    '密码页面在 iPhone15Pro 上错位',
    '密码是用来登录的，别发给别人',
    '| 字段 | 密码 | 备注 |',
    '如果密码输错 5 次会锁定 15 分钟',
    '这次一共用掉 1,234,567 token，约 3.5 美元',
    '模型 claude-opus-5-6 的 token 价格更高',
    '密码规则：8-20 位，必须含大写、小写和数字',
    '令牌桶的容量设 200',
    '私钥 `id_ed25519` 放在 ~/.ssh',
  ],
  'English sentences that mention passwords': [
    'The password must contain at least 8 characters.',
    'I forgot my password, how do I reset it?',
    'Passwords are hashed with SHA-256 and a per-user salt.',
    'the password is stored hashed',
    'Password: must be at least 12 characters long',
    'password: required, string, min 8',
    'Token usage: 12,345 input, 678 output.',
    'The token is valid for 30 days.',
    'Set the API key in config.json before you start.',
    'See RFC6749 for the token endpoint',
    'hash of the password: see auth2.js',
    'a secret ballot and a cookie recipe with 12 eggs',
    'tests 1070, pass 1070, fail 0',
    'password reset flow: step1 request, step2 confirm',
    'Session token rotates every 24h and lives in Redis 7',
    'a proxy with a user name (`http://user:password@host:port`)',
  ],
  'code and placeholders': [
    'password = getpass()',
    '"password": process.env.X',
    '"password": process.env.DB_PASSWORD_2, "region": "us-east-1a2b3c"',
    'const { password } = req.body;',
    'password?: string | null',
    'if (!password) return;',
    'password = hashPassword(input.value2)',
    'login(user, password=pw)',
    'const token = randomBytes(32).toString("hex");',
    '{ username: name, password: newPassword }',
    '<input type="password" name="password1" autocomplete="off">',
    'password: ${DB_PASSWORD}',
    'PASSWORD=<your password>',
    'api_key = os.environ["OPENAI_API_KEY"]',
    '"password": "Enter your password"',
    '"password": "密码"',
    'password VARCHAR(255) NOT NULL',
    'max_tokens: 4096, token_count = 1234',
    'password: { type: String, required: true, minlength: 8 }',
    'curl -H "Authorization: Bearer $TOKEN" https://api.example.com/v1/me',
    'curl -u "$USER:$PASS" https://api.example.com',
    'PASSWORD_MIN_LENGTH=12',
    'password=[REDACTED]',
    '密钥：sk-xxxxxxxxxxxxxxxxxxxxxx',
  ],
  'numbers that only look like cards': [
    '订单号 110101199003070012 已发货',
    '视频 7571234567890123456，时间戳 1796403318000',
  ],
};

for (const [name, rows] of Object.entries(SECRET)) {
  test(`secret values are found and gone from the page: ${name}`, () => {
    for (const [text, value] of rows) {
      assert.ok(valuesIn(text).includes(value), `${text} -> ${JSON.stringify(valuesIn(text))}`);
      assert.ok(!visitText(text).includes(value), text);
      assert.ok(!redactSecrets(text).includes(value), text);
    }
  });
}

for (const [name, lines] of Object.entries(ORDINARY)) {
  test(`ordinary text stays readable: ${name}`, () => {
    for (const line of lines) {
      assert.deepEqual(valuesIn(line), [], line);
      assert.equal(visitText(line), line);
    }
  });
}

test('a number is an ID or bank card only with its check digit', () => {
  assert.ok(isIdCard('110101199003070011'));
  for (const wrong of ['110101199003070012', '110101199013070011', '010101199003070011', '11010119900307001']) assert.ok(!isIdCard(wrong), wrong);
  // Weights and check characters of the standard, worked out on their own.
  const check = (body) => '10X98765432'[[7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2].reduce((n, w, i) => n + w * body[i], 0) % 11];
  const withX = Array.from({ length: 200 }, (_, i) => `11010119900307${String(i).padStart(3, '0')}`).find((body) => check(body) === 'X');
  assert.ok(isIdCard(`${withX}X`) && isIdCard(`${withX}x`));

  assert.ok(isBankCard('4111111111111111'));
  assert.ok(isBankCard('5555 5555 5555 4444'));
  assert.ok(isBankCard('378282246310005'));
  assert.ok(!isBankCard('4111111111111112'));
  assert.ok(!isBankCard('7992739871300000'), 'the check digit alone is not enough: no issuer starts like this');
  for (const text of ['转到 4111 1111 1111 1111 就行', 'card 4111-1111-1111-1111.', '卡号4111111111111111']) {
    assert.ok(!visitText(text).includes('1111'), text);
  }
});

test('tokens, keys, invitations and address parameters are hidden as before', () => {
  for (const text of ['sk-demo-1234567890abcdef', 'ghp_abcdefghijklmnopqrstuvwx1', 'https://example.test/file?code=hiddenValue', 'http://x?a=hiddenValue',
    'https://example.test/team#hiddenValue', '/s/hiddenValue', 'MB1.hiddenValue.visit.hiddenValue', '0123456789abcdefhiddenValue0123456789',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nhiddenValue\n-----END OPENSSH PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\nhiddenValue']) {
    assert.doesNotMatch(visitText(`see ${text} here`), /hiddenValue|1234567890|abcdefghij/, text);
  }
  assert.equal(visitText('https://example.test/a/b is fine'), 'https://example.test/a/b is fine');
});

test('the line goes with the value, the rest of the message stays', () => {
  assert.equal(visitText('帮我登录\n账号 demo 密码 DemoPass2026\n然后导出报表'), '帮我登录\n[敏感行已隐藏]\n然后导出报表');
  assert.equal(redactSecrets('用户 demo password=DemoPass2026 登录'), '用户 demo password=[REDACTED] 登录');
  const once = visitText('密码：DemoPass2026\nkey sk-demo-1234567890abcdef https://example.test/?a=1');
  assert.equal(visitText(once), once);
});

test('time grows with the length of a line, whatever is in it', () => {
  const took = (text) => { const t = performance.now(); visitText(text); return Math.round(performance.now() - t); };
  const line = (unit, size) => unit.repeat(Math.ceil(size / unit.length)).slice(0, size);
  took(line('warm up 密码：DemoPass2026 ', 1 << 16));
  // Anything quadratic needs minutes here, the scanner some hundred milliseconds.
  for (const unit of ['a', '1', '4111 ', '密码', '密码：', '密码用 ', '（密码', 'password: ', '"password":"x', 'secret="', 'http://', 'http://a:',
    'curl -u ', '-----BEGIN ', '密码|', '密码 a@b.co / ', ' ', '\\"', '<mambabot-rules>', 'DemoPass2026 密码是',
    `密码：sha${'id'.repeat(100)}! `, `password${' '.repeat(80)}\nx `, `password: ${'a.'.repeat(120)}1 `, `密码 ${'a-'.repeat(120)}! `, `用${'的'.repeat(20)}密码`]) {
    const ms = took(line(unit, 1 << 18));
    assert.ok(ms < 8000, `${JSON.stringify(unit)}: ${ms} ms`);
  }
  for (const unit of ['{"password":"Demo-pass-91%"},', '把密码写进配置，token 用量 12345。']) {
    const ms = took(line(unit, 1 << 20));
    assert.ok(ms < 15000, `1 MB of ${unit}: ${ms} ms`);
  }
});
