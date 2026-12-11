import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { withhold } from './tax.mjs';

export const KINDS = { cash: '现金', invest: '投资', card: '信用卡', receivable: '应收' };
export const LABELS = { verified: '已验证', self_reported: '本人陈述', pending: '待确认', research: '研究快照', principle: '既定原则' };
export const CATEGORIES = ['餐饮', '购物', '交通', '住房', '订阅', '医疗', '娱乐', '人情', '其他'];
export const PAYSLIP_KINDS = { salary: '工资', overtime: '加班费', bonus: '奖金' };
export const REPEATS = { '': '不重复', monthly: '每月', quarterly: '每季度', yearly: '每年' };
const MONEY_FIELDS = ['gross', 'base', 'performance', 'incentive', 'overtime', 'social', 'special_cum', 'tax', 'net'];

export class InputError extends Error {}
export function check(valid, message) {
  if (!valid) throw new InputError(message);
}

export function money(value, { signed = false } = {}) {
  const text = typeof value === 'number' && Number.isFinite(value) ? value.toFixed(2) : value;
  check(typeof text === 'string', '金额格式有误');
  const clean = text.replace(/[,，¥￥\s]/g, '').replace(/^A\$/, '');
  check((signed ? /^-?\d{1,10}(\.\d{1,2})?$/ : /^\d{1,10}(\.\d{1,2})?$/).test(clean), '金额格式有误');
  const negative = clean.startsWith('-');
  const [whole, fraction = ''] = clean.replace('-', '').split('.');
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return negative ? -amount : amount;
}

export const yuan = cents => (cents / 100).toFixed(2);

export function day(value, message = '日期无效') {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value), message);
  const instant = new Date(value + 'T00:00:00Z');
  check(Number.isFinite(+instant) && instant.toISOString().slice(0, 10) === value, message);
  return value;
}

export function month(value) {
  check(typeof value === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(value), '月份无效');
  return value;
}

export function text(value, max, message = '文字格式有误') {
  check(typeof value === 'string' && value.trim().length <= max, message);
  return value.trim();
}

export function today(zone = 'Asia/Shanghai') {
  return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date());
}

const daysBetween = (from, to) => Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000);

function addMonths(value, count) {
  const [y, m, d] = value.split('-').map(Number);
  const target = new Date(Date.UTC(y, m - 1 + count, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 3000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'AUD')),
      kind TEXT NOT NULL CHECK(kind IN ('cash', 'invest', 'card', 'receivable')),
      archived INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshots (
      id TEXT PRIMARY KEY, day TEXT NOT NULL UNIQUE, note TEXT NOT NULL DEFAULT ''
    ) STRICT;
    CREATE TABLE IF NOT EXISTS snapshot_items (
      snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE,
      account_id TEXT NOT NULL REFERENCES accounts(id),
      amount INTEGER NOT NULL,
      PRIMARY KEY(snapshot_id, account_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS payslips (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('salary', 'overtime', 'bonus')),
      month TEXT NOT NULL, paid_on TEXT NOT NULL,
      gross INTEGER, base INTEGER, performance INTEGER, incentive INTEGER, overtime INTEGER,
      social INTEGER, special_cum INTEGER, tax INTEGER, net INTEGER NOT NULL,
      months INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'verified', note TEXT NOT NULL DEFAULT '',
      doc_id TEXT, UNIQUE(kind, month, paid_on)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS one_offs (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, item TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK(amount > 0), currency TEXT NOT NULL CHECK(currency IN ('CNY', 'AUD')),
      doc_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS card_items (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
      day TEXT NOT NULL, merchant TEXT NOT NULL, amount INTEGER NOT NULL,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'AUD')), category TEXT NOT NULL,
      one_off INTEGER NOT NULL DEFAULT 0, doc_id TEXT, fingerprint TEXT NOT NULL UNIQUE
    ) STRICT;
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY, created TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'other',
      status TEXT NOT NULL CHECK(status IN ('processing', 'pending', 'done', 'dismissed', 'failed')),
      input TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '{}'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY, doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
      mime TEXT NOT NULL, data BLOB NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, due TEXT,
      repeat TEXT NOT NULL DEFAULT '' CHECK(repeat IN ('', 'monthly', 'quarterly', 'yearly')),
      priority INTEGER NOT NULL DEFAULT 0, done TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT NOT NULL,
      label TEXT NOT NULL CHECK(label IN ('verified', 'self_reported', 'pending', 'research', 'principle')),
      position INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS payslips_paid ON payslips(paid_on);
    CREATE INDEX IF NOT EXISTS card_items_day ON card_items(day);
    CREATE INDEX IF NOT EXISTS docs_created ON docs(created DESC);
    UPDATE docs SET status = 'failed', summary = '识别中断，请重试' WHERE status = 'processing';
  `);
  const defaults = { ef_target: '4500000', aud_rate: '4.6', special_monthly: '0' };
  const putDefault = db.prepare('INSERT OR IGNORE INTO settings VALUES (?, ?)');
  for (const [key, value] of Object.entries(defaults)) putDefault.run(key, value);

  const q = sql => db.prepare(sql);
  const sql = {
    accounts: q('SELECT * FROM accounts ORDER BY archived, rowid'),
    account: q('SELECT * FROM accounts WHERE id = ?'),
    accountByName: q('SELECT * FROM accounts WHERE name = ?'),
    insertAccount: q('INSERT INTO accounts (id, name, currency, kind) VALUES (?, ?, ?, ?)'),
    updateAccount: q('UPDATE accounts SET name = ?, currency = ?, kind = ?, archived = ? WHERE id = ?'),
    snapshots: q('SELECT * FROM snapshots ORDER BY day'),
    snapshotByDay: q('SELECT * FROM snapshots WHERE day = ?'),
    snapshotItems: q('SELECT * FROM snapshot_items'),
    itemsFor: q('SELECT account_id, amount FROM snapshot_items WHERE snapshot_id = ?'),
    balanceAsOf: q(`SELECT i.amount FROM snapshot_items i JOIN snapshots s ON s.id = i.snapshot_id
      WHERE i.account_id = ? AND s.day <= ? ORDER BY s.day DESC LIMIT 1`),
    insertSnapshot: q('INSERT INTO snapshots (id, day, note) VALUES (?, ?, ?)'),
    noteSnapshot: q('UPDATE snapshots SET note = ? WHERE id = ?'),
    putItem: q('INSERT OR REPLACE INTO snapshot_items VALUES (?, ?, ?)'),
    deleteSnapshot: q('DELETE FROM snapshots WHERE id = ?'),
    payslips: q('SELECT * FROM payslips ORDER BY paid_on, rowid'),
    payslipsInYear: q("SELECT * FROM payslips WHERE substr(paid_on, 1, 4) = ? AND id <> ? ORDER BY paid_on, rowid"),
    insertPayslip: q(`INSERT INTO payslips (id, kind, month, paid_on, gross, base, performance, incentive, overtime,
      social, special_cum, tax, net, months, status, note, doc_id)
      VALUES (:id, :kind, :month, :paid_on, :gross, :base, :performance, :incentive, :overtime,
      :social, :special_cum, :tax, :net, :months, :status, :note, :doc_id)
      ON CONFLICT(kind, month, paid_on) DO UPDATE SET gross = excluded.gross, base = excluded.base,
      performance = excluded.performance, incentive = excluded.incentive, overtime = excluded.overtime,
      social = excluded.social, special_cum = excluded.special_cum, tax = excluded.tax, net = excluded.net,
      months = excluded.months, status = excluded.status, note = excluded.note, doc_id = excluded.doc_id`),
    deletePayslip: q('DELETE FROM payslips WHERE id = ?'),
    oneOffs: q('SELECT * FROM one_offs ORDER BY day DESC, rowid DESC'),
    insertOneOff: q('INSERT INTO one_offs VALUES (?, ?, ?, ?, ?, ?)'),
    deleteOneOff: q('DELETE FROM one_offs WHERE id = ?'),
    fingerprint: q('SELECT 1 FROM card_items WHERE fingerprint = ?'),
    insertCardItem: q(`INSERT INTO card_items (id, account_id, day, merchant, amount, currency, category, one_off, doc_id, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    cardMonths: q("SELECT substr(day, 1, 7) AS month, category, currency, SUM(amount) AS amount, COUNT(*) AS count FROM card_items GROUP BY month, category, currency ORDER BY month DESC"),
    docs: q('SELECT id, created, kind, status, input, summary FROM docs ORDER BY created DESC LIMIT ?'),
    doc: q('SELECT * FROM docs WHERE id = ?'),
    insertDoc: q('INSERT INTO docs (id, created, kind, status, input) VALUES (?, ?, ?, ?, ?)'),
    updateDoc: q('UPDATE docs SET kind = ?, status = ?, summary = ?, result = ? WHERE id = ?'),
    deleteDoc: q('DELETE FROM docs WHERE id = ?'),
    insertFile: q('INSERT INTO files VALUES (?, ?, ?, ?)'),
    fileIds: q('SELECT id, mime FROM files WHERE doc_id = ? ORDER BY rowid'),
    file: q('SELECT * FROM files WHERE id = ?'),
    firstFiles: q('SELECT doc_id, MIN(id) AS id FROM files GROUP BY doc_id'),
    todos: q('SELECT * FROM todos ORDER BY done IS NOT NULL, priority DESC, due IS NULL, due, rowid'),
    todo: q('SELECT * FROM todos WHERE id = ?'),
    insertTodo: q('INSERT INTO todos (id, title, due, repeat, priority) VALUES (?, ?, ?, ?, ?)'),
    updateTodo: q('UPDATE todos SET title = ?, due = ?, repeat = ?, priority = ?, done = ? WHERE id = ?'),
    deleteTodo: q('DELETE FROM todos WHERE id = ?'),
    notes: q('SELECT * FROM notes ORDER BY position, rowid'),
    upsertNote: q(`INSERT INTO notes (id, title, body, label, position) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET title = excluded.title, body = excluded.body, label = excluded.label`),
    deleteNote: q('DELETE FROM notes WHERE id = ?'),
    settings: q('SELECT * FROM settings'),
    putSetting: q('INSERT OR REPLACE INTO settings VALUES (?, ?)'),
  };

  function transaction(work) {
    if (db.isTransaction) return work();
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function settings() {
    const raw = Object.fromEntries(sql.settings.all().map(row => [row.key, row.value]));
    return {
      ef_target: Number(raw.ef_target), aud_rate: Number(raw.aud_rate),
      special_monthly: Number(raw.special_monthly),
    };
  }

  function saveSettings(data) {
    const values = {
      ef_target: money(data.ef_target),
      aud_rate: Number(text(String(data.aud_rate), 8)),
      special_monthly: money(data.special_monthly),
    };
    check(values.aud_rate > 0 && values.aud_rate < 100, '汇率无效');
    transaction(() => {
      for (const [key, value] of Object.entries(values)) sql.putSetting.run(key, String(value));
    });
  }

  // 账户
  function accounts() {
    return sql.accounts.all();
  }

  function createAccount({ name, currency, kind }) {
    const clean = text(name, 24);
    check(clean, '请输入账户名称');
    check(['CNY', 'AUD'].includes(currency), '请选择币种');
    check(Object.hasOwn(KINDS, kind), '请选择账户类型');
    check(!sql.accountByName.get(clean), '已有同名账户');
    const id = randomUUID();
    sql.insertAccount.run(id, clean, currency, kind);
    return id;
  }

  function updateAccount(data) {
    const existing = sql.account.get(data.id);
    check(existing, '账户不存在');
    const name = text(data.name, 24);
    check(name, '请输入账户名称');
    const other = sql.accountByName.get(name);
    check(!other || other.id === existing.id, '已有同名账户');
    check(['CNY', 'AUD'].includes(data.currency) && Object.hasOwn(KINDS, data.kind), '账户设置无效');
    sql.updateAccount.run(name, data.currency, data.kind, data.archived ? 1 : 0, existing.id);
  }

  function balanceAsOf(accountId, asOf) {
    return sql.balanceAsOf.get(accountId, asOf)?.amount ?? 0;
  }

  // 快照：同一天合并；没给到的账户沿用当天之前的最近余额，这样每份快照都是完整的。
  function saveSnapshot({ day: when, items, note = '' }) {
    const snapshotDay = day(when, '请选择日期');
    const given = new Map(items.map(item => [item.account, item.amount]));
    return transaction(() => {
      let snapshot = sql.snapshotByDay.get(snapshotDay);
      if (!snapshot) {
        snapshot = { id: randomUUID(), day: snapshotDay };
        sql.insertSnapshot.run(snapshot.id, snapshotDay, note);
      } else if (note) {
        sql.noteSnapshot.run(note, snapshot.id);
      }
      const current = new Map(sql.itemsFor.all(snapshot.id).map(row => [row.account_id, row.amount]));
      for (const account of accounts()) {
        if (account.archived && !given.has(account.id) && !current.has(account.id)) continue;
        const amount = given.get(account.id) ?? current.get(account.id) ?? balanceAsOf(account.id, snapshotDay);
        sql.putItem.run(snapshot.id, account.id, amount);
      }
      return snapshot.id;
    });
  }

  function snapshots() {
    const items = Map.groupBy(sql.snapshotItems.all(), row => row.snapshot_id);
    const { aud_rate: rate } = settings();
    const byId = new Map(accounts().map(account => [account.id, account]));
    return sql.snapshots.all().map(snapshot => {
      const balances = Object.fromEntries((items.get(snapshot.id) ?? []).map(row => [row.account_id, row.amount]));
      let net = 0;
      let emergency = 0;
      let aud = 0;
      for (const [id, amount] of Object.entries(balances)) {
        const account = byId.get(id);
        if (account.currency === 'AUD') {
          aud += amount;
          net += Math.round(amount * rate);
        } else {
          net += amount;
          if (account.kind === 'cash' || account.kind === 'card') emergency += amount;
        }
      }
      return { ...snapshot, balances, net, emergency, aud };
    });
  }

  // 工资条
  function payslipDefaults(slip, others) {
    const year = slip.paid_on.slice(0, 4);
    const sameYear = others.filter(item => item.paid_on.slice(0, 4) === year && item.paid_on <= slip.paid_on);
    const months = new Set(sameYear.filter(item => item.kind === 'salary').map(item => item.month));
    if (slip.kind === 'salary') months.add(slip.month);
    const previous = sameYear.at(-1);
    const { special_monthly } = settings();
    return {
      months: Math.max(1, months.size),
      special_cum: slip.kind === 'salary'
        ? (previous?.special_cum ?? 0) + special_monthly
        : previous?.special_cum ?? 0,
    };
  }

  function payslipCheck(slip) {
    const others = sql.payslipsInYear.all(slip.paid_on.slice(0, 4), slip.id ?? '');
    const prior = others.filter(item => item.paid_on <= slip.paid_on
      && !(item.kind === slip.kind && item.month === slip.month && item.paid_on === slip.paid_on));
    const filled = { ...payslipDefaults(slip, prior), ...Object.fromEntries(
      ['months', 'special_cum'].filter(key => Number.isInteger(slip[key])).map(key => [key, slip[key]])) };
    const gross = slip.gross ?? [slip.base, slip.performance, slip.incentive, slip.overtime]
      .reduce((sum, value) => sum + (value ?? 0), 0);
    const social = slip.social ?? (slip.tax !== null && slip.tax !== undefined && slip.gross ? slip.gross - slip.tax - slip.net : 0);
    const rows = prior.map(item => ({ gross: item.gross ?? item.net + (item.tax ?? 0) + (item.social ?? 0),
      social: item.social ?? 0, months: item.months, special_cum: item.special_cum ?? 0, tax: item.tax ?? undefined }));
    const expected = withhold([...rows, { gross, social, months: filled.months, special_cum: filled.special_cum }]).at(-1);
    const expectedNet = gross - social - expected;
    return { ...filled, gross, social, expected_tax: expected, expected_net: expectedNet,
      difference: slip.net - expectedNet };
  }

  function savePayslip(slip, docId = null) {
    const checked = payslipCheck(slip);
    const row = {
      id: randomUUID(), kind: slip.kind, month: slip.month, paid_on: slip.paid_on,
      base: slip.base ?? null, performance: slip.performance ?? null, incentive: slip.incentive ?? null,
      overtime: slip.overtime ?? null, tax: slip.tax ?? null, net: slip.net,
      gross: checked.gross, social: checked.social, months: checked.months, special_cum: checked.special_cum,
      status: slip.status ?? 'verified', note: slip.note ?? '', doc_id: docId,
    };
    sql.insertPayslip.run(row);
  }

  function payslips() {
    const all = sql.payslips.all();
    return all.map(slip => {
      const prior = all.filter(item => item !== slip && item.paid_on.slice(0, 4) === slip.paid_on.slice(0, 4)
        && (item.paid_on < slip.paid_on || (item.paid_on === slip.paid_on && all.indexOf(item) < all.indexOf(slip))));
      const rows = [...prior, slip].map(item => ({ gross: item.gross ?? 0, social: item.social ?? 0,
        months: item.months, special_cum: item.special_cum ?? 0, tax: item.tax ?? undefined }));
      const expected = withhold(rows).at(-1);
      return { ...slip, expected_tax: expected, expected_net: (slip.gross ?? 0) - (slip.social ?? 0) - expected };
    });
  }

  // 一次性支出与信用卡账单
  function addOneOff({ day: when, item, amount, currency = 'CNY' }, docId = null) {
    const name = text(item, 40);
    check(name, '请写明是什么');
    check(amount > 0, '金额须大于零');
    check(['CNY', 'AUD'].includes(currency), '币种无效');
    sql.insertOneOff.run(randomUUID(), day(when), name, amount, currency, docId);
  }

  const cardFingerprint = (accountId, item) =>
    createHash('sha256').update([accountId, item.day, item.amount, item.merchant].join('|')).digest('hex');

  function cardDuplicates(accountId, items) {
    return items.filter(item => sql.fingerprint.get(cardFingerprint(accountId, item))).length;
  }

  function addCardItems(accountId, items, docId = null) {
    const account = sql.account.get(accountId);
    check(account?.kind === 'card', '请选择信用卡账户');
    let added = 0;
    for (const item of items) {
      const fingerprint = cardFingerprint(accountId, item);
      if (sql.fingerprint.get(fingerprint)) continue;
      sql.insertCardItem.run(randomUUID(), accountId, item.day, item.merchant, item.amount, item.currency,
        item.category, item.one_off ? 1 : 0, docId, fingerprint);
      if (item.one_off && item.amount > 0) addOneOff({ day: item.day, item: item.merchant, amount: item.amount, currency: item.currency }, docId);
      added += 1;
    }
    return { added, skipped: items.length - added };
  }

  // 待办
  function todos() {
    return sql.todos.all();
  }

  function addTodo({ title, due = null, repeat = '', priority = 0 }) {
    const clean = text(title, 60);
    check(clean, '请写下要做的事');
    check(Object.hasOwn(REPEATS, repeat), '重复方式无效');
    check(!repeat || due, '重复的待办需要日期');
    sql.insertTodo.run(randomUUID(), clean, due ? day(due) : null, repeat, priority ? 1 : 0);
  }

  function updateTodo(data) {
    const todo = sql.todo.get(data.id);
    check(todo, '待办不存在');
    const title = data.title === undefined ? todo.title : text(data.title, 60);
    const due = data.due === undefined ? todo.due : data.due ? day(data.due) : null;
    const repeat = data.repeat ?? todo.repeat;
    check(Object.hasOwn(REPEATS, repeat) && (!repeat || due), '重复的待办需要日期');
    const priority = data.priority === undefined ? todo.priority : data.priority ? 1 : 0;
    if (data.done && repeat) {
      const step = { monthly: 1, quarterly: 3, yearly: 12 }[repeat];
      let next = addMonths(due, step);
      while (next <= today()) next = addMonths(next, step);
      sql.updateTodo.run(title, next, repeat, priority, null, todo.id);
      return;
    }
    const done = data.done === undefined ? todo.done : data.done ? today() : null;
    sql.updateTodo.run(title, due, repeat, priority, done, todo.id);
  }

  // 笔记
  function saveNote(data) {
    const title = text(data.title, 40);
    check(title, '请输入标题');
    check(Object.hasOwn(LABELS, data.label), '请选择信息状态');
    const id = data.id && sql.notes.all().some(note => note.id === data.id) ? data.id : randomUUID();
    sql.upsertNote.run(id, title, text(data.body, 4000), data.label, sql.notes.all().length);
    return id;
  }

  // 归档
  function createDoc(input, files) {
    const id = randomUUID();
    transaction(() => {
      sql.insertDoc.run(id, new Date().toISOString(), 'other', 'processing', input);
      for (const file of files) sql.insertFile.run(randomUUID(), id, file.mime, file.data);
    });
    return id;
  }

  function updateDoc(id, { kind, status, summary, result }) {
    sql.updateDoc.run(kind, status, summary, JSON.stringify(result), id);
  }

  function getDoc(id) {
    const doc = sql.doc.get(id);
    if (!doc) return null;
    return { ...doc, result: JSON.parse(doc.result), files: sql.fileIds.all(id).map(file => file.id) };
  }

  function docs(limit = 100) {
    const thumbs = new Map(sql.firstFiles.all().map(row => [row.doc_id, row.id]));
    return sql.docs.all(limit).map(doc => ({ ...doc, thumb: thumbs.get(doc.id) ?? null }));
  }

  // 分析
  function periods(list = snapshots()) {
    const slips = sql.payslips.all();
    const offs = sql.oneOffs.all();
    const { aud_rate: rate } = settings();
    const cny = item => item.currency === 'AUD' ? Math.round(item.amount * rate) : item.amount;
    const result = [];
    for (let index = 1; index < list.length; index += 1) {
      const from = list[index - 1];
      const to = list[index];
      const within = value => value > from.day && value <= to.day;
      const income = slips.filter(slip => within(slip.paid_on)).reduce((sum, slip) => sum + slip.net, 0);
      const oneOff = offs.filter(item => within(item.day)).reduce((sum, item) => sum + cny(item), 0);
      const spend = from.net + income - to.net;
      result.push({ from: from.day, to: to.day, days: daysBetween(from.day, to.day), income, spend,
        one_off: oneOff, regular: spend - oneOff });
    }
    return result;
  }

  function dashboard(now = today()) {
    const list = snapshots();
    const latest = list.at(-1) ?? null;
    const previous = list.at(-2) ?? null;
    const spans = periods(list);
    const window = [];
    for (const period of spans.toReversed()) {
      window.push(period);
      if (window.reduce((sum, item) => sum + item.days, 0) >= 28) break;
    }
    const windowDays = window.reduce((sum, item) => sum + item.days, 0);
    const regular = window.reduce((sum, item) => sum + item.regular, 0);
    const { ef_target: target } = settings();
    let eta = null;
    if (latest) {
      const start = list.find(item => daysBetween(item.day, latest.day) <= 90 && item !== latest);
      if (start && latest.emergency < target) {
        const perDay = (latest.emergency - start.emergency) / daysBetween(start.day, latest.day);
        if (perDay > 0) {
          const date = new Date(Date.parse(latest.day) + Math.ceil((target - latest.emergency) / perDay) * 86_400_000);
          eta = date.toISOString().slice(0, 7);
        }
      }
    }
    const soon = new Date(Date.parse(now) + 14 * 86_400_000).toISOString().slice(0, 10);
    const rank = todo => todo.due && todo.due < now ? 0 : todo.priority ? 1 : todo.due && todo.due <= soon ? 2 : 3;
    const openTodos = todos().filter(todo => !todo.done)
      .map((todo, index) => ({ todo, index })).sort((a, b) => rank(a.todo) - rank(b.todo) || a.index - b.index)
      .map(({ todo }) => todo);
    return {
      today: now,
      latest: latest && { day: latest.day, net: latest.net, aud: latest.aud, emergency: latest.emergency,
        days_ago: daysBetween(latest.day, now), change: previous ? latest.net - previous.net : null },
      spending: windowDays ? {
        from: window.at(-1).from, to: window[0].to, days: windowDays,
        monthly: Math.round(regular / windowDays * 30.4),
        one_off: window.reduce((sum, item) => sum + item.one_off, 0),
      } : null,
      emergency: { current: latest?.emergency ?? 0, target, eta },
      todos: openTodos.slice(0, 3).map(todo => ({ ...todo, overdue: Boolean(todo.due && todo.due < now) })),
      todo_count: openTodos.length,
      pending_docs: docs(20).filter(doc => doc.status === 'pending').length,
    };
  }

  function details() {
    const list = snapshots();
    return {
      snapshots: list.map(({ day: when, net, emergency, aud }) => ({ day: when, net, emergency, aud })),
      periods: periods(list).toReversed(),
      payslips: payslips().toReversed(),
      one_offs: sql.oneOffs.all(),
      card: sql.cardMonths.all(),
    };
  }

  function contextPack(now = today()) {
    const fmt = cents => (cents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    const { aud_rate: rate, ef_target: target } = settings();
    const list = snapshots();
    const latest = list.at(-1);
    const byId = new Map(accounts().map(account => [account.id, account]));
    const lines = [`# 个人财务上下文包（截至 ${now}）`, '',
      '> 新开 AI 会话时整份贴入。请基于这些信息做计算、核对新数据、提醒我别违反自己的纪律；除非我明确要求，不要给新的投资研究或配置建议。', ''];
    if (latest) {
      lines.push(`## 当前资产（${latest.day} 快照）`, '| 账户 | 类型 | 余额 |', '|---|---|---|');
      for (const [id, amount] of Object.entries(latest.balances)) {
        const account = byId.get(id);
        if ((account.archived || account.kind === 'receivable') && !amount) continue;
        lines.push(`| ${account.name} | ${KINDS[account.kind]} | ${fmt(amount)} ${account.currency === 'AUD' ? 'AUD' : ''} |`);
      }
      lines.push(`| 净资产 | | 约 ${fmt(latest.net)} 人民币${latest.aud ? `（澳币按 ${rate} 折算）` : ''} |`, '');
      lines.push('## 应急金', `目标 ${fmt(target)}，口径 = 人民币现金 − 信用卡欠款，不含投资和澳币。当前 ${fmt(latest.emergency)}。`, '');
    }
    const spans = periods(list).slice(-4).toReversed();
    if (spans.length) {
      lines.push('## 花销（按快照倒推：上次净资产 + 期间到手收入 − 本次净资产）');
      for (const span of spans) {
        lines.push(`- ${span.from} → ${span.to}（${span.days} 天）：花销 ${fmt(span.spend)}，其中一次性 ${fmt(span.one_off)}；期间到手收入 ${fmt(span.income)}`);
      }
      lines.push('');
    }
    const offs = sql.oneOffs.all().filter(item => daysBetween(item.day, now) <= 183);
    if (offs.length) {
      lines.push('## 一次性支出（近半年）', ...offs.map(item => `- ${item.day} ${item.item} ${fmt(item.amount)}${item.currency === 'AUD' ? ' AUD' : ''}`), '');
    }
    const slips = payslips().slice(-6).toReversed();
    if (slips.length) {
      lines.push('## 最近工资条', '| 月份 | 类型 | 发放日 | 应发 | 个税 | 实发 | 引擎核对 |', '|---|---|---|---|---|---|---|');
      for (const slip of slips) {
        const diff = slip.net - slip.expected_net;
        lines.push(`| ${slip.month} | ${PAYSLIP_KINDS[slip.kind]} | ${slip.paid_on} | ${fmt(slip.gross ?? 0)} | ${slip.tax === null ? '—' : fmt(slip.tax)} | ${fmt(slip.net)} | ${diff ? `差 ${fmt(diff)}` : '一致'} |`);
      }
      lines.push('');
    }
    const card = sql.cardMonths.all();
    if (card.length) {
      const lastMonth = card[0].month;
      lines.push(`## 信用卡账单分类（${lastMonth}）`, ...card.filter(row => row.month === lastMonth)
        .map(row => `- ${row.category}：${fmt(row.amount)}${row.currency === 'AUD' ? ' AUD' : ''}（${row.count} 笔）`), '');
    }
    for (const note of sql.notes.all()) lines.push(`## ${note.title}（${LABELS[note.label]}）`, note.body, '');
    const open = todos().filter(todo => !todo.done);
    if (open.length) {
      lines.push('## 待办', ...open.map((todo, index) => `${index + 1}. ${todo.priority ? '**' : ''}${todo.title}${todo.priority ? '**' : ''}${todo.due ? `（${todo.due}${todo.repeat ? ' 起' + REPEATS[todo.repeat] : ''}）` : ''}`), '');
    }
    return lines.join('\n');
  }

  return {
    db, transaction, settings, saveSettings, accounts, createAccount, updateAccount, balanceAsOf,
    saveSnapshot, snapshots, deleteSnapshot: id => sql.deleteSnapshot.run(id),
    payslipCheck, savePayslip, payslips, deletePayslip: id => sql.deletePayslip.run(id),
    addOneOff, deleteOneOff: id => sql.deleteOneOff.run(id), oneOffs: () => sql.oneOffs.all(),
    cardDuplicates, addCardItems,
    todos, addTodo, updateTodo, deleteTodo: id => sql.deleteTodo.run(id),
    notes: () => sql.notes.all(), saveNote, deleteNote: id => sql.deleteNote.run(id),
    createDoc, updateDoc, getDoc, docs, deleteDoc: id => sql.deleteDoc.run(id), file: id => sql.file.get(id),
    periods, dashboard, details, contextPack,
  };
}
