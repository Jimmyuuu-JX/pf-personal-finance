import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { openStore } from '../store.mjs';

test('净资产只加人民币余额，澳币原数单独给出，不出推算的数', () => {
  const store = openStore(':memory:');
  const add = (name, kind, currency = 'CNY') => store.createAccount({ name, currency, kind });
  const ids = [add('支付宝', 'cash'), add('基金', 'invest'), add('信用卡', 'card'), add('别人欠我', 'receivable'), add('澳币', 'cash', 'AUD')];
  store.saveSnapshot({ day: '2026-12-12', items: [100000, 30000, -1500, 40000, 17622].map((amount, i) => ({ account: ids[i], amount })) });
  const { latest, emergency, spending } = store.dashboard('2026-12-12');
  assert.deepEqual([latest.emergency, latest.invest, latest.receivable, latest.net, latest.aud], [98500, 30000, 40000, 168500, 17622]);
  assert.deepEqual(emergency, { current: 98500, target: 4500000 });
  assert.equal(spending, undefined);
  assert.doesNotMatch(store.contextPack('2026-12-12'), /花销|按 [\d.]+ 折算|约 \d/);
});

test('同一天同商户同金额的几笔都记下，同一份账单再导一次整份认出', () => {
  const store = openStore(':memory:');
  const card = store.createAccount({ name: '信用卡', currency: 'CNY', kind: 'card' });
  const items = [
    { day: '2026-10-09', merchant: '健身房', amount: 8800, currency: 'CNY', category: '娱乐' },
    { day: '2026-10-09', merchant: '健身房', amount: 8800, currency: 'CNY', category: '娱乐' },
    { day: '2026-10-05', merchant: '共享单车', amount: 150, currency: 'CNY', category: '交通' },
  ];
  assert.equal(store.cardDuplicates(card, items), 0);
  assert.deepEqual(store.addCardItems(card, items), { added: 3, skipped: 0 });
  assert.equal(store.cardDuplicates(card, items), 3);
  assert.deepEqual(store.addCardItems(card, items), { added: 0, skipped: 3 });
});

test('首页仅返回最近十二次走势，仍能找到很早的待确认资料', () => {
  const store = openStore(':memory:');
  const account = store.createAccount({ name: '余额宝', currency: 'CNY', kind: 'cash' });
  for (let i = 1; i <= 15; i++) {
    store.saveSnapshot({ day: '2026-10-' + String(i).padStart(2, '0'), items: [{ account, amount: i * 51 }] });
  }
  const pending = store.createDoc('待确认', 0);
  store.updateDoc(pending, { kind: 'other', status: 'pending', summary: '', result: {} });
  for (let i = 0; i < 205; i++) store.createDoc('新资料', 0);
  const d = store.dashboard('2026-10-15');
  assert.equal(d.pending_docs, 1);
  assert.equal(d.pending_id, pending);
  assert.equal(d.latest.change, 51);
  assert.deepEqual(d.recent, store.details().snapshots.slice(-12).map(({ day, net }) => ({ day, net })));
});

test('同卡同日同商户同金额按币种去重，兼容已有澳币记录', () => {
  const store = openStore(':memory:');
  const card = store.createAccount({ name: '双币卡', currency: 'CNY', kind: 'card' });
  const cny = { day: '2026-12-10', merchant: '超市', amount: 1200, currency: 'CNY', category: '购物' };
  const aud = { ...cny, currency: 'AUD' };
  const legacy = createHash('sha256').update([card, aud.day, aud.amount, aud.merchant].join('|')).digest('hex');
  store.db.prepare('INSERT INTO card_items VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)')
    .run('old', card, aud.day, aud.merchant, aud.amount, aud.currency, aud.category, legacy);
  assert.equal(store.cardDuplicates(card, [aud]), 1);
  assert.equal(store.cardDuplicates(card, [cny]), 0);
  assert.deepEqual(store.addCardItems(card, [cny, aud]), { added: 1, skipped: 1 });
  assert.deepEqual(store.addCardItems(card, [aud, cny]), { added: 0, skipped: 2 });
  assert.equal(store.cardDuplicates(card, [aud, aud, cny, cny]), 2);
});

test('工资核对按年份重新累计，同日按写入顺序计算', () => {
  const s = openStore(':memory:');
  for (const paid_on of ['2025-12-30', '2026-01-10', '2026-01-10']) {
    const kind = s.payslips().length === 2 ? 'bonus' : 'salary';
    s.savePayslip({ kind, paid_on, month: paid_on.slice(0, 7), gross: 1000000, net: 985000, social: 0, tax: 15000 });
  }
  assert.deepEqual(s.payslips().map(x => x.expected_tax), [15000, 15000, 30000]);
  assert.equal(s.dashboard().payslip.difference, 15000);
});

test('双币账单写入的指纹能被回退版本按原顺序重导识别', () => {
  const store = openStore(':memory:');
  const card = store.createAccount({ name: '信用卡', currency: 'CNY', kind: 'card' });
  const payment = { day: '2026-12-01', merchant: '超市', amount: 1200, currency: 'CNY', category: '购物' };
  const foreign = { ...payment, currency: 'AUD' };
  store.addCardItems(card, [payment]);
  assert.deepEqual(store.addCardItems(card, [foreign, payment, foreign]), { added: 2, skipped: 1 });
  const key = [card, payment.day, payment.amount, payment.merchant];
  const existing = store.db.prepare('SELECT 1 FROM card_items WHERE fingerprint = ?');
  for (const nth of [0, 1, 2]) {
    const fingerprint = createHash('sha256').update((nth ? [...key, nth] : key).join('|')).digest('hex');
    assert.ok(existing.get(fingerprint), '旧版未识别第 ' + (nth + 1) + ' 笔');
  }
});
