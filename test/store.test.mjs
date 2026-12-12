import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openStore } from '../store.mjs';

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
