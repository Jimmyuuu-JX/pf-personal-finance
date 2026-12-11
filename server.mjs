import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth } from './auth.mjs';
import { draftFromText, textFromImage } from './drafts.mjs';

const port = Number(process.env.LEDGER_PORT ?? 4180);
const dataDir = process.env.LEDGER_DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
const host = process.env.LEDGER_BIND ?? '127.0.0.1';
const address = new URL(process.env.LEDGER_PUBLIC_URL ?? 'http://127.0.0.1:' + port);
const secure = address.protocol === 'https:';
const localOnly = address.origin === 'http://127.0.0.1:' + port && host === '127.0.0.1';
const password = process.env.LEDGER_PASSWORD_HASH ?? '';
const apiKey = process.env.DEEPSEEK_API_KEY ?? '';
const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-flash';
const ocrLanguages = process.env.LEDGER_OCR_LANG ?? '';
if (address.href !== address.origin + '/' || (!localOnly && (!secure || !password))) {
  throw new Error('外网部署须配置 HTTPS 域名和 LEDGER_PASSWORD_HASH');
}
process.umask(0o077);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const auth = password ? createAuth({ authPath: join(dataDir, 'sessions.sqlite'), password, secure }) : null;
let drafting = false;
let readingImage = false;
const db = new DatabaseSync(join(dataDir, 'ledger.sqlite'));
db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, currency TEXT NOT NULL CHECK(currency IN ('CNY', 'AUD')),
    kind TEXT NOT NULL CHECK(kind IN ('asset', 'card')), opening INTEGER NOT NULL,
    UNIQUE(name, currency)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS entries (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
    target_id TEXT REFERENCES accounts(id), kind TEXT NOT NULL CHECK(kind IN ('expense', 'income', 'transfer')),
    amount INTEGER NOT NULL CHECK(amount > 0), day TEXT NOT NULL, category TEXT NOT NULL,
    note TEXT NOT NULL, voided INTEGER NOT NULL DEFAULT 0,
    CHECK((kind = 'transfer' AND target_id IS NOT NULL AND account_id <> target_id)
      OR (kind <> 'transfer' AND target_id IS NULL))
  ) STRICT;
  CREATE INDEX IF NOT EXISTS entries_active_day ON entries(day DESC) WHERE voided = 0;
`);
const findAccount = db.prepare('SELECT * FROM accounts WHERE id = ?');
const findEntry = db.prepare('SELECT * FROM entries WHERE id = ?');
const selectAccounts = db.prepare('SELECT * FROM accounts ORDER BY rowid');
const pageSize = 40;
const findCursor = db.prepare('SELECT day, rowid AS position FROM entries WHERE id = ?');
const selectPage = db.prepare(`SELECT e.* FROM entries e JOIN accounts a ON a.id = e.account_id
  WHERE e.voided = 0 AND (:currency = '' OR a.currency = :currency)
    AND (:day IS NULL OR e.day <= :day)
    AND (:day IS NULL OR e.day <> :day OR e.rowid < :position)
  ORDER BY e.day DESC, e.rowid DESC LIMIT :limit`);
const selectRecent = db.prepare(`SELECT e.* FROM entries e JOIN accounts a ON a.id = e.account_id
  WHERE e.voided = 0 AND a.currency = ? ORDER BY e.day DESC, e.rowid DESC LIMIT 5`);
const selectMonthly = db.prepare(`SELECT a.currency, e.kind, e.category, SUM(e.amount) AS amount
  FROM entries e JOIN accounts a ON a.id = e.account_id
  WHERE e.voided = 0 AND e.kind <> 'transfer' AND e.day BETWEEN ? AND ?
  GROUP BY a.currency, e.kind, e.category`);
const selectBalances = db.prepare(`WITH movements AS (
  SELECT account_id AS id, SUM(CASE kind WHEN 'income' THEN amount ELSE -amount END) AS delta
    FROM entries WHERE voided = 0 GROUP BY account_id
  UNION ALL
  SELECT target_id, SUM(amount) FROM entries WHERE voided = 0 AND target_id IS NOT NULL GROUP BY target_id
), balances AS (
  SELECT id, SUM(delta) AS delta FROM movements GROUP BY id
)
SELECT a.*, a.opening + COALESCE(b.delta, 0) AS balance
FROM accounts a LEFT JOIN balances b ON a.id = b.id ORDER BY a.rowid`);
const insertAccount = db.prepare('INSERT INTO accounts VALUES (:id, :name, :currency, :kind, :opening)');
const insertEntry = db.prepare(`INSERT INTO entries (id, account_id, target_id, kind, amount, day, category, note)
  VALUES (:id, :account_id, :target_id, :kind, :amount, :day, :category, :note)`);
const voidEntry = db.prepare('UPDATE entries SET voided = 1 WHERE id = ?');

const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/icons/192.png': ['icons/192.png', 'image/png'],
  '/icons/512.png': ['icons/512.png', 'image/png'],
  '/icons/apple.png': ['icons/apple.png', 'image/png'],
};
const publicDir = fileURLToPath(new URL('./public', import.meta.url));

class InputError extends Error {}

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

function requireInput(valid, message) {
  if (!valid) throw new InputError(message);
}

function shortText(value, max) {
  requireInput(typeof value === 'string' && value.length <= max, '文字格式有误');
  return value.trim();
}

function uuid(value) {
  requireInput(typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value), '记录编号无效');
  return value;
}

function cents(value, allowZero = false) {
  requireInput(typeof value === 'string' && /^\d{1,9}(\.\d{1,2})?$/.test(value), '请输入最多两位小数的金额');
  const [whole, fraction = ''] = value.split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  requireInput(amount > 0 || allowZero, '金额须大于零');
  return amount;
}

function localDate(value) {
  requireInput(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), '请选择日期');
  const instant = new Date(value + 'T00:00:00Z');
  requireInput(Number.isFinite(+instant) && instant.toISOString().slice(0, 10) === value, '日期无效');
  return value;
}

async function readBody(request, limit) {
  let size = 0;
  const parts = [];
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) {
      request.resume();
      throw new InputError('请求内容过长');
    }
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function readJson(request, limit = 8192) {
  requireInput(request.headers['content-type']?.split(';')[0] === 'application/json', '请求格式不正确');
  const body = await readBody(request, limit);
  try {
    const data = JSON.parse(body);
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new InputError('请求格式不正确');
}

async function runDraft(request, response) {
  if (!apiKey) return send(response, 503, { error: '文字整理尚未配置' });
  const data = await readJson(request, 16_384);
  const text = shortText(data.text, 4000);
  requireInput(text.length > 0, '请输入要整理的内容');
  const today = localDate(data.today);
  if (drafting) return send(response, 429, { error: '已有草稿正在整理，请稍后再试' });
  drafting = true;
  try {
    const accounts = selectAccounts.all().map(({ id, name, currency, kind }) => ({ id, name, currency, kind }));
    const draft = await draftFromText({ key: apiKey, model, text, accounts, today });
    return send(response, 200, { draft });
  } catch {
    return send(response, 502, { error: 'DeepSeek 暂时无法整理，可手工记账' });
  } finally {
    drafting = false;
  }
}

async function runOcr(request, response) {
  if (!ocrLanguages) return send(response, 503, { error: '截图识别尚未配置' });
  requireInput(['image/png', 'image/jpeg'].includes(request.headers['content-type']), '请选择 PNG 或 JPEG 图片');
  const body = await readBody(request, 4 * 1024 * 1024);
  const png = body.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
  const jpg = body.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
  requireInput(png || jpg, '请选择 PNG 或 JPEG 图片');
  if (readingImage) return send(response, 429, { error: '已有图片正在识别，请稍后再试' });
  readingImage = true;
  try {
    const text = await textFromImage(body, ocrLanguages);
    return send(response, 200, { text });
  } catch {
    return send(response, 422, { error: '无法识别这张图片，请换一张清晰截图或输入文字' });
  } finally {
    readingImage = false;
  }
}

function readLedger(query) {
  const currency = query.get('currency') ?? '';
  requireInput(['', 'CNY', 'AUD'].includes(currency), '请选择币种');
  const before = query.get('before');
  const cursor = before === null ? null : findCursor.get(uuid(before));
  requireInput(before === null || cursor, '流水位置无效，请重新加载');
  const entries = selectPage.all({
    currency, day: cursor?.day ?? null, position: cursor?.position ?? 0, limit: pageSize + 1,
  });
  const items = entries.slice(0, pageSize);
  return { accounts: selectAccounts.all(), entries: items, next: entries.length > pageSize ? items.at(-1).id : null };
}

function readDashboard(query) {
  const day = localDate(query.get('day'));
  return {
    accounts: selectBalances.all(),
    monthly: selectMonthly.all(day.slice(0, 8) + '01', day),
    recent: { CNY: selectRecent.all('CNY'), AUD: selectRecent.all('AUD') },
  };
}

function saveAccount(data) {
  const id = uuid(data.id);
  const name = shortText(data.name, 32);
  requireInput(name.length > 0, '请输入账户名称');
  requireInput(['CNY', 'AUD'].includes(data.currency), '请选择币种');
  requireInput(['asset', 'card'].includes(data.kind), '请选择账户类型');
  const opening = cents(data.opening, true) * (data.kind === 'card' ? -1 : 1);
  const account = { id, name, currency: data.currency, kind: data.kind, opening: opening || 0 };
  const existing = findAccount.get(id);
  if (existing) {
    requireInput(Object.keys(account).every(key => account[key] === existing[key]), '这次保存与之前的请求不同');
    return;
  }
  requireInput(!db.prepare('SELECT id FROM accounts WHERE name = ? AND currency = ?').get(name, data.currency), '这个账户已存在');
  insertAccount.run(account);
}

function saveEntry(data) {
  const account = findAccount.get(uuid(data.account));
  requireInput(account, '请选择账户');
  requireInput(['expense', 'income', 'transfer'].includes(data.kind), '请选择流水类型');
  let target = null;
  if (data.kind === 'transfer') {
    target = findAccount.get(uuid(data.target));
    requireInput(target && target.id !== account.id && target.currency === account.currency, '请选择另一个同币种账户');
  }
  const category = target ? '账户转账' : shortText(data.category, 20);
  requireInput(category.length > 0, '请选择分类');
  const entry = {
    id: uuid(data.id), account_id: account.id, target_id: target?.id ?? null,
    kind: data.kind, amount: cents(data.amount), day: localDate(data.day),
    category, note: shortText(data.note, 160),
  };
  const existing = findEntry.get(entry.id);
  if (existing) {
    requireInput(!existing.voided && Object.keys(entry).every(key => entry[key] === existing[key]), '这次保存与之前的请求不同');
    return;
  }
  insertEntry.run(entry);
}

createServer({ requestTimeout: 40_000 }, async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (request.headers.host !== address.host) return send(response, 403, { error: '请使用账本配置的域名' });

  try {
    const { pathname: path, searchParams } = new URL(request.url, address);
    const active = !auth || auth.active(request);
    if (request.method === 'GET' && Object.hasOwn(assets, path)) {
      const [file, type] = assets[path];
      response.writeHead(200, { 'Content-Type': type });
      return response.end(readFileSync(join(publicDir, file)));
    }
    if (request.method === 'POST' && request.headers.origin !== address.origin) {
      return send(response, 403, { error: '请从账本页面操作' });
    }
    if (request.method === 'GET' && path === '/api/session') {
      return send(response, 200, { active, login: Boolean(auth), drafts: Boolean(apiKey), ocr: Boolean(ocrLanguages) });
    }
    if (request.method === 'POST' && path === '/api/login' && auth) {
      const data = await readJson(request);
      const status = await auth.login(data.password, response);
      if (status === 200) return send(response, status, { ok: true });
      return send(response, status, { error: status === 429 ? '尝试过于频繁，请稍后再试' : '密码不正确' });
    }
    if (!active && path.startsWith('/api/')) return send(response, 401, { error: '请先登录账本' });
    if (request.method === 'GET' && path === '/api/ledger') return send(response, 200, readLedger(searchParams));
    if (request.method === 'GET' && path === '/api/dashboard') return send(response, 200, readDashboard(searchParams));
    if (request.method === 'POST') {
      if (path === '/api/logout' && auth) {
        auth.logout(request, response);
        return send(response, 200, { ok: true });
      }
      if (path === '/api/draft') return await runDraft(request, response);
      if (path === '/api/ocr') return await runOcr(request, response);
      const write = new Map([['/api/accounts', saveAccount], ['/api/entries', saveEntry],
        ['/api/void', data => voidEntry.run(uuid(data.id))]]).get(path);
      if (write) {
        write(await readJson(request));
        return send(response, 200, { ok: true });
      }
    }
    return send(response, 404, { error: '页面不存在' });
  } catch (error) {
    if (error instanceof InputError) return send(response, 400, { error: error.message });
    console.error(error.code ?? 'Unexpected ledger error');
    return send(response, 500, { error: '暂时无法处理，请稍后重试' });
  }
}).listen(port, host, () => console.log('账本地址 ' + address.origin));
