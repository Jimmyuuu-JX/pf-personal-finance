const byId = id => document.getElementById(id);
const state = {
  accounts: [], monthly: [], recent: {}, entries: [], next: null,
  currency: 'CNY', view: 'overview', ready: false,
};
let ledgerRequest = 0;
const currencies = ['CNY', 'AUD'];
const catalog = {
  expense: ['餐饮', '购物', '交通', '住房', '固定开销', '医疗', '娱乐', '其他'],
  income: ['工资', '利息', '其他收入'],
};
const formatters = new Map(currencies.map(code => [code, new Intl.NumberFormat('zh-CN', { style: 'currency', currency: code })]));
const money = (amount, code) => formatters.get(code).format(amount / 100);
const account = id => state.accounts.find(item => item.id === id);
const entryForm = byId('entry-form');
const accountForm = byId('account-form');
const fields = form => form.elements;
let toastTimer;
let installPrompt;
let features = {};
const draftDialog = byId('draft-dialog');
const draftForm = byId('draft-form');

function today() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map(part => String(part).padStart(2, '0')).join('-');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function empty(text) {
  return element('li', 'empty', text);
}

async function api(path, data) {
  const options = data === undefined ? {} : {
    method: 'POST',
    headers: { 'Content-Type': data instanceof Blob ? data.type : 'application/json' },
    body: data instanceof Blob ? data : JSON.stringify(data),
  };
  const response = await fetch('/api/' + path, options);
  const body = await response.json();
  if (response.status === 401 && path !== 'login') showLogin();
  if (!response.ok) throw new Error(body.error);
  return body;
}

async function refresh() {
  const dashboard = await api('dashboard?day=' + today());
  Object.assign(state, dashboard, { ready: true });
  byId('load-error').hidden = true;
  render();
  if (state.view === 'ledger') await loadEntries();
}

async function loadEntries(append = false) {
  const current = ++ledgerRequest;
  const more = byId('more-entries');
  const errorBox = byId('ledger-error');
  const args = new URLSearchParams({ currency: byId('ledger-currency').value });
  errorBox.hidden = true;
  if (append && state.next) args.set('before', state.next);
  more.disabled = true;
  try {
    const page = await api('ledger?' + args);
    if (current !== ledgerRequest) return;
    state.entries = append ? [...state.entries, ...page.entries] : page.entries;
    state.next = page.next;
    renderEntries('entries', state.entries, true, page.accounts);
    more.hidden = !state.next;
  } catch (error) {
    if (current !== ledgerRequest || !state.ready) return;
    if (!append) {
      byId('entries').replaceChildren();
      state.entries = [];
      state.next = null;
    }
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    more.hidden = false;
  } finally {
    if (current === ledgerRequest) {
      more.textContent = !errorBox.hidden && !state.next ? '重试' : '加载更多';
      more.disabled = false;
    }
  }
}

function line(icon, title, detail, amount) {
  const row = element('li', 'item');
  const info = element('div', 'item-info');
  info.append(element('strong', '', title), element('small', '', detail));
  const side = element('div', 'item-side');
  side.append(element('strong', 'item-amount', amount));
  row.append(element('span', 'badge', icon), info, side);
  return { row, side };
}

function renderEntries(id, entries, editable = false, accounts = state.accounts) {
  const lookup = new Map(accounts.map(item => [item.id, item]));
  const list = byId(id);
  if (!entries.length) {
    list.replaceChildren(empty('还没有流水。用「记一笔」添加。'));
    return;
  }
  list.replaceChildren(...entries.map(item => {
    const source = lookup.get(item.account_id);
    const target = lookup.get(item.target_id);
    const label = target ? source.name + ' → ' + target.name : source.name;
    const prefix = { income: '+', expense: '−', transfer: '' }[item.kind];
    const { row, side } = line(item.category.slice(0, 1), item.note || item.category,
      label + ' · ' + item.day, prefix + money(item.amount, source.currency));
    if (editable) {
      const undo = element('button', '', '撤销');
      undo.type = 'button';
      undo.setAttribute('aria-label', '撤销' + (item.note || item.category));
      undo.addEventListener('click', async () => {
        if (!confirm('撤销这笔流水并重新计算余额？')) return;
        undo.disabled = true;
        try {
          await api('void', { id: item.id });
          await refreshAfterWrite('已撤销流水');
        } catch (error) {
          toast(error.message);
          undo.disabled = false;
        }
      });
      side.append(undo);
    }
    return row;
  }));
}

function render() {
  const { currency, accounts } = state;
  const now = today();
  byId('period').textContent = now.slice(0, 4) + ' 年 ' + Number(now.slice(5, 7)) + ' 月';
  byId('code').textContent = currency;
  let income = 0;
  const groups = new Map();
  for (const item of state.monthly.filter(item => item.currency === currency)) {
    if (item.kind === 'income') income += item.amount;
    else groups.set(item.category, item.amount);
  }
  const expense = [...groups.values()].reduce((sum, amount) => sum + amount, 0);
  let assetBalance = 0;
  let cardDebt = 0;
  for (const item of accounts.filter(item => item.currency === currency)) {
    if (item.kind === 'asset') assetBalance += item.balance;
    else cardDebt += Math.max(0, -item.balance);
  }
  byId('expense').textContent = money(expense, currency);
  byId('income').textContent = money(income, currency);
  byId('balance').textContent = money(assetBalance, currency);
  byId('debt').textContent = money(cardDebt, currency);
  renderEntries('recent', state.recent[currency]);

  const bars = [...groups].sort((a, b) => b[1] - a[1]).map(([name, amount]) => {
    const row = element('li', 'category');
    const top = element('div');
    top.append(element('span', '', name), element('strong', '', money(amount, currency)));
    const meter = element('meter');
    meter.max = expense;
    meter.value = amount;
    meter.setAttribute('aria-label', name + '占本月支出的比例');
    row.append(top, meter);
    return row;
  });
  byId('categories').replaceChildren(...(bars.length ? bars : [empty('本月还没有支出。')]));

  const rows = accounts.map(item => {
    const total = item.balance;
    const detail = item.kind === 'asset' ? '资产账户' : total > 0 ? '信用卡溢缴' : '信用卡待还';
    return line(item.currency === 'CNY' ? '¥' : 'A$', item.name,
      item.currency + ' · ' + detail, money(item.kind === 'card' ? Math.abs(total) : total, item.currency)).row;
  });
  byId('account-list').replaceChildren(...(rows.length ? rows : [empty('添加银行卡、余额宝或信用卡，从期初余额开始记。')]));
}

function navigate(view) {
  state.view = view;
  if (view === 'ledger' && state.ready) loadEntries();
  for (const page of ['overview', 'ledger', 'accounts']) byId(page).hidden = view !== page;
  for (const button of document.querySelectorAll('.dock [data-nav]')) {
    if (button.dataset.nav === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
}

function toast(text) {
  byId('toast').textContent = text;
  byId('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { byId('toast').hidden = true; }, 3700);
}

function options(select, values, placeholder) {
  const current = select.value;
  select.replaceChildren(...(placeholder ? [new Option(placeholder, '')] : []),
    ...values.map(([id, label]) => new Option(label, id)));
  if (values.some(([id]) => id === current)) select.value = current;
}

function accountOptions(list) {
  return list.map(item => [item.id, item.name + ' · ' + item.currency]);
}

function contextFields() {
  const form = fields(entryForm);
  const transfer = form.kind.value === 'transfer';
  byId('category-label').hidden = transfer;
  form.category.disabled = transfer;
  if (!transfer) options(form.category,
    (catalog[form.kind.value] ?? []).map(label => [label, label]), '请选择分类');
  byId('entry-account-label').querySelector('span').textContent = transfer ? '转出账户' : '账户';
  byId('target-label').hidden = !transfer;
  form.target.disabled = !transfer;
  form.target.required = transfer;
  const source = account(form.account.value);
  const sameCurrency = source ? state.accounts.filter(item => item.currency === source.currency && item.id !== source.id) : [];
  options(form.target, accountOptions(sameCurrency), sameCurrency.length ? '选择转入账户' : '需要另一个同币种账户');
}

function showAccount(pendingEntry = false) {
  accountForm.reset();
  accountForm.dataset.requestId = crypto.randomUUID();
  accountForm.dataset.pendingEntry = String(pendingEntry);
  accountForm.querySelector('.error').hidden = true;
  fields(accountForm).currency.value = state.currency;
  byId('opening-title').textContent = '期初余额';
  const help = byId('account-help');
  help.hidden = !pendingEntry;
  help.textContent = '先添加这笔钱实际扣款或入账的账户。';
  byId('account-dialog').showModal();
}

function showEntry() {
  if (!state.ready) return toast('账本尚未加载');
  if (!state.accounts.length) return showAccount(true);
  entryForm.reset();
  entryForm.dataset.requestId = crypto.randomUUID();
  entryForm.querySelector('.error').hidden = true;
  byId('draft-review').hidden = true;
  const form = fields(entryForm);
  const preferred = state.accounts.find(item => item.currency === state.currency) ?? state.accounts[0];
  options(form.account, accountOptions(state.accounts), '请选择账户');
  form.account.value = preferred.id;
  form.day.value = today();
  form.day.max = today();
  contextFields();
  byId('entry-dialog').showModal();
}

async function refreshAfterWrite(message) {
  try {
    await refresh();
    toast(message);
    return true;
  } catch {
    toast(message + '，请刷新页面查看');
    return false;
  }
}

function setupForm(form, path, success, afterSave) {
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    if (button.disabled) return;
    const errorBox = form.querySelector('.error');
    errorBox.hidden = true;
    const payload = Object.fromEntries(new FormData(form));
    payload.id = form.dataset.requestId;
    button.disabled = true;
    try {
      await api(path, payload);
      form.closest('dialog').close();
      if (await refreshAfterWrite(success)) afterSave?.(payload);
    } catch (error) {
      errorBox.textContent = error.message;
      errorBox.hidden = false;
    } finally {
      button.disabled = false;
    }
  });
}

for (const button of document.querySelectorAll('[data-nav]')) {
  button.addEventListener('click', () => navigate(button.dataset.nav));
}
for (const button of document.querySelectorAll('[data-currency]')) {
  button.addEventListener('click', () => {
    state.currency = button.dataset.currency;
    for (const item of document.querySelectorAll('[data-currency]')) {
      item.setAttribute('aria-pressed', String(item === button));
    }
    if (state.ready) render();
  });
}
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => {
    const dialog = button.closest('dialog');
    if (!dialog.querySelector('button[type="submit"]:disabled')) dialog.close();
  });
}
for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('cancel', event => {
    if (dialog.querySelector('button[type="submit"]:disabled')) event.preventDefault();
  });
}

byId('new-entry').addEventListener('click', showEntry);
byId('new-account').addEventListener('click', () => state.ready ? showAccount() : toast('账本尚未加载'));
byId('ledger-currency').addEventListener('change', () => { if (state.ready) loadEntries(); });
byId('more-entries').addEventListener('click', () => loadEntries(Boolean(state.next)));
fields(entryForm).kind.addEventListener('change', contextFields);
fields(entryForm).account.addEventListener('change', contextFields);
fields(accountForm).kind.addEventListener('change', () => {
  byId('opening-title').textContent = fields(accountForm).kind.value === 'card' ? '期初待还金额' : '期初余额';
});
setupForm(entryForm, 'entries', '已保存流水');
setupForm(accountForm, 'accounts', '已保存账户', payload => {
  if (accountForm.dataset.pendingEntry === 'true') {
    showEntry();
    fields(entryForm).account.value = payload.id;
    contextFields();
  }
});

window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
});
byId('install').addEventListener('click', async () => {
  if (installPrompt) {
    const prompt = installPrompt;
    installPrompt = null;
    try {
      await prompt.prompt();
      return;
    } catch {}
  }
  byId('install-dialog').showModal();
});
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) byId('install').hidden = true;
navigator.serviceWorker?.register('/sw.js').catch(() => {});
function showLogin() {
  state.ready = false;
  ledgerRequest += 1;
  state.recent = {};
  state.monthly = [];
  state.next = null;
  state.view = 'overview';
  state.accounts = [];
  state.entries = [];
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  for (const id of ['recent', 'entries', 'account-list', 'categories']) byId(id).replaceChildren();
  for (const id of ['expense', 'income', 'balance', 'debt']) byId(id).textContent = '—';
  entryForm.reset();
  draftForm.reset();
  byId('workspace').hidden = true;
  byId('dock').hidden = true;
  byId('toast').hidden = true;
  byId('login-screen').hidden = false;
}

async function start() {
  features = await api('session');
  if (!features.active) return showLogin();
  await refresh();
  byId('workspace').hidden = false;
  byId('dock').hidden = false;
  byId('logout').hidden = !features.login;
  byId('open-draft').hidden = !features.drafts && !features.ocr;
  byId('ocr-field').hidden = !features.ocr;
  byId('draft-disclosure').hidden = !features.drafts;
  byId('make-draft').hidden = !features.drafts;
}

const login = byId('login-form');
login.addEventListener('submit', async event => {
  event.preventDefault();
  const button = login.querySelector('button[type=submit]');
  const errorBox = login.querySelector('.error');
  button.disabled = true;
  errorBox.hidden = true;
  try {
    await api('login', { password: fields(login).password.value });
    login.reset();
    location.reload();
  } catch (error) {
    errorBox.textContent = error.message;
    errorBox.hidden = false;
    button.disabled = false;
  }
});

byId('logout').addEventListener('click', async () => {
  try {
    await api('logout', {});
    showLogin();
  } catch (error) {
    toast(error.message);
  }
});

byId('open-draft').addEventListener('click', () => {
  draftForm.reset();
  draftForm.querySelector('.error').hidden = true;
  byId('entry-dialog').close();
  draftDialog.showModal();
});
draftDialog.addEventListener('close', () => {
  if (!byId('workspace').hidden && !byId('entry-dialog').open) byId('entry-dialog').showModal();
});

function draftError(message) {
  const box = draftForm.querySelector('.error');
  box.textContent = message;
  box.hidden = !message;
}

function draftBusy(busy) {
  for (const control of draftForm.querySelectorAll('button, input, textarea')) control.disabled = busy;
}

byId('ocr-image').addEventListener('change', async event => {
  const file = event.currentTarget.files[0];
  if (!file) return;
  draftError('');
  if (file.size > 4 * 1024 * 1024) return draftError('截图最大支持 4 MB');
  draftBusy(true);
  try {
    const data = await api('ocr', file);
    if (!data.text) return draftError('没有识别出可用文字，请换一张截图');
    fields(draftForm).text.value = data.text;
  } catch (error) {
    draftError(error.message);
  } finally {
    draftBusy(false);
  }
});

byId('use-note').addEventListener('click', () => {
  fields(entryForm).note.value = fields(draftForm).text.value.trim().slice(0, 160);
  draftDialog.close();
});

draftForm.addEventListener('submit', async event => {
  event.preventDefault();
  const input = fields(draftForm).text.value.trim();
  if (!input) return draftError('请输入或识别一笔流水');
  draftError('');
  draftBusy(true);
  try {
    const { draft } = await api('draft', { text: input, today: today() });
    if (draft.multiple) return draftError('识别到多笔流水，请保留其中一笔再整理');
    const form = fields(entryForm);
    const source = account(draft.account);
    const matchesCurrency = !draft.currency || source?.currency === draft.currency;
    form.kind.value = draft.kind ?? '';
    form.account.value = matchesCurrency ? (source?.id ?? '') : '';
    form.amount.value = draft.amount ?? '';
    form.day.value = draft.day ?? '';
    form.note.value = draft.note;
    contextFields();
    form.target.value = draft.target ?? '';
    form.category.value = draft.category ?? '';
    byId('draft-review').hidden = false;
    draftDialog.close();
  } catch (error) {
    draftError(error.message);
  } finally {
    draftBusy(false);
  }
});

window.addEventListener('pageshow', event => { if (event.persisted) location.reload(); });
start().catch(() => { byId('startup-error').hidden = false; });
