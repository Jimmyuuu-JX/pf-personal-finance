import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { withhold } from './tax.mjs';

export const KINDS = { cash: '现金', invest: '投资', card: '信用卡', receivable: '待收回' };
export const CATEGORIES = ['餐饮', '购物', '交通', '住房', '订阅', '医疗', '娱乐', '人情', '其他'];
export const PAYSLIP_KINDS = { salary: '工资', overtime: '加班费', bonus: '奖金' };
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
    CREATE TABLE IF NOT EXISTS card_items (
      id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id),
      day TEXT NOT NULL, merchant TEXT NOT NULL, amount INTEGER NOT NULL,
      currency TEXT NOT NULL CHECK(currency IN ('CNY', 'AUD')), category TEXT NOT NULL,
      doc_id TEXT, fingerprint TEXT NOT NULL UNIQUE
    ) STRICT;
    -- 扔进来的图片只在识别时留在内存里，不落盘；images 只记张数。
    CREATE TABLE IF NOT EXISTS docs (
      id TEXT PRIMARY KEY, created TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'other',
      status TEXT NOT NULL CHECK(status IN ('processing', 'pending', 'done', 'dismissed', 'failed')),
      input TEXT NOT NULL DEFAULT '', images INTEGER NOT NULL DEFAULT 0,
      summary TEXT NOT NULL DEFAULT '', result TEXT NOT NULL DEFAULT '{}'
    ) STRICT;
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS payslips_paid ON payslips(paid_on);
    CREATE INDEX IF NOT EXISTS card_items_day ON card_items(day);
    CREATE INDEX IF NOT EXISTS docs_created ON docs(created DESC);
    UPDATE docs SET status = 'failed', summary = '识别中断' WHERE status = 'processing';
  `);
  const defaults = { ef_target: '4500000', special_monthly: '0' };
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
    recent: q('SELECT * FROM snapshots ORDER BY day DESC LIMIT 12'),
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
    latestYear: q(`SELECT * FROM payslips
      WHERE paid_on >= (SELECT substr(MAX(paid_on), 1, 4) || '-01-01' FROM payslips)
      ORDER BY paid_on, rowid`),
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
    cardCounts: q(`SELECT currency, COUNT(*) AS n FROM card_items
      WHERE account_id = ? AND day = ? AND amount = ? AND merchant = ? GROUP BY currency`),
    pendingCount: q("SELECT COUNT(*) AS n FROM docs WHERE status = 'pending'"),
    nextPending: q("SELECT id FROM docs WHERE status = 'pending' ORDER BY created DESC LIMIT 1"),
    insertCardItem: q(`INSERT INTO card_items (id, account_id, day, merchant, amount, currency, category, doc_id, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    cardMonths: q("SELECT substr(day, 1, 7) AS month, category, currency, SUM(amount) AS amount, COUNT(*) AS count FROM card_items GROUP BY month, category, currency ORDER BY month DESC"),
    docs: q('SELECT id, created, kind, status, input, images, summary FROM docs ORDER BY created DESC LIMIT ?'),
    doc: q('SELECT * FROM docs WHERE id = ?'),
    insertDoc: q('INSERT INTO docs (id, created, kind, status, input, images) VALUES (?, ?, ?, ?, ?, ?)'),
    updateDoc: q('UPDATE docs SET kind = ?, status = ?, summary = ?, result = ? WHERE id = ?'),
    deleteDoc: q('DELETE FROM docs WHERE id = ?'),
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
      ef_target: Number(raw.ef_target), special_monthly: Number(raw.special_monthly),
    };
  }

  function saveSettings(data) {
    const values = {
      ef_target: money(data.ef_target),
      special_monthly: money(data.special_monthly),
    };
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

  function snapshots(recent = false) {
    const rows = recent ? sql.recent.all().reverse() : sql.snapshots.all();
    const items = recent ? null : Map.groupBy(sql.snapshotItems.all(), row => row.snapshot_id);
    const byId = new Map(accounts().map(account => [account.id, account]));
    return rows.map(snapshot => {
      const entries = recent ? sql.itemsFor.all(snapshot.id) : items.get(snapshot.id) ?? [];
      const balances = Object.fromEntries(entries.map(row => [row.account_id, row.amount]));
      // 净资产只算人民币 = 现金（扣信用卡，即应急金口径）+ 投资 + 待收回；澳币不按估计汇率折算，单独列出。
      let emergency = 0;
      let invest = 0;
      let receivable = 0;
      let aud = 0;
      for (const [id, amount] of Object.entries(balances)) {
        const account = byId.get(id);
        if (account.currency === 'AUD') {
          aud += amount;
        } else if (account.kind === 'invest') {
          invest += amount;
        } else if (account.kind === 'receivable') {
          receivable += amount;
        } else {
          emergency += amount;
        }
      }
      const net = emergency + invest + receivable;
      return { ...snapshot, balances, net, emergency, invest, receivable, aud };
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

  function payslips(all = sql.payslips.all()) {
    const years = Map.groupBy(all, slip => slip.paid_on.slice(0, 4));
    return [...years.values()].flatMap(year => {
      const taxes = withhold(year.map(item => ({ gross: item.gross ?? 0, social: item.social ?? 0,
        months: item.months, special_cum: item.special_cum ?? 0, tax: item.tax ?? undefined })));
      return year.map((slip, i) => ({ ...slip, expected_tax: taxes[i],
        expected_net: (slip.gross ?? 0) - (slip.social ?? 0) - taxes[i] }));
    });
  }

  // 信用卡账单
  // 同一份账单里同一天、同商户、同金额的几笔是真的几笔，按出现次序区分；同一份账单再导一次仍能整份认出。
  function newCardItems(accountId, items) {
    const seen = new Map();
    return items.flatMap(item => {
      // 识别重复时按币种分别计数。落库时沿用旧版跨币种的连续序号，让回退版本也能识别。
      const fields = [accountId, item.day, item.amount, item.merchant];
      const key = fields.join('|');
      if (!seen.has(key)) {
        const counts = sql.cardCounts.all(...fields);
        seen.set(key, {
          remaining: new Map(counts.map(row => [row.currency, row.n])),
          next: counts.reduce((sum, row) => sum + row.n, 0),
        });
      }
      const entry = seen.get(key);
      const existing = entry.remaining.get(item.currency) ?? 0;
      if (existing) {
        entry.remaining.set(item.currency, existing - 1);
        return [];
      }
      const nth = entry.next++;
      const fingerprint = createHash('sha256').update(nth ? key + '|' + nth : key).digest('hex');
      return [{ item, fingerprint }];
    });
  }

  function cardDuplicates(accountId, items) {
    return items.length - newCardItems(accountId, items).length;
  }

  function addCardItems(accountId, items, docId = null) {
    return transaction(() => {
      const account = sql.account.get(accountId);
      check(account?.kind === 'card', '请选择信用卡账户');
      const fresh = newCardItems(accountId, items);
      for (const { item, fingerprint } of fresh) {
        sql.insertCardItem.run(randomUUID(), accountId, item.day, item.merchant, item.amount, item.currency,
          item.category, docId, fingerprint);
      }
      return { added: fresh.length, skipped: items.length - fresh.length };
    });
  }

  // 扔进来的记录
  function createDoc(input, images) {
    const id = randomUUID();
    sql.insertDoc.run(id, new Date().toISOString(), 'other', 'processing', input, images);
    return id;
  }

  function updateDoc(id, { kind, status, summary, result }) {
    sql.updateDoc.run(kind, status, summary, JSON.stringify(result), id);
  }

  function getDoc(id) {
    const doc = sql.doc.get(id);
    if (!doc) return null;
    return { ...doc, result: JSON.parse(doc.result) };
  }

  function docs(limit = 100) {
    return sql.docs.all(limit);
  }

  // 看板
  function dashboard(now = today()) {
    const list = snapshots(true);
    const latest = list.at(-1) ?? null;
    const previous = list.at(-2) ?? null;
    const slip = payslips(sql.latestYear.all()).at(-1);
    const { ef_target: target } = settings();
    // 只给能算准的数：余额相加和工资条核对。花销、攒满日期这类要靠推算的不给。
    return {
      today: now,
      latest: latest && { day: latest.day, net: latest.net, aud: latest.aud, emergency: latest.emergency,
        invest: latest.invest, receivable: latest.receivable,
        days_ago: daysBetween(latest.day, now), change: previous ? latest.net - previous.net : null },
      emergency: { current: latest?.emergency ?? 0, target },
      payslip: slip ? { month: slip.month, kind: slip.kind, paid_on: slip.paid_on, net: slip.net,
        difference: slip.net - slip.expected_net } : null,
      recent: list.map(({ day, net }) => ({ day, net })),
      pending_docs: sql.pendingCount.get().n,
      pending_id: sql.nextPending.get()?.id ?? null,
    };
  }

  function details() {
    const list = snapshots();
    return {
      snapshots: list.map(({ day: when, net, emergency, aud }) => ({ day: when, net, emergency, aud })),
      payslips: payslips().toReversed(),
      card: sql.cardMonths.all(),
    };
  }

  function contextPack(now = today()) {
    const fmt = cents => (cents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    const { ef_target: target } = settings();
    const latest = snapshots(true).at(-1);
    const byId = new Map(accounts().map(account => [account.id, account]));
    const lines = [`# 个人财务上下文包（截至 ${now}）`, '',
      '> 新开 AI 会话时整份贴入。请基于这些信息做计算、核对新数据；除非我明确要求，不要给新的投资研究或配置建议。', ''];
    if (latest) {
      lines.push(`## 当前资产（${latest.day} 快照）`, '| 账户 | 类型 | 余额 |', '|---|---|---|');
      for (const [id, amount] of Object.entries(latest.balances)) {
        const account = byId.get(id);
        if ((account.archived || account.kind === 'receivable') && !amount) continue;
        lines.push(`| ${account.name} | ${KINDS[account.kind]} | ${fmt(amount)} ${account.currency === 'AUD' ? 'AUD' : ''} |`);
      }
      lines.push(`| 人民币净资产 | | ${fmt(latest.net)} |`, '');
      if (latest.aud) lines.push(`澳币 ${fmt(latest.aud)} AUD，单独计，不含在人民币净资产里。`, '');
      lines.push('## 应急金', `目标 ${fmt(target)}，口径 = 人民币现金 − 信用卡欠款，不含投资和澳币。当前 ${fmt(latest.emergency)}。`, '');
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
    return lines.join('\n');
  }

  return {
    db, transaction, settings, saveSettings, accounts, createAccount, updateAccount, balanceAsOf,
    saveSnapshot, snapshots, deleteSnapshot: id => sql.deleteSnapshot.run(id),
    payslipCheck, savePayslip, payslips, deletePayslip: id => sql.deletePayslip.run(id),
    cardDuplicates, addCardItems,
    createDoc, updateDoc, getDoc, docs, deleteDoc: id => sql.deleteDoc.run(id),
    dashboard, details, contextPack,
  };
}
