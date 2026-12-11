import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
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
  const child = spawn(process.execPath, args, {
    env: { ...process.env, ...env },
    stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  if (input) child.stdin.end(input);
  return child;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

function request(port, host, path, { cookie, json, origin = 'https://' + host, method = json ? 'POST' : 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const body = json && JSON.stringify(json);
    const headers = { Host: host };
    if (cookie) headers.Cookie = cookie;
    if (body) Object.assign(headers, { Origin: origin, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    const outgoing = httpRequest({ host: '127.0.0.1', port, path, method, headers }, incoming => {
      const chunks = [];
      incoming.on('data', part => chunks.push(part));
      incoming.on('end', () => {
        try {
          resolve({ status: incoming.statusCode, cookie: incoming.headers['set-cookie']?.[0],
            json: JSON.parse(Buffer.concat(chunks)) });
        } catch (error) { reject(error); }
      });
      incoming.on('error', reject);
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
}

test('HTTPS 反代模式隔离账号，重启和备份恢复保留账本', { timeout: 22000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pf-test-'));
  const source = join(root, 'source');
  const restore = join(root, 'restore');
  const snapshot = join(root, 'copy.sqlite');
  const port = await availablePort();
  const host = 'finance.test';
  const password = 'integration-test-only';
  const env = {
    LEDGER_PORT: String(port), LEDGER_PUBLIC_URL: 'https://' + host,
    LEDGER_BIND: '127.0.0.1', LEDGER_PASSWORD_HASH: await passwordHash(password),
    LEDGER_DATA_DIR: source, DEEPSEEK_API_KEY: '', LEDGER_OCR_LANG: '',
  };
  let server;
  try {
    async function start(dataDir = source) {
      server = run(['server.mjs'], { ...env, LEDGER_DATA_DIR: dataDir });
      await Promise.race([
        once(server.stdout, 'data'),
        once(server, 'exit').then(([code]) => { throw new Error('账本启动失败 ' + code); }),
      ]);
    }
    const call = (path, options) => request(port, host, '/api/' + path, options);
    const add = (path, json, cookie) => call(path, { json, cookie });
    await start();
    assert.equal((await call('ledger')).status, 401);
    const account = { id: randomUUID(), name: '示例余额宝', currency: 'CNY', kind: 'asset', opening: '500' };
    assert.equal((await add('accounts', account)).status, 401);
    assert.equal((await add('login', { password: 'wrong' })).status, 401);
    const denied = await call('login', { json: { password }, origin: 'https://other.test' });
    assert.equal(denied.status, 403);

    const login1 = await add('login', { password });
    assert.equal(login1.status, 200);
    assert.match(login1.cookie, /^__Host-ledger=[a-f0-9]{64}; Max-Age=604800; Path=\/; HttpOnly; SameSite=Strict; Secure$/);
    const phone = login1.cookie.split(';')[0];
    const desktop = (await add('login', { password })).cookie.split(';')[0];
    assert.notEqual(phone, desktop);
    assert.equal((await add('accounts', account, phone)).status, 200);
    const credit = { id: randomUUID(), name: '示例信用卡', currency: 'CNY', kind: 'card', opening: '0' };
    assert.equal((await add('accounts', credit, desktop)).status, 200);
    const expense = { id: randomUUID(), account: credit.id, amount: '86', day: '2026-12-12', kind: 'expense', category: '餐饮', note: '示例午餐' };
    assert.equal((await add('entries', expense, phone)).status, 200);
    assert.equal((await add('entries', expense, phone)).status, 200);
    assert.equal((await add('entries', { ...expense, id: randomUUID(), amount: 'Infinity' }, phone)).status, 400);
    assert.equal((await add('entries', { ...expense, id: randomUUID(), kind: 'transfer', account: account.id, target: credit.id }, phone)).status, 200);
    const ledger = (await call('ledger', { cookie: desktop })).json;
    assert.equal(ledger.accounts.length, 2);
    assert.equal(ledger.entries.length, 2);
    assert.deepEqual((await call('ledger', { cookie: phone })).json, ledger);
    assert.equal((await add('draft', { text: '午餐 20' }, phone)).status, 503);
    assert.equal((await add('logout', {}, phone)).status, 200);
    assert.equal((await call('ledger', { cookie: phone })).status, 401);
    assert.equal((await call('ledger', { cookie: desktop })).status, 200);

    const backup = run(['backup.mjs', snapshot], env);
    assert.deepEqual(await once(backup, 'exit'), [0, null]);
    await stop(server);
    await start();
    assert.deepEqual((await call('ledger', { cookie: desktop })).json, ledger);
    await stop(server);
    const input = await readFile(snapshot);
    const restoreEnv = { ...env, LEDGER_DATA_DIR: restore };
    assert.deepEqual(await once(run(['restore.mjs'], restoreEnv, input), 'exit'), [0, null]);
    assert.notEqual((await once(run(['restore.mjs'], restoreEnv, input), 'exit'))[0], 0);
    await start(restore);
    assert.equal((await call('ledger', { cookie: desktop })).status, 401);
    const reauth = (await add('login', { password })).cookie.split(';')[0];
    assert.deepEqual((await call('ledger', { cookie: reauth })).json, ledger);
    const before = await call('dashboard?day=2026-12-12');
    assert.equal(before.status, 401);
    const other = { id: randomUUID(), name: '示例澳洲银行', currency: 'AUD', kind: 'asset', opening: '90' };
    assert.equal((await add('accounts', other, reauth)).status, 200);
    for (let i = 0; i < 41; i += 1) {
      const item = { ...expense, id: randomUUID(), account: other.id, amount: '0.10' };
      assert.equal((await add('entries', item, reauth)).status, 200);
    }
    const first = (await call('ledger?currency=AUD', { cookie: reauth })).json;
    assert.equal(first.entries.length, 40);
    assert.equal(first.next, first.entries.at(-1).id);
    assert.equal((await add('void', { id: first.next }, reauth)).status, 200);
    const second = (await call('ledger?currency=AUD&before=' + first.next, { cookie: reauth })).json;
    assert.equal(second.entries.length, 1);
    assert.equal(second.next, null);
    assert(!first.entries.some(item => item.id === second.entries[0].id));
    const dashboard = (await call('dashboard?day=2026-12-12', { cookie: reauth })).json;
    assert.deepEqual(dashboard.monthly, [
      { currency: 'AUD', kind: 'expense', category: '餐饮', amount: 400 },
      { currency: 'CNY', kind: 'expense', category: '餐饮', amount: 8600 },
    ]);
    assert.equal(dashboard.recent.AUD.length, 5);
    assert.equal(dashboard.accounts.find(item => item.id === other.id).balance, 8600);
    assert.equal(dashboard.accounts.find(item => item.id === credit.id).balance, 0);
    assert.equal(dashboard.accounts.find(item => item.id === account.id).balance, 41400);
  } finally {
    if (server) await stop(server);
    await rm(root, { recursive: true, force: true });
  }
});
