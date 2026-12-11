const byId = id => document.getElementById(id);
const state = { view: 'home', features: {}, dashboard: null, details: null, more: null, review: null, images: [], waiting: null, cardMonth: null };
const KIND_NAMES = { cash: '现金', invest: '投资', card: '信用卡', receivable: '应收' };
const LABEL_NAMES = { verified: '已验证', self_reported: '本人陈述', pending: '待确认', research: '研究快照', principle: '既定原则' };
const SLIP_KINDS = { salary: '工资', overtime: '加班费', bonus: '奖金' };
const DOC_ICONS = { payslip: '💼', card_bill: '💳', balances: '💰', one_off: '🧾', todo: '✅', other: '📄' };
const CATEGORIES = ['餐饮', '购物', '交通', '住房', '订阅', '医疗', '娱乐', '人情', '其他'];
const STATUS = { processing: ['识别中', ''], pending: ['待确认', 'warn'], done: ['已归档', 'good'], dismissed: ['未采用', ''], failed: ['识别失败', 'bad'] };
const round = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', maximumFractionDigits: 0 });
const exact = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY', minimumFractionDigits: 2 });
const cny = (cents, precise = false) => (precise ? exact : round).format(cents / 100);
const aud = cents => 'A$' + (cents / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const plain = cents => (cents / 100).toFixed(2).replace(/\.00$/, '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
let toastTimer;
let installPrompt;
let recognition = null;

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else if (key in node && !key.includes('-')) node[key] = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.flat().filter(child => child !== null && child !== undefined && child !== false));
  return node;
}

function formatDay(value, today = state.dashboard?.today) {
  if (!value) return '';
  const [y, m, d] = value.split('-').map(Number);
  const prefix = today && Number(today.slice(0, 4)) !== y ? y + '年' : '';
  return `${prefix}${m}月${d}日`;
}

function formatMonth(value) {
  const [y, m] = value.split('-').map(Number);
  return `${y}年${m}月`;
}

function toast(text) {
  const node = byId('toast');
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, 3200);
}

function showError(container, message) {
  const box = container.querySelector('.error');
  box.textContent = message ?? '';
  box.hidden = !message;
}

async function api(path, data) {
  const options = data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  };
  const response = await fetch('/api/' + path, options);
  const body = await response.json().catch(() => ({ error: '服务器没有响应，请稍后再试' }));
  if (response.status === 401 && path !== 'login') showLogin();
  if (!response.ok) throw new Error(body.error ?? '出错了');
  return body;
}

async function busy(button, work) {
  button.disabled = true;
  try {
    return await work();
  } finally {
    button.disabled = false;
  }
}

// 数据加载
async function refresh() {
  state.dashboard = await api('dashboard');
  renderHome();
  await loadView(state.view);
}

async function loadView(view) {
  if (view === 'details') {
    state.details = await api('details');
    renderDetails();
  } else if (view === 'archive') {
    renderDocs((await api('docs')).docs);
  } else if (view === 'more') {
    state.more = await api('more');
    renderMore();
  }
}

function navigate(view) {
  state.view = view;
  for (const page of ['home', 'details', 'archive', 'more']) byId(page).hidden = page !== view;
  for (const button of document.querySelectorAll('.dock [data-nav]')) {
    if (button.dataset.nav === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
  loadView(view).catch(error => toast(error.message));
}

// 首页
function renderHome() {
  const d = state.dashboard;
  const weekday = '日一二三四五六'[new Date(d.today + 'T00:00:00').getDay()];
  byId('today-label').textContent = `${formatDay(d.today)} 周${weekday}`;

  const nudge = byId('nudge');
  if (!d.latest) {
    nudge.textContent = '还没有记过余额。点这里记第一次，或者把余额截图扔进来。';
    nudge.hidden = false;
  } else if (d.latest.days_ago >= 7) {
    nudge.textContent = `上次记余额是 ${d.latest.days_ago} 天前（${formatDay(d.latest.day)}）。现在记一下？`;
    nudge.hidden = false;
  } else {
    nudge.hidden = true;
  }
  const pending = byId('pending-banner');
  pending.hidden = !d.pending_docs;
  pending.textContent = `有 ${d.pending_docs} 份资料识别好了，等你确认 →`;

  byId('net').textContent = d.latest ? cny(d.latest.net) : '—';
  byId('net-note').textContent = !d.latest ? '还没有数据'
    : (d.latest.change === null ? '' : `较上次 ${d.latest.change >= 0 ? '+' : '−'}${cny(Math.abs(d.latest.change))} · `) + formatDay(d.latest.day);

  if (d.spending) {
    byId('spend').textContent = cny(d.spending.monthly) + '/月';
    byId('spend-note').textContent = `近 ${d.spending.days} 天倒推${d.spending.one_off ? `，另有一次性 ${cny(d.spending.one_off)}` : ''}`;
  } else {
    byId('spend').textContent = '—';
    byId('spend-note').textContent = '记两次余额后自动算';
  }

  const { current, target, eta } = d.emergency;
  const percent = target ? Math.max(0, Math.min(100, Math.floor(current / target * 100))) : 0;
  byId('ef').textContent = percent + '%';
  byId('ef-bar').style.width = percent + '%';
  byId('ef-progress').setAttribute('aria-valuenow', String(percent));
  byId('ef-progress').setAttribute('aria-label', `应急金进度 ${percent}%`);
  byId('ef-note').textContent = current >= target ? `已攒满 ${cny(target)}`
    : `${cny(current)} / ${cny(target)}${eta ? ` · 约 ${formatMonth(eta)}攒满` : ''}`;

  byId('all-todos').textContent = `全部 ${d.todo_count} 条`;
  const list = byId('next-todos');
  list.replaceChildren(...(d.todos.length ? d.todos.map(todo => todoRow(todo)) : [h('li', { class: 'empty' }, '没有待办，挺好。')]));
}

function todoRow(todo, removable = false) {
  const today = state.dashboard?.today;
  const repeat = { monthly: '每月', quarterly: '每季度', yearly: '每年' }[todo.repeat];
  const due = todo.due && (todo.due < today ? h('span', { class: 'tag bad' }, '已过期 ' + formatDay(todo.due))
    : h('span', { class: 'tag' }, formatDay(todo.due)));
  const done = h('button', { class: 'checkbox', type: 'button', 'aria-pressed': 'false', 'aria-label': '完成 ' + todo.title });
  done.addEventListener('click', () => busy(done, async () => {
    done.setAttribute('aria-pressed', 'true');
    done.textContent = '✓';
    await api('todos/update', { id: todo.id, done: true });
    toast(repeat ? `已完成，下次是 ${formatDay(nextDue(todo))}` : '已完成');
    await sleep(250);
    await refresh();
  }).catch(error => toast(error.message)));
  const info = h('div', { class: 'item-info' }, h('strong', {}, todo.title, todo.priority ? h('span', { class: 'tag warn' }, '重要') : null),
    (due || repeat) ? h('small', {}, due, repeat ? ` ${repeat}` : '') : null);
  const remove = removable && h('button', { class: 'icon-button', type: 'button', 'aria-label': '删除 ' + todo.title, onclick: async () => {
    if (!confirm(`删除「${todo.title}」？`)) return;
    await api('todos/delete', { id: todo.id });
    await refresh();
  } }, '×');
  return h('li', { class: 'item' }, done, info, remove);
}

function nextDue(todo) {
  const step = { monthly: 1, quarterly: 3, yearly: 12 }[todo.repeat];
  const [y, m, d] = todo.due.split('-').map(Number);
  let date = new Date(Date.UTC(y, m - 1 + step, d));
  while (date.toISOString().slice(0, 10) <= state.dashboard.today) date = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + step, d));
  return date.toISOString().slice(0, 10);
}

// 明细
function renderDetails() {
  const d = state.details;
  renderTrend(d.snapshots);
  byId('periods').replaceChildren(...(d.periods.length ? d.periods.map(period => h('li', { class: 'item' },
    h('div', { class: 'item-info' }, h('strong', {}, `${formatDay(period.from)} → ${formatDay(period.to)}`),
      h('small', {}, `${period.days} 天 · 期间到手 ${cny(period.income)}`)),
    h('div', { class: 'item-side' }, cny(period.spend), period.one_off ? h('small', {}, `含一次性 ${cny(period.one_off)}`) : null)))
    : [h('li', { class: 'empty' }, '记两次余额后，这里会算出每段时间花了多少。')]));

  byId('oneoffs').replaceChildren(...(d.one_offs.length ? d.one_offs.map(item => h('li', { class: 'item' },
    h('div', { class: 'item-info' }, h('strong', {}, item.item), h('small', {}, formatDay(item.day))),
    h('div', { class: 'item-side' }, item.currency === 'AUD' ? aud(item.amount) : cny(item.amount, true)),
    h('button', { class: 'icon-button', type: 'button', 'aria-label': '删除 ' + item.item, onclick: async () => {
      if (!confirm(`删除「${item.item}」？`)) return;
      await api('one-offs/delete', { id: item.id });
      await refresh();
    } }, '×')))
    : [h('li', { class: 'empty' }, '给家里、买大件这类不常有的支出放这里，日常花销会把它们剔除。')]));

  byId('payslips').replaceChildren(...(d.payslips.length ? d.payslips.map(slip => {
    const diff = slip.net - slip.expected_net;
    const tag = diff === 0 ? h('span', { class: 'tag good' }, '个税核对一致')
      : h('span', { class: 'tag warn' }, `比推算${diff > 0 ? '多' : '少'} ${cny(Math.abs(diff), true)}`);
    return h('li', { class: 'item' },
      h('div', { class: 'item-info' }, h('strong', {}, `${formatMonth(slip.month)} ${SLIP_KINDS[slip.kind]}`),
        h('small', {}, `${formatDay(slip.paid_on)}发 · 应发 ${cny(slip.gross ?? 0, true)} · 个税 ${slip.tax === null ? '未知' : cny(slip.tax, true)}`), tag),
      h('div', { class: 'item-side' }, cny(slip.net, true)),
      h('button', { class: 'icon-button', type: 'button', 'aria-label': '删除这张工资条', onclick: async () => {
        if (!confirm(`删除 ${formatMonth(slip.month)}${SLIP_KINDS[slip.kind]}？`)) return;
        await api('payslips/delete', { id: slip.id });
        await refresh();
      } }, '×'));
  }) : [h('li', { class: 'empty' }, '把工资条截图扔进来，会自动核对个税。')]));

  const months = [...new Set(d.card.map(row => row.month))];
  byId('card-panel').hidden = !months.length;
  if (months.length) {
    if (!months.includes(state.cardMonth)) state.cardMonth = months[0];
    const select = byId('card-month');
    select.replaceChildren(...months.map(value => h('option', { value, selected: value === state.cardMonth }, formatMonth(value))));
    const rows = d.card.filter(row => row.month === state.cardMonth && row.amount > 0).sort((a, b) => b.amount - a.amount);
    const max = Math.max(...rows.map(row => row.amount), 1);
    byId('card-cats').replaceChildren(...rows.map(row => {
      const bar = h('span');
      bar.style.width = (row.amount / max * 100) + '%';
      return h('li', { class: 'bar-row' },
        h('div', {}, h('span', {}, `${row.category} · ${row.count} 笔`), h('strong', {}, row.currency === 'AUD' ? aud(row.amount) : cny(row.amount, true))),
        h('div', { class: 'bar' }, bar));
    }));
  }
}

function niceStep(raw) {
  const power = 10 ** Math.floor(Math.log10(raw || 1));
  return [1, 2, 2.5, 5, 10].map(n => n * power).find(n => n >= raw) ?? power * 10;
}

function renderTrend(points) {
  const box = byId('trend');
  box.replaceChildren();
  if (points.length < 2) {
    box.append(h('p', { class: 'empty' }, '记两次余额后显示走势。'));
    return;
  }
  const NS = 'http://www.w3.org/2000/svg';
  const svgNode = (tag, attrs = {}) => {
    const node = document.createElementNS(NS, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  };
  const width = Math.max(280, box.clientWidth || 320);
  const height = 190;
  const pad = { left: 44, right: 14, top: 34, bottom: 26 };
  const xs = points.map(point => Date.parse(point.day));
  const ys = points.map(point => point.net / 100);
  const step = niceStep((Math.max(...ys) - Math.min(...ys)) / 3 || 1000);
  const low = Math.floor(Math.min(...ys) / step) * step;
  let high = Math.ceil(Math.max(...ys) / step) * step;
  if (high === low) high += step;
  const sx = value => pad.left + (value - xs[0]) / (xs.at(-1) - xs[0] || 1) * (width - pad.left - pad.right);
  const sy = value => pad.top + (1 - (value - low) / (high - low)) * (height - pad.top - pad.bottom);
  const label = value => Math.abs(value) >= 10000 ? (value / 10000).toFixed(value % 10000 ? 1 : 0) + '万' : String(value);
  const svg = svgNode('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `净资产走势，从 ${cny(points[0].net)} 到 ${cny(points.at(-1).net)}` });
  for (let value = low; value <= high + 1e-6; value += step) {
    svg.append(svgNode('line', { class: 'grid', x1: pad.left, x2: width - pad.right, y1: sy(value), y2: sy(value) }));
    const text = svgNode('text', { class: 'axis-label', x: pad.left - 8, y: sy(value) + 4, 'text-anchor': 'end' });
    text.textContent = label(value);
    svg.append(text);
  }
  for (const [index, anchor] of [[0, 'start'], [points.length - 1, 'end']]) {
    const text = svgNode('text', { class: 'axis-label', x: sx(xs[index]), y: height - 6, 'text-anchor': anchor });
    text.textContent = formatDay(points[index].day);
    svg.append(text);
  }
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${sx(xs[index]).toFixed(1)},${sy(ys[index]).toFixed(1)}`).join('');
  svg.append(svgNode('path', { class: 'area', d: `${path}L${sx(xs.at(-1))},${sy(low)}L${sx(xs[0])},${sy(low)}Z` }));
  svg.append(svgNode('path', { class: 'line', d: path }));
  const cross = svgNode('line', { class: 'cross', y1: pad.top - 4, y2: height - pad.bottom });
  svg.append(cross);
  points.forEach((point, index) => svg.append(svgNode('circle', { class: 'dot', cx: sx(xs[index]), cy: sy(ys[index]), r: 4 })));
  const tip = h('div', { class: 'tip', 'aria-hidden': 'true' });
  const show = index => {
    const x = sx(xs[index]);
    cross.setAttribute('x1', x);
    cross.setAttribute('x2', x);
    tip.textContent = `${formatDay(points[index].day)} ${cny(points[index].net)}`;
    const scale = box.clientWidth / width;
    tip.style.left = Math.min(Math.max(x * scale, 62), box.clientWidth - 62) + 'px';
  };
  svg.addEventListener('pointermove', event => {
    const rect = svg.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * width;
    let nearest = 0;
    xs.forEach((value, index) => { if (Math.abs(sx(value) - x) < Math.abs(sx(xs[nearest]) - x)) nearest = index; });
    show(nearest);
  });
  svg.addEventListener('pointerleave', () => show(points.length - 1));
  const table = h('table', { class: 'sr-only' }, h('caption', {}, '净资产记录'),
    ...points.map(point => h('tr', {}, h('td', {}, point.day), h('td', {}, cny(point.net)))));
  box.append(svg, tip, table);
  show(points.length - 1);
}

// 归档
function renderDocs(docs) {
  const list = byId('docs');
  if (!docs.length) {
    list.replaceChildren(h('li', { class: 'empty' }, '还没有资料。点下面的「扔进来」试试：截一张工资条或账单，或者说一句余额。'));
    return;
  }
  list.replaceChildren(...docs.map(doc => {
    const [statusText, tone] = STATUS[doc.status];
    const when = new Date(doc.created);
    const time = `${when.getMonth() + 1}月${when.getDate()}日 ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`;
    const preview = doc.thumb ? h('img', { src: '/api/files/' + doc.thumb, alt: '', loading: 'lazy' })
      : h('span', { class: 'doc-icon', 'aria-hidden': 'true' }, DOC_ICONS[doc.kind] ?? DOC_ICONS.other);
    return h('li', {}, h('button', { class: 'doc', type: 'button', onclick: () => openDoc(doc.id) }, preview,
      h('span', { class: 'doc-text' }, h('strong', {}, doc.summary || doc.input || '图片资料'),
        h('small', {}, time, h('span', { class: 'tag ' + tone }, statusText)))));
  }));
}

async function openDoc(id) {
  const doc = await api('docs/' + id);
  state.more ??= await api('more');
  if (doc.status === 'pending' || doc.status === 'processing') {
    openDropDialog();
    if (doc.status === 'pending') showReview(doc);
    else waitFor(doc.id);
    return;
  }
  const body = byId('doc-body');
  const [statusText, tone] = STATUS[doc.status];
  body.replaceChildren(
    h('p', { class: 'summary' }, doc.summary || '资料', h('span', { class: 'tag ' + tone }, statusText)),
    doc.result?.done?.length ? h('ul', { class: 'items' }, ...doc.result.done.map(line => h('li', { class: 'item' }, '✓ ' + line))) : null,
    doc.result?.error ? h('p', { class: 'help' }, '原因：' + doc.result.error) : null,
    doc.input ? h('p', { class: 'doc-input' }, doc.input) : null,
    h('div', { class: 'doc-images' }, ...doc.files.map(file => h('img', { src: '/api/files/' + file, alt: '原图' }))),
  );
  const buttons = byId('doc-buttons');
  buttons.replaceChildren(h('button', { class: 'quiet danger', type: 'button', onclick: async () => {
    if (!confirm('删除这份资料和原图？已经记进账本的数字不会被删除。')) return;
    await api('docs/delete', { id: doc.id });
    byId('doc-dialog').close();
    await refresh();
  } }, '删除'));
  if (doc.status === 'failed' || doc.status === 'dismissed') {
    buttons.append(h('button', { class: 'primary', type: 'button', onclick: async () => {
      await api('docs/retry', { id: doc.id });
      byId('doc-dialog').close();
      openDropDialog();
      waitFor(doc.id);
    } }, '重新识别'));
  }
  byId('doc-dialog').showModal();
}

// 扔进来
function openDropDialog() {
  const form = byId('drop-form');
  form.reset();
  state.images = [];
  renderThumbs();
  showError(form, '');
  setDropStage('compose');
  byId('mic').hidden = !Speech;
  byId('mic-help').hidden = Boolean(Speech);
  byId('drop-dialog').showModal();
}

function setDropStage(stage) {
  byId('drop-form').hidden = stage !== 'compose';
  byId('drop-wait').hidden = stage !== 'wait';
  byId('drop-review').hidden = stage !== 'review';
}

function renderThumbs() {
  byId('thumbs').replaceChildren(...state.images.map((image, index) => h('li', {},
    h('img', { src: image.url, alt: `第 ${index + 1} 张图片` }),
    h('button', { type: 'button', 'aria-label': `移除第 ${index + 1} 张`, onclick: () => {
      URL.revokeObjectURL(image.url);
      state.images.splice(index, 1);
      renderThumbs();
    } }, '×'))));
}

async function prepareImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error('这张图片打不开，换成截图再试');
  }
  const scale = Math.min(1, 1400 / bitmap.width);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  const slice = height > 4200 ? 2600 : height;
  const blobs = [];
  for (let top = 0; top < height && blobs.length < 6; top += slice - 60) {
    const part = Math.min(slice, height - top);
    const canvas = h('canvas', { width, height: part });
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, width, part);
    context.drawImage(bitmap, 0, top / scale, bitmap.width, part / scale, 0, 0, width, part);
    blobs.push(await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.86)));
    if (top + part >= height) break;
  }
  bitmap.close?.();
  return blobs;
}

async function addImages(files) {
  const form = byId('drop-form');
  showError(form, '');
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    try {
      for (const blob of await prepareImage(file)) {
        if (state.images.length >= 10) throw new Error('一次最多 10 张图片');
        state.images.push({ blob, url: URL.createObjectURL(blob) });
      }
    } catch (error) {
      showError(form, error.message);
      break;
    }
  }
  renderThumbs();
}

const toBase64 = blob => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(reader.result.split(',')[1]);
  reader.onerror = () => reject(new Error('读取图片失败'));
  reader.readAsDataURL(blob);
});

function stopListening() {
  recognition?.stop();
}

function toggleListening() {
  if (recognition) return stopListening();
  const textarea = byId('drop-form').elements.text;
  const mic = byId('mic');
  const base = textarea.value.trim() ? textarea.value.trimEnd() + '，' : '';
  recognition = new Speech();
  recognition.lang = 'zh-CN';
  recognition.interimResults = true;
  recognition.continuous = true;
  recognition.onresult = event => {
    textarea.value = base + [...event.results].map(result => result[0].transcript).join('');
  };
  recognition.onerror = event => {
    if (event.error === 'not-allowed' || event.error === 'service-not-allowed') toast('没有麦克风权限，可以用键盘上的语音输入');
  };
  recognition.onend = () => {
    recognition = null;
    mic.setAttribute('aria-pressed', 'false');
    mic.textContent = '🎤 说话';
  };
  try {
    recognition.start();
    mic.setAttribute('aria-pressed', 'true');
    mic.textContent = '■ 说完了';
  } catch {
    recognition = null;
    toast('这个浏览器不支持页面内语音，可以用键盘上的语音输入');
  }
}

async function submitDrop(event) {
  event.preventDefault();
  const form = byId('drop-form');
  stopListening();
  showError(form, '');
  if (!state.features.ai) return showError(form, 'AI 识别还没配置。可以先点首页的「记余额」手动记。');
  const text = form.elements.text.value.trim();
  if (!text && !state.images.length) return showError(form, '说一句，或者放一张图片。');
  const submit = form.querySelector('[type="submit"]');
  await busy(submit, async () => {
    const images = await Promise.all(state.images.map(async image => ({ mime: 'image/jpeg', data: await toBase64(image.blob) })));
    const { id } = await api('inbox', { text, images });
    waitFor(id);
  }).catch(error => showError(form, error.message));
}

async function waitFor(id) {
  state.waiting = id;
  setDropStage('wait');
  const dialog = byId('drop-dialog');
  for (let attempt = 0; attempt < 90; attempt += 1) {
    await sleep(attempt < 5 ? 1200 : 2000);
    let doc;
    try {
      doc = await api('docs/' + id);
    } catch {
      continue;
    }
    if (doc.status === 'processing') continue;
    const watching = dialog.open && state.waiting === id;
    if (watching) showReview(doc);
    else if (doc.status === 'pending') toast('资料识别好了，在首页或归档里确认');
    refresh().catch(() => {});
    return;
  }
  if (dialog.open && state.waiting === id) {
    dialog.close();
    toast('识别时间有点长，结果出来后会在归档里');
  }
}

function showReview(doc) {
  state.waiting = null;
  const review = byId('drop-review');
  showError(review, '');
  const failed = doc.status === 'failed';
  state.review = { id: doc.id, failed, actions: structuredClone(doc.result.actions ?? []) };
  byId('review-summary').textContent = failed ? '没识别出来' : doc.summary || '整理好了';
  const container = byId('review-actions');
  if (failed) {
    container.replaceChildren(h('p', { class: 'help' }, doc.result.error ? '原因：' + doc.result.error : '可以重试，或者换一张更清晰的图片。'));
  } else if (!state.review.actions.some(action => action.type !== 'archive')) {
    container.replaceChildren(h('p', { class: 'help' }, '这份资料不改账本，会存进归档，复制给 AI 时可以参考。'));
  } else {
    container.replaceChildren(...state.review.actions.filter(action => action.type !== 'archive').map(actionCard));
  }
  byId('review-confirm').textContent = failed ? '重新识别' : '确认';
  setDropStage('review');
}

function field(labelText, action, key, { type = 'text', inputmode = 'decimal', options = null } = {}) {
  const control = options
    ? h('select', { onchange: event => { action[key] = event.target.value; } },
      ...Object.entries(options).map(([value, text]) => h('option', { value, selected: action[key] === value }, text)))
    : h('input', { type, inputMode: type === 'text' ? inputmode : undefined, value: action[key] ?? '',
      oninput: event => { action[key] = event.target.value.trim() || null; } });
  return h('label', { class: 'field' }, labelText, control);
}

function actionCard(action) {
  const titles = { balances: '更新余额', payslip: '工资条', card_bill: '信用卡账单', one_off: '一次性支出', todo: '待办' };
  const card = h('section', { class: 'action-card' });
  const include = h('input', { type: 'checkbox', checked: true, onchange: event => {
    action._skip = !event.target.checked;
    card.classList.toggle('off', action._skip);
  } });
  card.append(h('div', { class: 'action-head' }, titles[action.type], h('label', {}, include, '采用')));

  if (action.type === 'balances') {
    card.append(field('日期', action, 'day', { type: 'date' }));
    for (const item of action.items) {
      card.append(h('div', { class: 'balance-row' },
        h('div', {}, item.name, item.account ? null : h('span', { class: 'tag warn' }, '新账户'),
          h('small', {}, `${KIND_NAMES[item.kind]}${item.currency === 'AUD' ? ' · 澳币' : ''} · 上次 ${item.previous}${item.kind === 'card' ? '（欠款）' : ''}`)),
        h('input', { type: 'text', inputMode: 'decimal', value: item.amount, 'aria-label': item.name + ' 余额',
          oninput: event => { item.amount = event.target.value.trim(); } })));
    }
  } else if (action.type === 'payslip') {
    const check = action.check;
    const diff = Number(check.difference);
    card.append(h('div', { class: 'field-grid' },
      field('实发', action, 'net'), field('个税', action, 'tax'),
      field('应发合计', action, 'gross'), field('所属月份', action, 'month', { type: 'month' })));
    card.append(h('details', { class: 'more-fields' }, h('summary', {}, '其他字段'),
      h('div', { class: 'field-grid' },
        field('发放日', action, 'paid_on', { type: 'date' }), field('类型', action, 'kind', { options: SLIP_KINDS }),
        field('基本工资', action, 'base'), field('绩效', action, 'performance'),
        field('激励', action, 'incentive'), field('加班费', action, 'overtime'),
        field('个人社保公积金', action, 'social'), field('累计专项附加扣除', action, 'special_cum'))));
    card.append(h('p', { class: 'check-line' + (diff ? ' warn' : '') },
      `按累计预扣法（今年第 ${check.months} 个月）：应扣个税 ${exact.format(Number(check.expected_tax))}，应实发 ${exact.format(Number(check.expected_net))}。`,
      diff ? `和工资条差 ${exact.format(Math.abs(diff))}，常见原因是专项附加扣除或补发。` : '和工资条一致 ✓'));
  } else if (action.type === 'card_bill') {
    const cards = (state.more?.accounts ?? []).filter(account => account.kind === 'card' && !account.archived);
    const options = Object.fromEntries(cards.map(account => [account.id, account.name]));
    if (!cards.length) options[''] = '新建「信用卡」账户';
    action.card ??= cards[0]?.id ?? '';
    card.append(field('哪张卡', action, 'card', { options }));
    if (action.duplicates) card.append(h('p', { class: 'help' }, `其中 ${action.duplicates} 笔之前归档过，会自动跳过。`));
    const list = h('div');
    const draw = () => {
      const total = action.items.reduce((sum, item) => sum + Number(item.amount || 0), 0);
      list.replaceChildren(h('p', { class: 'help' }, `${action.items.length} 笔，合计 ${exact.format(total)}。点「一次性」的会从日常花销里剔除。`),
        ...action.items.map((item, index) => {
          const flag = h('button', { class: 'chip', type: 'button', 'aria-pressed': String(item.one_off), onclick: () => {
            item.one_off = !item.one_off;
            flag.setAttribute('aria-pressed', String(item.one_off));
          } }, '一次性');
          return h('div', { class: 'bill-row' },
            h('div', {}, item.merchant, h('small', { class: 'help' }, ' ' + formatDay(item.day) + (item.currency === 'AUD' ? ' · 澳币' : ''))),
            h('input', { type: 'text', inputMode: 'decimal', value: item.amount, 'aria-label': item.merchant + ' 金额', oninput: event => { item.amount = event.target.value.trim(); } }),
            h('div', { class: 'bill-controls' },
              h('select', { 'aria-label': '分类', onchange: event => { item.category = event.target.value; } },
                ...CATEGORIES.map(value => h('option', { value, selected: value === item.category }, value))),
              flag,
              h('button', { class: 'icon-button', type: 'button', 'aria-label': '去掉这笔', onclick: () => { action.items.splice(index, 1); draw(); } }, '×')));
        }));
    };
    draw();
    card.append(list);
  } else if (action.type === 'one_off') {
    card.append(field('是什么', action, 'item'), h('div', { class: 'field-grid' },
      field('金额', action, 'amount'), field('日期', action, 'day', { type: 'date' })));
  } else if (action.type === 'todo') {
    if (action.action === 'done') card.append(h('p', {}, '标记完成：' + action.title));
    else card.append(field('内容', action, 'title'), field('日期（可选）', action, 'due', { type: 'date' }));
  }
  return card;
}

async function confirmReview() {
  const review = byId('drop-review');
  const button = byId('review-confirm');
  showError(review, '');
  await busy(button, async () => {
    if (state.review.failed) {
      await api('docs/retry', { id: state.review.id });
      waitFor(state.review.id);
      return;
    }
    const actions = state.review.actions.filter(action => !action._skip).map(action => {
      const copy = { ...action };
      delete copy._skip;
      if (copy.type === 'card_bill' && !copy.card) copy.card = null;
      return copy;
    });
    const { done } = await api('docs/confirm', { id: state.review.id, actions });
    byId('drop-dialog').close();
    toast(done.length ? done.join('；') : '已归档');
    await refresh();
  }).catch(error => showError(review, error.message));
}

async function dismissReview() {
  await api('docs/dismiss', { id: state.review.id }).catch(() => {});
  byId('drop-dialog').close();
  await refresh();
}

// 记余额
async function openSnapshot() {
  state.more = await api('more');
  const form = byId('snapshot-form');
  form.reset();
  showError(form, '');
  form.elements.day.value = state.dashboard.today;
  const accounts = state.more.accounts.filter(account => !account.archived);
  byId('snapshot-rows').replaceChildren(...(accounts.length ? accounts.map(account => h('label', { class: 'balance-row' },
    h('div', {}, account.name, h('small', {}, `${KIND_NAMES[account.kind]}${account.currency === 'AUD' ? ' · 澳币' : ''}${account.kind === 'card' ? ' · 填欠款' : ''}`)),
    h('input', { type: 'text', inputMode: 'decimal', name: 'acct-' + account.id, value: plain(account.kind === 'card' ? -account.balance : account.balance) })))
    : [h('p', { class: 'help' }, '先添加一个账户，比如「支付宝」。')]));
  byId('snapshot-dialog').showModal();
}

async function saveSnapshot(event) {
  event.preventDefault();
  const form = byId('snapshot-form');
  const items = [...form.querySelectorAll('input[name^="acct-"]')].map(input => ({ account: input.name.slice(5), amount: input.value.trim() || '0' }));
  await busy(form.querySelector('[type="submit"]'), async () => {
    await api('snapshots', { day: form.elements.day.value, items });
    byId('snapshot-dialog').close();
    toast('余额记好了');
    await refresh();
  }).catch(error => showError(form, error.message));
}

// 更多
function renderMore() {
  const { todos, accounts, notes, settings } = state.more;
  const open = todos.filter(todo => !todo.done);
  byId('todo-list').replaceChildren(...(open.length ? open.map(todo => todoRow(todo, true)) : [h('li', { class: 'empty' }, '没有待办。')]));
  byId('account-list').replaceChildren(...(accounts.length ? accounts.map(account => h('li', { class: 'item clickable', onclick: () => openAccount(account) },
    h('div', { class: 'item-info' }, h('strong', {}, account.name, h('span', { class: 'tag' }, KIND_NAMES[account.kind]), account.archived ? h('span', { class: 'tag' }, '已隐藏') : null)),
    h('div', { class: 'item-side' }, account.kind === 'card' && account.balance < 0 ? '欠 ' : '', account.currency === 'AUD' ? aud(Math.abs(account.balance)) : cny(account.kind === 'card' ? Math.abs(account.balance) : account.balance, true))))
    : [h('li', { class: 'empty' }, '还没有账户。')]));
  byId('note-list').replaceChildren(...(notes.length ? notes.map(note => h('li', { class: 'item clickable', onclick: () => openNote(note) },
    h('div', { class: 'item-info' }, h('strong', {}, note.title, h('span', { class: 'tag' }, LABEL_NAMES[note.label])),
      h('small', {}, note.body.split('\n')[0].slice(0, 60)))))
    : [h('li', { class: 'empty' }, '还没有笔记。')]));
  const form = byId('settings-form');
  form.elements.ef_target.value = plain(settings.ef_target);
  form.elements.aud_rate.value = settings.aud_rate;
  form.elements.special_monthly.value = plain(settings.special_monthly);
}

function openAccount(account = null) {
  const form = byId('account-form');
  form.reset();
  showError(form, '');
  form.dataset.id = account?.id ?? '';
  byId('account-title').textContent = account ? '编辑账户' : '新账户';
  byId('account-archived-label').hidden = !account;
  if (account) {
    form.elements.name.value = account.name;
    form.elements.kind.value = account.kind;
    form.elements.currency.value = account.currency;
    form.elements.archived.checked = Boolean(account.archived);
  }
  byId('account-dialog').showModal();
}

function openNote(note = null) {
  const form = byId('note-form');
  form.reset();
  showError(form, '');
  form.dataset.id = note?.id ?? '';
  byId('note-delete').hidden = !note;
  form.elements.label.value = 'self_reported';
  if (note) {
    form.elements.title.value = note.title;
    form.elements.label.value = note.label;
    form.elements.body.value = note.body;
  }
  byId('note-dialog').showModal();
}

async function openContext() {
  const { text } = await api('context');
  byId('context-text').textContent = text;
  byId('context-dialog').showModal();
}

async function copyContext() {
  const text = byId('context-text').textContent;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const range = document.createRange();
    range.selectNodeContents(byId('context-text'));
    getSelection().removeAllRanges();
    getSelection().addRange(range);
    document.execCommand('copy');
  }
  toast('已复制，去 AI 对话里粘贴');
}

function showLogin() {
  byId('workspace').hidden = true;
  byId('dock').hidden = true;
  byId('login-screen').hidden = false;
}

async function start() {
  byId('login-screen').hidden = true;
  byId('workspace').hidden = false;
  byId('dock').hidden = false;
  byId('logout').hidden = !state.features.login;
  await refresh();
}

function bind() {
  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => button.closest('dialog').close());
  }
  for (const button of document.querySelectorAll('[data-nav]')) button.addEventListener('click', () => navigate(button.dataset.nav));
  byId('drop-dialog').addEventListener('close', () => {
    stopListening();
    state.waiting = null;
  });
  byId('open-drop').addEventListener('click', () => {
    openDropDialog();
    if (!state.more) api('more').then(more => { state.more = more; }).catch(() => {});
  });
  byId('drop-form').addEventListener('submit', submitDrop);
  byId('pick-images').addEventListener('change', event => {
    addImages([...event.target.files]);
    event.target.value = '';
  });
  byId('drop-form').elements.text.addEventListener('paste', event => {
    const files = [...event.clipboardData.files].filter(file => file.type.startsWith('image/'));
    if (files.length) {
      event.preventDefault();
      addImages(files);
    }
  });
  byId('mic').addEventListener('click', toggleListening);
  byId('review-confirm').addEventListener('click', confirmReview);
  byId('review-dismiss').addEventListener('click', dismissReview);
  byId('nudge').addEventListener('click', openSnapshot);
  byId('open-snapshot').addEventListener('click', () => openSnapshot().catch(error => toast(error.message)));
  byId('pending-banner').addEventListener('click', () => navigate('archive'));
  byId('snapshot-form').addEventListener('submit', saveSnapshot);
  byId('snapshot-add-account').addEventListener('click', () => {
    byId('snapshot-dialog').close();
    openAccount();
    byId('account-form').dataset.reopen = 'snapshot';
  });
  byId('copy-context').addEventListener('click', () => openContext().catch(error => toast(error.message)));
  byId('context-copy').addEventListener('click', copyContext);
  byId('card-month').addEventListener('change', event => {
    state.cardMonth = event.target.value;
    renderDetails();
  });
  byId('add-oneoff').addEventListener('click', () => {
    const form = byId('oneoff-form');
    form.reset();
    showError(form, '');
    form.elements.day.value = state.dashboard.today;
    byId('oneoff-dialog').showModal();
  });
  byId('oneoff-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    await busy(form.querySelector('[type="submit"]'), async () => {
      await api('one-offs', { item: form.elements.item.value, amount: form.elements.amount.value.trim(), currency: form.elements.currency.value, day: form.elements.day.value });
      byId('oneoff-dialog').close();
      await refresh();
    }).catch(error => showError(form, error.message));
  });
  byId('todo-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    await busy(form.querySelector('[type="submit"]'), async () => {
      await api('todos', { title: form.elements.title.value, due: form.elements.due.value || null, repeat: form.elements.repeat.value });
      form.reset();
      await refresh();
    }).catch(error => toast(error.message));
  });
  byId('add-account').addEventListener('click', () => openAccount());
  byId('account-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    const data = { name: form.elements.name.value, kind: form.elements.kind.value, currency: form.elements.currency.value };
    await busy(form.querySelector('[type="submit"]'), async () => {
      if (form.dataset.id) await api('accounts/update', { ...data, id: form.dataset.id, archived: form.elements.archived.checked });
      else await api('accounts', data);
      byId('account-dialog').close();
      if (form.dataset.reopen === 'snapshot') {
        form.dataset.reopen = '';
        await openSnapshot();
      }
      await refresh();
    }).catch(error => showError(form, error.message));
  });
  byId('add-note').addEventListener('click', () => openNote());
  byId('note-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    await busy(form.querySelector('[type="submit"]'), async () => {
      await api('notes', { id: form.dataset.id || undefined, title: form.elements.title.value, label: form.elements.label.value, body: form.elements.body.value });
      byId('note-dialog').close();
      await refresh();
    }).catch(error => showError(form, error.message));
  });
  byId('note-delete').addEventListener('click', async () => {
    const form = byId('note-form');
    if (!confirm('删除这条笔记？')) return;
    await api('notes/delete', { id: form.dataset.id });
    byId('note-dialog').close();
    await refresh();
  });
  byId('settings-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    showError(form, '');
    await busy(form.querySelector('[type="submit"]'), async () => {
      await api('settings', { ef_target: form.elements.ef_target.value.trim(), aud_rate: form.elements.aud_rate.value.trim(), special_monthly: form.elements.special_monthly.value.trim() });
      toast('设置已保存');
      await refresh();
    }).catch(error => showError(form, error.message));
  });
  byId('login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.target;
    showError(form, '');
    await busy(form.querySelector('[type="submit"]'), async () => {
      await api('login', { password: form.elements.password.value });
      form.reset();
      await start();
    }).catch(error => showError(form, error.message));
  });
  byId('logout').addEventListener('click', async () => {
    await api('logout', {});
    showLogin();
  });
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    installPrompt = event;
  });
  byId('install').addEventListener('click', async () => {
    if (installPrompt) {
      installPrompt.prompt();
      installPrompt = null;
    } else {
      byId('install-dialog').showModal();
    }
  });
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => { if (state.view === 'details' && state.details) renderTrend(state.details.snapshots); }, 200);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !byId('workspace').hidden) refresh().catch(() => {});
  });
}

bind();
navigator.serviceWorker?.register('/sw.js').catch(() => {});
try {
  state.features = await api('session');
  if (state.features.login && !state.features.active) showLogin();
  else await start();
} catch {
  byId('startup-error').hidden = false;
}
