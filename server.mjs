import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { backup } from 'node:sqlite';
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuth } from './auth.mjs';
import { createAi } from './ai.mjs';
import { apply, docKind, normalize } from './actions.mjs';
import { InputError, check, day, money, openStore, text, today, yuan } from './store.mjs';

const port = Number(process.env.LEDGER_PORT ?? 4180);
const dataDir = process.env.LEDGER_DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
const host = process.env.LEDGER_BIND ?? '127.0.0.1';
const address = new URL(process.env.LEDGER_PUBLIC_URL ?? 'http://127.0.0.1:' + port);
const secure = address.protocol === 'https:';
const localOnly = address.origin === 'http://127.0.0.1:' + port && host === '127.0.0.1';
const password = process.env.LEDGER_PASSWORD_HASH ?? '';
const zone = process.env.LEDGER_TIMEZONE ?? 'Asia/Shanghai';
const keepBackups = Number(process.env.LEDGER_BACKUP_DAYS ?? 14);
if (!Number.isSafeInteger(keepBackups) || keepBackups < 1) throw new Error('LEDGER_BACKUP_DAYS 必须是正整数');
if (address.href !== address.origin + '/' || (!localOnly && (!secure || !password))) {
  throw new Error('外网部署须配置 HTTPS 域名和 LEDGER_PASSWORD_HASH');
}
process.umask(0o077);
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const auth = password ? createAuth({ authPath: join(dataDir, 'sessions.sqlite'), password, secure }) : null;
const ai = createAi({
  baseUrl: process.env.AI_BASE_URL, key: process.env.AI_API_KEY, model: process.env.AI_MODEL,
  images: process.env.AI_IMAGES === 'ocr' ? 'ocr' : 'vision', ocrLanguages: process.env.LEDGER_OCR_LANG,
});
const store = openStore(join(dataDir, 'ledger.sqlite'));
const now = () => today(zone);
let running = 0;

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
// 部署镜像中的静态文件固定不变。只允许浏览器复用公共资源，接口始终 no-store。
const assetCache = new Map();
function serveAsset(request, response, path) {
  const [file, type] = assets[path];
  if (!assetCache.has(path)) {
    const body = readFileSync(join(publicDir, file));
    const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
    assetCache.set(path, { body, etag });
  }
  const { body, etag } = assetCache.get(path);
  if (localOnly) assetCache.delete(path);
  response.setHeader('Cache-Control', 'no-cache');
  response.setHeader('ETag', etag);
  if (request.headers['if-none-match'] === etag) {
    response.writeHead(304);
    return response.end();
  }
  response.writeHead(200, { 'Content-Type': type });
  response.end(body);
}

const signatures = { 'image/png': '89504e47', 'image/jpeg': 'ffd8ff', 'image/webp': '52494646' };

function send(response, status, data) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}

async function readJson(request, limit = 64 * 1024) {
  check(request.headers['content-type']?.split(';')[0] === 'application/json', '请求格式不正确');
  let size = 0;
  const parts = [];
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    size += part.length;
    if (size > limit) {
      request.resume();
      throw new InputError('内容过大，请少放几张图片');
    }
    parts.push(part);
  }
  try {
    const data = JSON.parse(Buffer.concat(parts));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {}
  throw new InputError('请求格式不正确');
}

function accountsView(asOf = now()) {
  return store.accounts().map(account => ({ ...account, balance: store.balanceAsOf(account.id, asOf) }));
}

function moreView(params) {
  const asOf = params.has('day') ? day(params.get('day')) : now();
  return { accounts: accountsView(asOf), settings: store.settings() };
}

function docView(id) {
  const doc = store.getDoc(id);
  check(doc, '找不到这份资料');
  return doc;
}

// 图片只在这次识别的内存里，识别完即丢弃，不写进账本。
async function recognize(id, images) {
  const doc = store.getDoc(id);
  const context = {
    today: now(),
    accounts: accountsView().filter(account => !account.archived)
      .map(({ id: accountId, name, currency, kind, balance }) => ({ id: accountId, name, currency, kind, balance: yuan(balance) })),
  };
  try {
    const raw = await ai.extract({ text: doc.input, images, context });
    const actions = normalize(Array.isArray(raw.actions) ? raw.actions : [], store, now());
    const summary = typeof raw.summary === 'string' ? raw.summary.slice(0, 300) : '';
    store.updateDoc(id, { kind: docKind(actions), status: 'pending', summary: summary || '已整理', result: { actions } });
  } catch (error) {
    console.error('recognize failed:', error.message);
    store.updateDoc(id, { kind: 'other', status: 'failed', summary: '识别失败', result: { error: error.message.slice(0, 300) } });
  } finally {
    running -= 1;
  }
}

function startRecognition(id, images) {
  running += 1;
  recognize(id, images);
}

function readImages(data) {
  const images = Array.isArray(data.images) ? data.images : [];
  check(images.length <= 10, '一次最多 10 张图片');
  return images.map(image => {
    check(Object.hasOwn(signatures, image?.mime) && typeof image.data === 'string', '只支持 PNG、JPEG 或 WebP 图片');
    const bytes = Buffer.from(image.data, 'base64');
    check(bytes.length > 0 && bytes.length <= 6 * 1024 * 1024, '单张图片不能超过 6 MB');
    check(bytes.subarray(0, 4).toString('hex').startsWith(signatures[image.mime]), '图片文件无效');
    return { mime: image.mime, data: bytes };
  });
}

async function inbox(request) {
  check(ai, 'AI 识别还没配置，可以先用「记余额」');
  const data = await readJson(request, 40 * 1024 * 1024);
  const input = text(String(data.text ?? ''), 4000, '文字太长了');
  const images = readImages(data);
  check(input || images.length, '说一句或放一张图片');
  check(running < 2, '正在识别其他资料，请稍等几秒再试');
  const id = store.createDoc(input, images.length);
  startRecognition(id, images);
  return { id };
}

// 重新识别：文字在账本里，图片没存，要由页面把原图再传一次。
async function retry(request) {
  check(ai, 'AI 识别还没配置');
  const data = await readJson(request, 40 * 1024 * 1024);
  const doc = docView(data.id);
  check(doc.status === 'failed' || doc.status === 'dismissed', '这份资料不需要重试');
  const images = readImages(data);
  check(images.length === doc.images, '图片识别完没有保存，请重新扔一次');
  check(running < 2, '正在识别其他资料，请稍等几秒再试');
  store.updateDoc(doc.id, { kind: 'other', status: 'processing', summary: '', result: {} });
  startRecognition(doc.id, images);
  return { ok: true };
}

function snapshotFromForm(data) {
  check(Array.isArray(data.items), '请填写余额');
  day(data.day, '请选择日期');
  const kinds = new Map(store.accounts().map(account => [account.id, account.kind]));
  const items = data.items.map(item => {
    check(kinds.has(item.account), '账户不存在');
    if (item.previous !== undefined) {
      check(item.previous === store.balanceAsOf(item.account, data.day), '另一处已更新余额，请重新打开核对后再保存');
    }
    const amount = money(item.amount, { signed: true });
    return { account: item.account, amount: kinds.get(item.account) === 'card' ? -Math.abs(amount) : amount };
  });
  store.saveSnapshot({ day: data.day, items, note: text(String(data.note ?? ''), 80) });
}

const getRoutes = {
  '/api/dashboard': () => store.dashboard(now()),
  '/api/details': () => store.details(),
  '/api/more': moreView,
  '/api/docs': () => ({ docs: store.docs(200) }),
  '/api/context': () => ({ text: store.contextPack(now()) }),
};

const postRoutes = {
  '/api/snapshots': data => store.transaction(() => snapshotFromForm(data)),
  '/api/snapshots/delete': data => store.deleteSnapshot(data.id),
  '/api/accounts': data => ({ ok: true, id: store.createAccount(data) }),
  '/api/accounts/update': data => store.updateAccount(data),
  '/api/settings': data => store.saveSettings(data),
  '/api/payslips/delete': data => store.deletePayslip(data.id),
  '/api/docs/confirm': data => store.transaction(() => {
    const doc = docView(data.id);
    check(doc.status === 'pending', '这份资料已经处理过');
    const actions = normalize(data.actions, store, now(), true);
    const done = apply(actions, store, doc.id);
    store.updateDoc(doc.id, { kind: docKind(actions), status: 'done', summary: doc.summary, result: { actions, done } });
    return { done };
  }),
  '/api/docs/dismiss': data => {
    const doc = docView(data.id);
    check(doc.status === 'pending' || doc.status === 'failed', '这份资料已经处理过');
    store.updateDoc(doc.id, { kind: doc.kind, status: 'dismissed', summary: doc.summary, result: doc.result });
  },
  '/api/docs/delete': data => store.deleteDoc(docView(data.id).id),
};

function runBackup() {
  const dir = join(dataDir, 'backups');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const name = 'ledger-' + now() + '.sqlite';
  const existing = readdirSync(dir).filter(file => /^ledger-\d{4}-\d{2}-\d{2}\.sqlite$/.test(file)).sort();
  if (existing.includes(name)) return;
  // 仅完整备份占用当天的文件名，中断后下一次检查仍可重试。
  const staging = join(dir, '.daily.tmp');
  backup(store.db, staging).then(() => {
    renameSync(staging, join(dir, name));
    for (const old of [...existing, name].slice(0, -keepBackups)) rmSync(join(dir, old), { force: true });
  }).catch(error => console.error('backup failed:', error.message));
}
runBackup();
setInterval(runBackup, 60 * 60 * 1000).unref();

createServer({ requestTimeout: 120_000 }, async (request, response) => {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' blob: data:; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  if (request.headers.host !== address.host) return send(response, 403, { error: '请使用账本配置的域名' });

  try {
    const { pathname: path, searchParams } = new URL(request.url, address);
    if (request.method === 'GET' && Object.hasOwn(assets, path)) {
      return serveAsset(request, response, path);
    }
    const active = !auth || auth.active(request);
    if (request.method === 'POST' && request.headers.origin !== address.origin) {
      return send(response, 403, { error: '请从账本页面操作' });
    }
    if (request.method === 'GET' && path === '/api/session') {
      return send(response, 200, { active, login: Boolean(auth), ai: Boolean(ai), ai_images: ai?.mode ?? null, today: now() });
    }
    if (request.method === 'POST' && path === '/api/login' && auth) {
      const data = await readJson(request);
      const status = await auth.login(data.password, response);
      if (status === 200) return send(response, status, { ok: true });
      return send(response, status, { error: status === 429 ? '尝试过于频繁，请稍后再试' : '密码不正确' });
    }
    if (!active && path.startsWith('/api/')) return send(response, 401, { error: '请先登录' });
    if (request.method === 'GET') {
      if (Object.hasOwn(getRoutes, path)) return send(response, 200, getRoutes[path](searchParams));
      const docMatch = path.match(/^\/api\/docs\/([0-9a-f-]{36})$/);
      if (docMatch) return send(response, 200, docView(docMatch[1]));
    }
    if (request.method === 'POST') {
      if (path === '/api/logout' && auth) {
        auth.logout(request, response);
        return send(response, 200, { ok: true });
      }
      if (path === '/api/inbox') return send(response, 200, await inbox(request));
      if (path === '/api/docs/retry') return send(response, 200, await retry(request));
      if (Object.hasOwn(postRoutes, path)) {
        const result = postRoutes[path](await readJson(request));
        return send(response, 200, result && typeof result === 'object' ? result : { ok: true });
      }
    }
    return send(response, 404, { error: '页面不存在' });
  } catch (error) {
    if (error instanceof InputError) return send(response, 400, { error: error.message });
    console.error(error);
    return send(response, 500, { error: '暂时无法处理，请稍后重试' });
  }
}).listen(port, host, () => console.log('账本地址 ' + address.origin));

