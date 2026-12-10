// Перевірка find_repeat_orders. Запуск: node test/repeat-orders.mjs
//
// Як у variant-funnel.mjs: код вирізається з воркера, без запитів до KeyCRM.
// Замість keycrmGet підставляється фейк, який віддає штучні замовлення і вміє
// фільтри created_between та buyer_phone. Номери телефонів вигадані.

import { readFileSync } from 'node:fs';

const src = readFileSync('src/keycrm-worker-v8.js', 'utf8');
const between = (a, b) => {
  const from = src.indexOf(a), to = src.indexOf(b, from);
  if (from < 0 || to < 0) {
    console.error(`✗ У воркері не знайдено «${a}» … «${b}» — тест не може працювати.`);
    process.exit(1);
  }
  return src.slice(from, to);
};
const fn = head => between(head, '\n}\n') + '\n}\n';

const code = [
  fn('function extractArticle('),
  fn('function variantProp('),
  fn('function isBaseProduct('),
  fn('function getOrderStatuses('),
  fn('async function getAllPages('),
  between('// ⟪variant-funnel⟫', '// ⟪/variant-funnel⟫'),
  between('const REPEAT_LIVE_STATUSES', '// ⟪repeat-orders⟫'),
  between('// ⟪repeat-orders⟫', '// ⟪/repeat-orders⟫'),
  fn('async function findRepeatOrders('),
].join('\n');

let fakeGet = null;
const W = new Function('keycrmGet', code + '; return { rpPhone, findRepeatOrders };')((...a) => fakeGet(...a));

const errors = [];
const eq = (got, exp, what) => {
  if (JSON.stringify(got) !== JSON.stringify(exp)) errors.push(`${what}: очікували ${JSON.stringify(exp)}, отримали ${JSON.stringify(got)}`);
};

// ── Штучні замовлення у формі GET /order з include=buyer,shipping,products.offer,manager ──
const item = (name, color, size, quantity = 1) => ({
  sku: '1', name, quantity, properties: [{ name: 'Колір', value: color }, { name: 'Розмір', value: size }],
});
const dress = (color = 'Чорний', size = '48-50') => item('Сукня 17-276', color, size);
const pack = { sku: null, name: 'пакуванняя', quantity: 1, properties: [] };
const order = (id, status_id, day, phone, client_id, products = [dress()], recipient = phone) => ({
  id, status_id, client_id, source_id: id % 2 ? 2 : 3,
  created_at: new Date(Date.UTC(2025, 10, day, 10)).toISOString(),   // листопад 2025; день > 30 — це грудень
  buyer: { phone }, shipping: { recipient_phone: recipient },
  manager: { full_name: 'Оператор' }, products,
});

const A = '+380000000001', B = '+380000000002', C = '+380000000003', D = '+380000000004',
      E = '+380000000005', F = '+380000000006', G = '+380000000007', H = '+380000000008';
// id ростуть разом із датою створення — як у KeyCRM.
const ORDERS = [
  // A: один номер, три картки покупця, записаний по-різному; «Дубль» і «Виконано» не живі
  order(101, 9,  1, A, 11, [dress(), pack]),
  order(102, 22, 1, A, 12),
  order(103, 1,  1, B, 21),                                          // B: друге — через 20 днів, не повтор
  order(104, 26, 1, C, 31, [dress('Чорний', '48-50')]),              // C: ланцюжок 1 → 10 → 20, одна картка
  order(105, 25, 2, '0000000001', 12, [dress('ЧОРНИЙ ', '48-50')]),
  order(106, 12, 3, A, 13),
  order(107, 2,  3, '38 (000) 000-00-01', 13),
  order(108, 1,  5, D, 41),                                          // D: номер покупця = номер отримувача в 109
  order(109, 1,  6, E, 42, [item('Пальто 21-225', 'Чорний', '48-50')], D),
  order(110, 1,  7, F, 51),                                          // F: одне живе — не група
  order(111, 26, 10, C, 31, [dress('Чорний', '52-54')]),
  order(112, 6,  20, C, 31, [dress('Синій', '48-50')]),
  order(113, 1,  21, B, 21),
  order(114, 1,  22, G, 61),                                         // G: друге скасоване — не група
  order(115, 19, 23, G, 61),
];
// Для cursor: по одному чужому замовленню на день і група H (13 → 17 → 20 листопада).
const EDGE = [];
for (let d = 1; d <= 30; d++) {
  EDGE.push(order(0, 1, d, `+38011100${String(d).padStart(4, '0')}`, 100 + d));
  if (d === 13 || d === 17 || d === 20) EDGE.push(order(0, 1, d, H, 900 + d));
}
EDGE.forEach((o, i) => { o.id = 201 + i; });
const H_IDS = EDGE.filter(o => o.buyer.phone === H).map(o => o.id);

let DATA = ORDERS;
const digits = s => String(s).replace(/\D/g, '');
fakeGet = async (_key, path, p = {}) => {
  if (path === '/order/source') return { data: [{ id: 2, name: 'Сайт' }] };   // id 3 — без назви
  if (path !== '/order') {
    const o = DATA.find(x => x.id === Number(path.split('/').pop()));
    if (!o) throw new Error('KeyCRM API GET 404');
    return o;
  }
  let list = DATA;
  if (p['filter[created_between]']) {
    const [from, to] = p['filter[created_between]'].split(', ').map(s => s.replace(' ', 'T') + 'Z');
    list = list.filter(o => o.created_at >= from && o.created_at <= to);
  }
  if (p['filter[buyer_phone]']) list = list.filter(o => digits(o.buyer.phone).endsWith(digits(p['filter[buyer_phone]']).slice(-9)));
  // Скан періоду — сторінками по 4, щоб перевірити гортання; пошук за номером — як у KeyCRM, по 50.
  const size = p['filter[buyer_phone]'] ? 50 : 4;
  const page = p.page || 1, last = Math.max(Math.ceil(list.length / size), 1);
  return { data: list.slice((page - 1) * size, page * size), last_page: last };
};

// ── 1. Номер ──
eq(['+380000000001', '0000000001', '38 (000) 000-00-01', '', 'немає'].map(W.rpPhone),
   ['380000000001', '380000000001', '380000000001', '', ''], 'номер зводиться до 380XXXXXXXXX');

// ── 2. Період за один виклик ──
const PERIOD = { date_from: '2025-11-01', date_to: '2025-11-30' };
const r = await W.findRepeatOrders('k', PERIOD);
const ids = g => g.orders.map(o => o.id);
eq(r.complete, true, 'період: один виклик');
eq(r.groups.map(ids), [[101, 105, 107], [104, 111, 112], [108, 109]],
   'групи: за номером, без неживих, 20 днів — не повтор, ланцюжок цілий, номер отримувача рахується');
eq(r.groups.map(g => g.phone_tail), ['…0001', '…0003', '…0004'], 'лише останні 4 цифри');
eq(r.groups.map(g => g.client_cards), [3, 1, 2], 'скільки карток покупця');
eq(r.groups.map(g => g.similarity),
   ['той самий товар, колір і розмір', 'той самий товар, інший колір чи розмір', 'різні товари'], 'схожість');
eq(r.summary, { groups: 3, orders_to_tag: 8, groups_across_client_cards: 2,
                by_similarity: { 'той самий товар, колір і розмір': 1, 'той самий товар, інший колір чи розмір': 1, 'різні товари': 1 } },
   'підсумок');
eq(r.groups[0].orders[0], { id: 101, created_at: '2025-11-01 10:00', status_id: 9, status: 'Доставляється',
                            manager: 'Оператор', client_id: 11, source: 'Сайт', items: ['Сукня 17-276 · Чорний · 48-50'] },
   'рядок замовлення: апсейл не показується');
eq(r.groups[2].orders[0].source, 'id 3', 'джерело без назви в довіднику');
eq(r.scan.this_call, { pages: 4, orders_scanned: 15, live_orders: 12, live_with_two_numbers: 1 }, 'службове');
eq(/\d{7}/.test(JSON.stringify(r).replace(/"created_at":"[^"]*"/g, '')), false, 'повного номера у відповіді немає');

// ── 3. Параметри правила ──
eq((await W.findRepeatOrders('k', { ...PERIOD, window_days: 5 })).groups.map(ids), [[101, 105, 107], [108, 109]],
   'window_days 5: ланцюжок C розпався');
eq((await W.findRepeatOrders('k', { ...PERIOD, live_status_ids: [9, 22] })).groups.map(ids), [[101, 102]],
   'live_status_ids: «Дубль» можна порахувати живим');

// ── 4. Одне замовлення ──
const one = await W.findRepeatOrders('k', { order_id: 107 });
eq([one.phone_tail, one.order.live, one.others.map(o => o.id), one.orders_to_tag, one.similarity],
   ['…0001', true, [101, 105], 3, 'той самий товар, колір і розмір'], 'одне замовлення: інші живі на той самий номер');
const dup = await W.findRepeatOrders('k', { order_id: 102 });
eq([dup.order.live, dup.others.map(o => o.id), dup.orders_to_tag], [false, [101, 105, 107], 0],
   'неживе замовлення: інші видно, мітки не було б');
eq((await W.findRepeatOrders('k', { order_id: 113 })).others, [], '20 днів — поза вікном');
eq((await W.findRepeatOrders('k', { order_id: 109 })).others.map(o => o.id), [108], 'пошук і за номером отримувача');
eq(/\d{7}/.test(JSON.stringify(one).replace(/"created_at":"[^"]*"/g, '')), false, 'одне замовлення: повного номера немає');

// ── 5. cursor: частинами = те саме, що за один виклик ──
// Група H лежить на межі першого виклику: 20 замовлень — це по 18 листопада, тож замовлення
// від 13-го іде в cursor за id, від 17-го перечитується, а від 20-го ще не прочитане.
DATA = EDGE;
const edge = { ...PERIOD, window_days: 4 };
const whole = await W.findRepeatOrders('k', edge);
eq([whole.complete, whole.groups.map(ids)], [true, [H_IDS]], 'межа: за один виклик — група H');

const first = await W.findRepeatOrders('k', { ...edge, max_pages: 5 });
eq([first.complete, first.groups, first.next.reread_from, first.next.cursor.includes(`;k=${H_IDS[0]};`)],
   [false, [], '2025-11-14', true], 'неповний виклик: відкриту групу не віддає, старше замовлення лишає в cursor');
let part = first, calls = 1;
const parts = [];
while (!part.complete && calls++ < 10) {
  part = await W.findRepeatOrders('k', { ...edge, max_pages: 5, cursor: part.next.cursor });
  parts.push(...part.groups.map(ids));
}
eq(parts, [H_IDS], 'через cursor — та сама група, один раз і ціла');
eq([part.summary, part.scan.calls], [whole.summary, 3], 'через cursor — той самий підсумок за три виклики');

const bad = async (args, re, what) => {
  try { await W.findRepeatOrders('k', args); errors.push(`${what}: мало впасти, не впало`); }
  catch (e) { if (!re.test(e.message)) errors.push(`${what}: інша помилка — ${e.message}`); }
};
const cur = first.next.cursor;
await bad({ ...edge, cursor: cur.replace(`k=${H_IDS[0]}`, `k=${H_IDS[0] + 1}`) }, /пошкоджено/, 'змінений cursor');
await bad({ ...edge, window_days: 5, cursor: cur }, /пошкоджено/, 'cursor від іншого window_days');
await bad({ ...edge, window_days: 20, max_pages: 2 }, /window_days/, 'вікно, яке не вміщається у виклик');
await bad({}, /order_id або date_from/, 'без аргументів');

// 429 посеред виклику: прочитане не губиться, далі — через cursor.
const realGet = fakeGet;
let n = 0;
fakeGet = async (...a) => { if (a[1] === '/order' && ++n > 5) throw new Error('KeyCRM API GET 429'); return realGet(...a); };
const cut = await W.findRepeatOrders('k', edge);
fakeGet = realGet;
eq([cut.complete, cut.stopped_reason, cut.next.cursor], [false, 'KeyCRM API GET 429', cur], '429: той самий cursor, що й за лімітом сторінок');

if (errors.length) {
  console.error('✗ find_repeat_orders:\n  ' + errors.join('\n  '));
  process.exit(1);
}
console.log('✓ find_repeat_orders: номер, групи, вікно, живі статуси, одне замовлення, cursor і 429 — ок');
