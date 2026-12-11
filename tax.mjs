// 中国个税累计预扣法。金额一律以分为单位的整数。
const brackets = [
  [3_600_000, 3, 0],
  [14_400_000, 10, 252_000],
  [30_000_000, 20, 1_692_000],
  [42_000_000, 25, 3_192_000],
  [66_000_000, 30, 5_292_000],
  [96_000_000, 35, 8_592_000],
  [Infinity, 45, 18_192_000],
];
const monthlyAllowance = 500_000;

export function cumulativeTax(taxable) {
  if (taxable <= 0) return 0;
  const [, rate, quick] = brackets.find(([upto]) => taxable <= upto);
  return Math.round(taxable * rate / 100) - quick;
}

// payments 按发放顺序排列，同一纳税年度。每项：
// { gross, social, months, special_cum, tax? }
// months 为截至这笔的在职月数（同月多笔共用），special_cum 为截至这笔的累计专项附加扣除。
// tax 为工资条上的实扣个税；有就按实扣累计已缴，没有就用算出的值。
// 返回每笔按规则应扣的个税。
export function withhold(payments) {
  let income = 0;
  let paid = 0;
  return payments.map(item => {
    income += item.gross - item.social;
    const taxable = income - monthlyAllowance * item.months - item.special_cum;
    const due = Math.max(0, cumulativeTax(taxable) - paid);
    paid += Number.isInteger(item.tax) ? item.tax : due;
    return due;
  });
}

// 加班费税前：日工资 = 月薪 ÷ 21.75，法定节假日 3 倍，休息日 2 倍。
export function overtimeGross(monthly, holidayDays, restDays) {
  return Math.round(monthly / 21.75 * (3 * holidayDays + 2 * restDays));
}

// 用实发倒推即时激励（分）。prior 为同年度之前的发放。
export function solveIncentive({ net, base, performance, social, months, special_cum, prior = [] }) {
  const netFor = incentive => {
    const gross = base + performance + incentive;
    const tax = withhold([...prior, { gross, social, months, special_cum }]).at(-1);
    return gross - social - tax;
  };
  let low = 0;
  let high = 100_000_000;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (netFor(middle) < net) low = middle + 1;
    else high = middle;
  }
  return netFor(low) === net ? low : null;
}
