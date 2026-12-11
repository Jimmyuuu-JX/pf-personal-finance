// 识别结果 → 规范化的待确认操作 → 写入账本。
// 规范化后的金额一律是 "1234.50" 这样的字符串，方便前端编辑后原样传回。
import { CATEGORIES, InputError, KINDS, PAYSLIP_KINDS, check, day, money, month, text, yuan } from './store.mjs';

const TYPES = ['balances', 'payslip', 'card_bill', 'one_off', 'todo', 'archive'];
const SLIP_FIELDS = ['gross', 'base', 'performance', 'incentive', 'overtime', 'social', 'special_cum', 'tax', 'net'];
const blank = value => value === null || value === undefined || value === '';
const amountText = (value, signed = false) => yuan(money(value, { signed }));
const optionalAmount = value => blank(value) ? null : amountText(value);
const optionalDay = (value, fallback) => blank(value) ? fallback : day(value);
const currency = value => ['CNY', 'AUD'].includes(value) ? value : 'CNY';

function normalizeOne(action, store, now, strict) {
  check(action && typeof action === 'object' && TYPES.includes(action.type), '无法识别的操作');
  const accounts = store.accounts();
  const byId = new Map(accounts.map(account => [account.id, account]));
  const byName = new Map(accounts.map(account => [account.name, account]));
  const keep = (items, normalizeItem) => items.flatMap(item => {
    try {
      return [normalizeItem(item)];
    } catch (error) {
      if (strict || !(error instanceof InputError)) throw error;
      return [];
    }
  });

  switch (action.type) {
    case 'balances': {
      check(Array.isArray(action.items), '没有余额');
      const when = optionalDay(action.day, now);
      const items = keep(action.items.slice(0, 30), item => {
        const known = byId.get(item.account) ?? byName.get(typeof item.name === 'string' ? item.name.trim() : '');
        const name = known?.name ?? text(item.name, 24);
        check(name, '缺少账户名');
        const kind = known?.kind ?? (Object.hasOwn(KINDS, item.kind) ? item.kind : 'cash');
        const previous = known ? store.balanceAsOf(known.id, when) : 0;
        return {
          account: known?.id ?? null, name, kind, currency: known?.currency ?? currency(item.currency),
          amount: amountText(item.amount, kind !== 'card'),
          previous: yuan(kind === 'card' ? -previous : previous),
        };
      });
      check(items.length, '没有可用的余额');
      return { type: 'balances', day: when, items };
    }
    case 'payslip': {
      const slip = {
        type: 'payslip', kind: Object.hasOwn(PAYSLIP_KINDS, action.kind) ? action.kind : 'salary',
        month: month(action.month), paid_on: optionalDay(action.paid_on, now),
      };
      for (const field of SLIP_FIELDS) slip[field] = optionalAmount(action[field]);
      check(slip.net, '工资条缺少实发金额');
      if (Number.isInteger(action.months) && action.months > 0 && action.months <= 12) slip.months = action.months;
      const cents = Object.fromEntries(SLIP_FIELDS.map(field => [field, slip[field] === null ? null : money(slip[field])]));
      const result = store.payslipCheck({ ...slip, ...cents, months: slip.months });
      slip.months = result.months;
      slip.special_cum ??= yuan(result.special_cum);
      slip.check = {
        expected_tax: yuan(result.expected_tax), expected_net: yuan(result.expected_net),
        difference: yuan(result.difference), months: result.months,
      };
      return slip;
    }
    case 'card_bill': {
      check(Array.isArray(action.items), '没有账单明细');
      const card = byId.get(action.card)?.kind === 'card' ? action.card
        : accounts.find(account => account.kind === 'card' && !account.archived)?.id ?? null;
      const items = keep(action.items.slice(0, 300), item => ({
        day: day(item.day), merchant: text(String(item.merchant ?? ''), 40) || '未写明',
        amount: amountText(item.amount, true), currency: currency(item.currency),
        category: CATEGORIES.includes(item.category) ? item.category : '其他', one_off: item.one_off === true,
      })).filter(item => item.amount !== '0.00');
      check(items.length, '没有可用的账单明细');
      const duplicates = card ? store.cardDuplicates(card, items.map(item => ({ ...item, amount: money(item.amount, { signed: true }) }))) : 0;
      return { type: 'card_bill', card, items, duplicates };
    }
    case 'one_off': {
      const item = text(String(action.item ?? ''), 40);
      check(item, '一次性支出缺少说明');
      return { type: 'one_off', day: optionalDay(action.day, now), item, amount: amountText(action.amount), currency: currency(action.currency) };
    }
    case 'todo': {
      if (action.action === 'done') {
        const todo = store.todos().find(item => item.id === action.todo && !item.done);
        check(todo, '找不到这条待办');
        return { type: 'todo', action: 'done', todo: todo.id, title: todo.title };
      }
      const title = text(String(action.title ?? ''), 60);
      check(title, '待办缺少内容');
      return { type: 'todo', action: 'add', title, due: blank(action.due) ? null : day(action.due) };
    }
    default:
      return { type: 'archive' };
  }
}

export function normalize(actions, store, now, strict = false) {
  check(Array.isArray(actions), '操作格式不正确');
  const result = [];
  for (const action of actions.slice(0, 8)) {
    try {
      result.push(normalizeOne(action, store, now, strict));
    } catch (error) {
      if (strict || !(error instanceof InputError)) throw error;
    }
  }
  return result;
}

export function docKind(actions) {
  return actions.find(action => action.type !== 'archive')?.type ?? 'other';
}

export function apply(actions, store, docId) {
  return store.transaction(() => {
    const done = [];
    for (const action of actions) {
      if (action.type === 'balances') {
        const items = action.items.map(item => {
          const id = item.account ?? store.createAccount({ name: item.name, currency: item.currency, kind: item.kind });
          const kind = store.accounts().find(account => account.id === id).kind;
          const amount = money(item.amount, { signed: true });
          return { account: id, amount: kind === 'card' ? -Math.abs(amount) : amount };
        });
        store.saveSnapshot({ day: action.day, items });
        done.push(`更新了 ${items.length} 个账户余额`);
      } else if (action.type === 'payslip') {
        const cents = Object.fromEntries(SLIP_FIELDS.map(field => [field, action[field] === null ? null : money(action[field])]));
        store.savePayslip({ ...cents, kind: action.kind, month: action.month, paid_on: action.paid_on, months: action.months }, docId);
        done.push(`归档了 ${action.month} ${PAYSLIP_KINDS[action.kind]}`);
      } else if (action.type === 'card_bill') {
        const card = action.card
          ?? store.accounts().find(account => account.kind === 'card' && !account.archived)?.id
          ?? store.createAccount({ name: '信用卡', currency: 'CNY', kind: 'card' });
        const items = action.items.map(item => ({ ...item, amount: money(item.amount, { signed: true }) }));
        const { added, skipped } = store.addCardItems(card, items, docId);
        done.push(`归档了 ${added} 笔账单${skipped ? `，跳过重复 ${skipped} 笔` : ''}`);
      } else if (action.type === 'one_off') {
        store.addOneOff({ day: action.day, item: action.item, amount: money(action.amount), currency: action.currency }, docId);
        done.push(`记下一次性支出 ${action.item}`);
      } else if (action.type === 'todo') {
        if (action.action === 'done') store.updateTodo({ id: action.todo, done: true });
        else store.addTodo({ title: action.title, due: action.due });
        done.push(action.action === 'done' ? `完成待办 ${action.title}` : `新增待办 ${action.title}`);
      }
    }
    return done;
  });
}
