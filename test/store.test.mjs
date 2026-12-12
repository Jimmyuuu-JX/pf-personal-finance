import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openStore } from '../store.mjs';

test('每月花销按最近约 3 个月平均，不被最近一段的偏差带跑', () => {
  const store = openStore(':memory:');
  const cash = store.createAccount({ name: '支付宝', currency: 'CNY', kind: 'cash' });
  for (const [day, amount] of [['2026-01-01', 100000], ['2026-03-02', 80000], ['2026-04-01', 70000], ['2026-04-11', 65000]]) {
    store.saveSnapshot({ day, items: [{ account: cash, amount }] });
  }
  const { spending } = store.dashboard('2026-04-11');
  assert.equal(spending.days, 100);
  assert.equal(spending.total, 35000);
  assert.equal(spending.monthly, Math.round(35000 / 100 * 30.4));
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
