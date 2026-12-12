import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readdirSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as createHttpServer, request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { passwordHash } from '../auth.mjs';

async function availablePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function run(args, env, input) {
  const child = spawn(process.execPath, ['--no-warnings', ...args], {
    env: { ...process.env, ...env },
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (input) {
    // 子进程可能不读完输入就退出（如恢复到非空目录被拒），结果以退出码为准。
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  }
  return child;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

function request(port, host, path, { cookie, json, etag, origin = 'https://' + host } = {}) {
  return new Promise((resolve, reject) => {
    const body = json && JSON.stringify(json);
    const headers = { Host: host };
    if (etag) headers['If-None-Match'] = etag;
    if (cookie) headers.Cookie = cookie;
    if (body) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    const outgoing = httpRequest({ host: '127.0.0.1', port, path, method: json ? 'POST' : 'GET', headers }, incoming => {
      const chunks = [];
      incoming.on('data', part => chunks.push(part));
      incoming.on('end', () => {
        const raw = Buffer.concat(chunks);
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: incoming.statusCode, headers: incoming.headers, cookie: incoming.headers['set-cookie']?.[0], json: parsed, raw });
      });
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

// 假的 OpenAI 兼容接口：按收到的账户列表返回一组固定的识别结果。
function fakeAi() {
  const seen = [];
  const server = createHttpServer(async (incoming, outgoing) => {
    const chunks = [];
    for await (const part of incoming) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    const [textPart, ...imageParts] = body.messages[1].content;
    const context = JSON.parse(textPart.text);
    seen.push({ auth: incoming.headers.authorization, model: body.model, images: imageParts.length, context });
    const alipay = context.accounts.find(account => account.name === '支付宝');
    const content = context.text.includes('坏掉') ? '我不知道' : JSON.stringify({
      summary: '11 月工资条和一份账单',
      actions: [
        { type: 'balances', day: null, items: [
          { account: alipay.id, name: '支付宝', currency: 'CNY', kind: 'cash', amount: '30,000' },
          { account: null, name: '招行信用卡', currency: 'CNY', kind: 'card', amount: '1200' },
        ] },
        { type: 'payslip', kind: 'salary', month: '2026-11', paid_on: '2026-12-10', gross: '20000', base: '16000',
          performance: '4000', incentive: null, overtime: null, social: '3000', special_cum: null, tax: '360', net: '16640' },
        { type: 'card_bill', card: null, items: [
          { day: '2026-12-01', merchant: '超市', amount: '88.50', currency: 'CNY', category: '餐饮', one_off: false },
          { day: '2026-12-02', merchant: '冰箱', amount: '3000', currency: 'CNY', category: '家电', one_off: true },
          { day: 'bad', merchant: '无效行', amount: '1', currency: 'CNY', category: '其他', one_off: false },
        ] },
        { type: 'todo', action: 'add', title: '核对冰箱发票', due: null },
        { type: 'mystery' },
      ],
    });
    outgoing.writeHead(200, { 'Content-Type': 'application/json' });
    outgoing.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  return { server, seen };
}

test('扔进来识别、确认入账、去重、上下文包、备份恢复', { timeout: 30000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ledger-test-'));
  const ai = fakeAi();
  ai.server.listen(0, '127.0.0.1');
  await once(ai.server, 'listening');
  const port = await availablePort();
  const host = 'finance.example.com';
  const password = 'correct horse battery';
  const env = {
    LEDGER_PORT: String(port), LEDGER_BIND: '127.0.0.1', LEDGER_DATA_DIR: join(dir, 'data'),
    LEDGER_PUBLIC_URL: 'https://' + host, LEDGER_PASSWORD_HASH: await passwordHash(password),
    AI_BASE_URL: `http://127.0.0.1:${ai.server.address().port}/v1/`, AI_API_KEY: 'test-key', AI_MODEL: 'vision-test',
  };
  let server = run(['server.mjs'], env);
  const ready = async () => {
    for (let i = 0; i < 50; i += 1) {
      try { return await request(port, host, '/api/session'); } catch { await new Promise(r => setTimeout(r, 100)); }
    }
    throw new Error('server did not start');
  };
  try {
    assert.equal((await ready()).json.ai, true);
    const asset = await request(port, host, '/app.js');
    assert.ok(asset.headers.etag);
    assert.equal((await request(port, host, '/app.js', { etag: asset.headers.etag })).status, 304);
    assert.equal((await request(port, host, '/app.js', { etag: '"old"' })).status, 200);
    const guarded = await request(port, host, '/api/dashboard', { etag: asset.headers.etag });
    assert.equal(guarded.headers['cache-control'], 'no-store');
    assert.equal(guarded.status, 401);
    assert.equal((await request(port, host, '/api/dashboard')).status, 401);
    assert.equal((await request(port, host, '/api/login', { json: { password: 'nope' } })).status, 401);
    const login = await request(port, host, '/api/login', { json: { password } });
    assert.equal(login.status, 200);
    const cookie = login.cookie.split(';')[0];
    const get = path => request(port, host, path, { cookie }).then(response => response.json);
    const post = (path, json, origin) => request(port, host, path, { cookie, json, origin });
    assert.equal((await post('/api/accounts', { name: '支付宝', currency: 'CNY', kind: 'cash' }, 'https://evil.example')).status, 403);

    for (const account of [['支付宝', 'CNY', 'cash'], ['基金', 'CNY', 'invest'], ['澳币', 'AUD', 'cash']]) {
      assert.equal((await post('/api/accounts', { name: account[0], currency: account[1], kind: account[2] })).status, 200);
    }
    const accounts = (await get('/api/more')).accounts;
    const id = name => accounts.find(account => account.name === name).id;
    assert.equal((await post('/api/snapshots', { day: '2026-11-01', items: [
      { account: id('支付宝'), amount: '20000' }, { account: id('基金'), amount: '1000' }, { account: id('澳币'), amount: '100' }] })).status, 200);

    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
    const dropped = await post('/api/inbox', { text: '发工资了', images: [{ mime: 'image/png', data: png }] });
    assert.equal(dropped.status, 200);
    let doc;
    for (let i = 0; i < 50; i += 1) {
      doc = await get('/api/docs/' + dropped.json.id);
      if (doc.status !== 'processing') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(doc.status, 'pending');
    assert.equal(ai.seen[0].auth, 'Bearer test-key');
    assert.equal(ai.seen[0].model, 'vision-test');
    assert.equal(ai.seen[0].images, 1);
    assert.equal(doc.images, 1);
    assert.deepEqual(doc.result.actions.map(action => action.type), ['balances', 'payslip', 'card_bill']);
    const [balances, payslip, bill] = doc.result.actions;
    assert.equal(balances.items[0].amount, '30000.00');
    assert.equal(balances.items[0].previous, '20000.00');
    assert.equal(balances.items[1].account, null);
    assert.equal(payslip.check.expected_tax, '360.00');
    assert.equal(payslip.check.difference, '0.00');
    assert.equal(bill.items.length, 2);
    assert.equal(bill.items[1].category, '其他');

    payslip.net = '16650';
    const confirm = () => post('/api/docs/confirm', { id: doc.id, actions: doc.result.actions });
    const responses = await Promise.all([confirm(), confirm()]);
    assert.deepEqual(responses.map(r => r.status).sort(), [200, 400]);
    const confirmed = responses.find(r => r.status === 200);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.json));
    assert.equal(confirmed.json.done.length, 3);
    assert.equal((await post('/api/docs/confirm', { id: doc.id, actions: [] })).status, 400);

    const more = await get('/api/more');
    const card = more.accounts.find(account => account.name === '招行信用卡');
    assert.equal(card.kind, 'card');
    assert.equal(card.balance, -120000);
    for (const removed of ['/api/todos', '/api/notes', '/api/one-offs']) {
      assert.equal((await post(removed, { title: '已去掉', item: '已去掉', amount: '1' })).status, 404, removed);
    }

    const dashboard = await get('/api/dashboard');
    assert.equal(dashboard.emergency.current, 3000000 - 120000);
    const { latest } = dashboard;
    assert.equal(latest.emergency + latest.invest + latest.receivable, latest.net);
    assert.equal(latest.invest, 100000);
    assert.equal(latest.aud, 10000);
    assert.equal(dashboard.payslip.difference, 1000);
    assert.equal(dashboard.spending, undefined);
    const details = await get('/api/details');
    assert.equal(details.payslips[0].tax, 36000);
    assert.equal(details.payslips[0].net - details.payslips[0].expected_net, 1000);
    assert.equal(details.card.reduce((sum, row) => sum + row.amount, 0), 308850);

    const past = await get('/api/more?day=2026-11-01');
    assert.equal(past.accounts.find(a => a.id === id('支付宝')).balance, 2000000);
    assert.equal((await request(port, host, '/api/more?day=bad', { cookie })).status, 400);
    const save = amount => post('/api/snapshots', { day: '2026-11-01', items: [
      { account: id('支付宝'), amount, previous: 2000000 },
    ] });
    const writes = await Promise.all([save('19000'), save('21000')]);
    assert.deepEqual(writes.map(r => r.status).sort(), [200, 400]);
    const after = await get('/api/more?day=2026-11-01');
    assert.equal(after.accounts.find(a => a.id === id('基金')).balance, 100000);
    assert.equal((await get('/api/dashboard')).latest.net, latest.net);

    const again = await post('/api/inbox', { text: '同一份账单' });
    for (let i = 0; i < 50; i += 1) {
      doc = await get('/api/docs/' + again.json.id);
      if (doc.status !== 'processing') break;
      await new Promise(r => setTimeout(r, 100));
    }
    const repeatBill = doc.result.actions.find(action => action.type === 'card_bill');
    assert.equal(repeatBill.card, card.id);
    assert.equal(repeatBill.duplicates, 2);
    const repeat = await post('/api/docs/confirm', { id: doc.id, actions: [repeatBill] });
    assert.match(repeat.json.done[0], /跳过重复 2 笔/);

    const broken = await post('/api/inbox', { text: '坏掉的', images: [{ mime: 'image/png', data: png }] });
    const settle = async id => {
      for (let i = 0; i < 50; i += 1) {
        doc = await get('/api/docs/' + id);
        if (doc.status !== 'processing') return;
        await new Promise(r => setTimeout(r, 100));
      }
    };
    await settle(broken.json.id);
    assert.equal(doc.status, 'failed');
    // 图片不保存：不带原图重新识别会被拒，页面把原图再传一次才行。
    assert.equal((await post('/api/docs/retry', { id: doc.id })).status, 400);
    const calls = ai.seen.length;
    assert.equal((await post('/api/docs/retry', { id: doc.id, images: [{ mime: 'image/png', data: png }] })).status, 200);
    await settle(broken.json.id);
    assert.equal(ai.seen.length, calls + 1);
    assert.equal(ai.seen.at(-1).images, 1);

    const pngBytes = Buffer.from(png, 'base64');
    const holdsImage = raw => raw.includes(pngBytes) || raw.includes(png);
    for (const name of readdirSync(join(dir, 'data')).filter(file => file.startsWith('ledger.sqlite'))) {
      assert.equal(holdsImage(await readFile(join(dir, 'data', name))), false, name + ' 里不该有图片');
    }

    const context = (await get('/api/context')).text;
    assert.match(context, /招行信用卡/);
    assert.match(context, /信用卡账单分类/);
    assert.doesNotMatch(context, /待办|核对冰箱发票|一次性/);

    const backup = run(['backup.mjs', '--stdout'], env);
    const chunks = [];
    backup.stdout.on('data', part => chunks.push(part));
    assert.deepEqual(await once(backup, 'exit'), [0, null]);
    assert.equal(holdsImage(Buffer.concat(chunks)), false, '备份里不该有图片');
    await stop(server);
    const restoreEnv = { ...env, LEDGER_DATA_DIR: join(dir, 'restored') };
    assert.deepEqual(await once(run(['restore.mjs'], restoreEnv, Buffer.concat(chunks)), 'exit'), [0, null]);
    assert.notEqual((await once(run(['restore.mjs'], restoreEnv, Buffer.concat(chunks)), 'exit'))[0], 0);
    server = run(['server.mjs'], restoreEnv);
    await ready();
    const relogin = await request(port, host, '/api/login', { json: { password } });
    const restored = await request(port, host, '/api/context', { cookie: relogin.cookie.split(';')[0] });
    assert.equal(restored.json.text.replace(/截至 \S+/, ''), context.replace(/截至 \S+/, ''));
    const backups = await readFile(join(dir, 'data', 'backups', (await import('node:fs')).readdirSync(join(dir, 'data', 'backups'))[0]));
    assert.ok(backups.length > 0);
  } finally {
    await stop(server);
    ai.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
