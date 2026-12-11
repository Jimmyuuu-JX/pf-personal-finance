import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { cumulativeTax, overtimeGross, solveIncentive, withhold } from '../tax.mjs';

const y = value => Math.round(value * 100);

test('累计预扣法：跨档、同月补发、负数不预扣', () => {
  assert.equal(cumulativeTax(y(36000)), y(1080));
  assert.equal(cumulativeTax(y(36000.01)), y(3600) - y(2520));
  const taxes = withhold([
    { gross: y(20000), social: y(3000), months: 1, special_cum: y(2000) },
    { gross: y(20000), social: y(3000), months: 2, special_cum: y(4000) },
    { gross: y(50000), social: y(3000), months: 3, special_cum: y(6000) },
    { gross: y(3000), social: 0, months: 3, special_cum: y(6000) },
  ]);
  // 1 月：(20000-3000-5000-2000)×3% = 300；2 月累计 600；3 月累计 60000×10%-2520 = 3480；补发 63000 → 3780
  assert.deepEqual(taxes, [y(300), y(300), y(2880), y(300)]);
  assert.deepEqual(withhold([{ gross: y(4000), social: y(500), months: 1, special_cum: 0 }]), [0]);
});

test('已缴按工资条实扣累计', () => {
  const taxes = withhold([
    { gross: y(20000), social: y(3000), months: 1, special_cum: y(2000), tax: y(310) },
    { gross: y(20000), social: y(3000), months: 2, special_cum: y(4000) },
  ]);
  assert.deepEqual(taxes, [y(300), y(290)]);
});

test('加班费和倒推激励', () => {
  assert.equal(overtimeGross(y(21750), 1, 1), y(5000));
  const prior = [{ gross: y(20000), social: y(3000), months: 1, special_cum: 0 }];
  const base = { base: y(16000), performance: y(4000), social: y(3000), months: 2, special_cum: 0, prior };
  const gross = y(20000 + 6400);
  const tax = withhold([...prior, { gross, social: y(3000), months: 2, special_cum: 0 }]).at(-1);
  assert.equal(solveIncentive({ ...base, net: gross - y(3000) - tax }), y(6400));
});

// 本地放了真实工资条用例（private/，不进仓库）时一并验证。
const privateCases = new URL('../private/tax_test_cases.json', import.meta.url);
test('真实工资条用例', { skip: !existsSync(privateCases) && '没有 private/tax_test_cases.json' }, () => {
  const { cases } = JSON.parse(readFileSync(privateCases, 'utf8'));
  const payments = cases.map(item => ({ gross: y(item.gross), social: y(item.social), months: item.months, special_cum: y(item.special_cum) }));
  withhold(payments).forEach((tax, index) => {
    assert.equal(tax, y(cases[index].expect_tax), cases[index].id);
    assert.equal(payments[index].gross - payments[index].social - tax, y(cases[index].expect_net), cases[index].id);
  });
});
