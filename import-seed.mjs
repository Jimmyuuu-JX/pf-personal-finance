// 一次性导入整理好的历史数据：node import-seed.mjs private/seed.json [private/CONTEXT.md]
// 只在空账本上运行。真实数据文件放在 private/（已被 .gitignore 忽略），不要提交。
import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.mjs';

const [seedPath, contextPath] = process.argv.slice(2);
if (!seedPath) {
  console.error('用法：node import-seed.mjs private/seed.json [private/CONTEXT.md]');
  process.exit(1);
}
const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
const dataDir = process.env.LEDGER_DATA_DIR ?? fileURLToPath(new URL('./data', import.meta.url));
mkdirSync(dataDir, { recursive: true, mode: 0o700 });
const store = openStore(join(dataDir, 'ledger.sqlite'));
if (store.snapshots().length || store.accounts().length) {
  console.error('账本里已有数据，导入只用于空账本');
  process.exit(1);
}
const cents = value => Math.round(Number(value) * 100);

store.transaction(() => {
  const account = (name, currency, kind) => store.createAccount({ name, currency, kind });
  const ids = {
    alipay: account('支付宝', 'CNY', 'cash'),
    paper: account('纸币', 'CNY', 'cash'),
    funds: account('基金', 'CNY', 'invest'),
    card: account('信用卡', 'CNY', 'card'),
    receivable: account('应收报销', 'CNY', 'receivable'),
    aud: account('澳币钱包', 'AUD', 'cash'),
  };

  // 早期快照没单列澳币时，用 _import.aud_estimates 里的估算值（按购入额和后来的余额倒推）。
  const hints = seed._import ?? {};
  const audEstimates = hints.aud_estimates ?? {};
  for (const snap of seed.snapshots ?? []) {
    const notes = [];
    if (snap.note) notes.push(snap.note);
    let aud = snap.aud;
    if (aud === undefined && audEstimates[snap.date] !== undefined) {
      aud = audEstimates[snap.date];
      notes.push('澳币按钱包记录估算');
    }
    store.saveSnapshot({
      day: snap.date,
      note: notes.join('；').slice(0, 80),
      items: [
        { account: ids.alipay, amount: cents(snap.cash?.alipay ?? 0) },
        { account: ids.paper, amount: cents(snap.cash?.paper ?? 0) },
        { account: ids.funds, amount: cents(snap.funds ?? 0) },
        { account: ids.card, amount: cents(snap.credit_card ?? 0) },
        { account: ids.receivable, amount: cents(snap.receivable?.reimbursement ?? 0) },
        { account: ids.aud, amount: cents(aud ?? 0) },
      ],
    });
  }

  let months = 0;
  for (const slip of seed.payslips ?? []) {
    const overtime = slip.type?.includes('加班');
    if (!overtime) months += 1;
    const pick = key => slip[key] === undefined || slip[key] === null ? null : cents(slip[key]);
    store.savePayslip({
      kind: overtime ? 'overtime' : 'salary',
      month: slip.month.slice(0, 7), paid_on: slip.paid_on,
      gross: pick('gross'), base: pick('base'), performance: pick('performance'), incentive: pick('incentive'),
      overtime: overtime ? pick('gross') : null, social: overtime ? 0 : pick('social_total'),
      special_cum: cents(slip.special_deduction_cumulative ?? slip.special_deduction ?? 0),
      tax: pick('tax'), net: cents(slip.net), months,
      status: slip.status === 'verified' ? 'verified' : 'pending', note: slip.note ?? '',
    });
  }

  for (const item of seed.one_off_expenses ?? []) {
    if (!item.amount) continue;
    const when = item.date.length === 7 ? item.date + '-15' : item.date;
    store.addOneOff({ day: when, item: item.item, amount: cents(item.amount), currency: 'CNY' });
  }

  const rent = seed.salary_structure?.special_deductions?.reduce((sum, item) => sum + item.monthly, 0) ?? 0;
  store.saveSettings({
    ef_target: String(seed.emergency_fund?.target ?? 45000),
    aud_rate: String(seed.aud_wallet?.cny_rate_assumed ?? 4.6),
    special_monthly: String(rent),
  });

  const schedule = hints.todo_schedule ?? {};
  for (const todo of seed.todos ?? []) {
    const [title, date, repeat] = schedule[todo.item] ?? [todo.item, null, ''];
    store.addTodo({ title, due: date, repeat, priority: todo.priority === 'high' });
  }
  for (const todo of hints.extra_todos ?? []) store.addTodo(todo);

  if (contextPath) {
    const generated = ['当前资产', '应急金', '月度实际花销', '待办'];
    const labelFor = heading => heading.includes('研究快照') ? 'research'
      : heading.includes('本人陈述') ? 'self_reported'
        : heading.includes('纪律') ? 'principle'
          : heading.includes('验证') ? 'verified' : 'self_reported';
    const sections = readFileSync(contextPath, 'utf8').split(/^## /m).slice(1);
    for (const section of sections) {
      const [heading, ...body] = section.split('\n');
      if (generated.some(word => heading.startsWith(word))) continue;
      store.saveNote({ title: heading.replace(/（.*?）/g, '').trim(), label: labelFor(heading), body: body.join('\n').trim() });
    }
  }
  if (seed.decisions_rejected?.length) {
    store.saveNote({ title: '已否决的方案', label: 'principle',
      body: seed.decisions_rejected.map(item => `- ${item.item}（${item.date ?? item.status}）`).join('\n') });
  }
  const wallet = seed.aud_wallet;
  if (wallet) {
    store.saveNote({ title: '澳币钱包', label: 'self_reported', body: [
      `用途：${wallet.purpose}。单列，不算进应急金。`,
      ...wallet.monthly_spend_aud.map(item => `- ${item.month} 花 ${item.amount} AUD${item.note ? `（${item.note}）` : ''}${item.partial ? '（不完整）' : ''}`),
    ].join('\n') });
  }
});

const pack = store.dashboard();
console.log(`已导入 ${store.snapshots().length} 份快照、${store.payslips().length} 张工资条、${store.todos().length} 条待办、${store.notes().length} 条笔记`);
console.log('最新净资产', pack.latest && (pack.latest.net / 100).toFixed(2));
