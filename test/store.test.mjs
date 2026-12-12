import assert from 'node:assert/strict';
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
