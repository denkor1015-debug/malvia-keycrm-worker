# KeyCRM MCP Worker

*A Cloudflare Worker that lets Claude operate a real e-commerce business through its CRM.*

**English** · [Українською ↓](#keycrm-mcp-воркер-українська-версія)

## What this is

This is one of the MCP servers I built so that Claude (via Claude Code) can run my
clothing e-commerce business end to end. This particular worker is the bridge between
Claude and **KeyCRM** — the CRM we run the business on — plus **Nova Poshta**, Ukraine's
main delivery service.

Through it, Claude answers questions like *"what's the buyout rate for product 21-183 this
month"*, *"show me the sales funnel by ad campaign"*, or *"P&L for this product"* — by
calling tools that aggregate the data **server-side** and hand back a compact answer,
instead of pulling thousands of raw orders into the model's context. Doing the counting
inside the worker is the whole point: one `get_order` card is ~2,700 tokens, so 70 orders
would burn a quarter of a session's window; the aggregators return ~2,000 for the same job.

It runs in production at `https://keycrm-mcp.malviainua.workers.dev` and is protected by a
shared secret — the server **refuses every request** if that secret isn't configured
(fail-closed).

## Buyout by variant: `get_funnel_by_variant`

Answers *"which colors and sizes get ordered, and, more importantly, which ones customers
actually pick up at the post office"*. It counts **units** (order line × quantity) of one
product; other products in the same order and upsells are left out, and each unit takes
its order's status.

- `buyout_rate` = completed (12) ÷ (completed + refused at the post office: 28 + 32 + 35).
  Units still in transit (9, 20) are not counted yet.
- For the total and for every color, size and color × size: ordered, cancelled (with
  `no_size_29`, "doesn't fit / size not available"), pending, in transit, completed,
  refused, a 95% Wilson interval, and `low_n` when fewer than 20 units were sent.
- Fields for cross-checking: `orders_total` and `orders_by_class` use the same keys as
  `get_funnel_by_product`; `multi_variant_orders` counts orders with 2+ colors, where the
  CRM can't see a partial pickup; `unknown_statuses` lists status ids missing from the tables.

**Long periods.** KeyCRM's `GET /order` cannot filter by product (checked against the API
spec on 2026-10-16), so the worker pages through every order in the window, 50 per page.
The free Cloudflare plan allows 50 subrequests per call, so one call reads at most 45 pages.
If the window needs more, the answer says `complete: false` and carries `next.cursor`, a
short string with the running counts and a checksum. Call again with the same arguments
plus that cursor; the full breakdown arrives with the last call. If KeyCRM answers 429
mid-call, the tool returns the partial result and a cursor instead of an error.

```
get_funnel_by_variant { sku: "21-225", date_from: "2025-11-01", date_to: "2025-11-20" }
```

## Repeat orders by phone number: `find_repeat_orders`

KeyCRM merges two customers only when both the name and the phone match. A customer who
leaves the same number under a different name gets a new customer card, and an operator
sees repeat orders only inside one card. So several live orders pile up on one number:
one is already shipped while the call centre keeps dialling about another.

The tool groups orders by the phone number alone (`buyer.phone` and
`shipping.recipient_phone`, normalised to `380XXXXXXXXX`); the name and `client_id` are
ignored. It is read-only.

- `order_id`: the other live orders on that order's number, created within `window_days`
  of it.
- `date_from` + `date_to`: every group of live orders on one number among the orders
  created in the period, where neighbours in time are at most `window_days` apart.
- Defaults: `window_days` 14; live = statuses before shipping and in transit
  (`live_status_ids`). Completed, refused at the post office and cancelled orders,
  including the manual "Дубль" status, are not live.
- Each order: id, creation time (UTC), status, manager, `client_id`, source, products with
  colour and size. Each group: the last 4 digits of the number, how many customer cards it
  spans, and whether the orders hold the same product and size. The full number is never
  returned.

A long period continues with `next.cursor`, like `get_funnel_by_variant`. A group can
still grow until `window_days` have passed after its last order, so an incomplete call
returns only the groups that are already closed; the cursor tells the next call which
date to re-read from.

```
find_repeat_orders { date_from: "2025-11-01", date_to: "2025-11-14" }
```

## ⚠️ This is the single source of truth for the worker code

Old copies of this file live in the business repo (`Malvia Business/tools/`). **They are
not deployed and not maintained.** The worker code is edited only here.

This was decided on 2026-08-24, after we found three copies had drifted apart (v8.3 in git,
v8.4 in production, an uncommitted v8.5 in the working folder) and nobody knew which was
live. The uncommitted v8.5, with OAuth authorization, still sits in the business repo — if
we ever finish it, it moves here.

## How deployment works

A push to `main` that touches the worker code or `wrangler.toml` runs
[.github/workflows/deploy.yml](.github/workflows/deploy.yml):

1. syntax check;
2. `test/status-tables.mjs` — the status tables must be complete;
3. `wrangler deploy` to Cloudflare;
4. the worker is polled until it returns the expected version. If it hasn't within a
   minute, the step fails.

Code is no longer copied by hand in the Cloudflare dashboard.

### One-time setup

| Where | What |
|---|---|
| Cloudflare → Manage Account → API Tokens | a token with `Account → Workers Scripts → Edit` + `Account Settings → Read`, with an expiry |
| GitHub → Settings → Secrets → Actions | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| `wrangler.toml` | `compatibility_date` — copy it from the worker dashboard, Settings → Runtime |

The token is never stored in the code. It's deleted with a button in GitHub; after that
it's worth revoking in Cloudflare too, so any stale copy becomes dead text.

### Making a deploy wait for approval

GitHub → Settings → Environments → `production` → Required reviewers. Then every deploy
queues until someone approves it by hand.

### Rollback

Cloudflare → worker → Deployments → Rollback. Or `git revert` the commit — the rollback
then travels the same automated path and passes the same checks.

## The worker's own secrets

`KEYCRM_API_KEY`, `NP_API_KEY`, `MCP_SHARED_SECRET` live in Cloudflare and are untouched by
code deploys. They are not in the repository and must not be.

## Why the status-tables test exists

On 2026-08-24 we found that status 35 ("Refused" at the post office) wasn't registered in
either `STATUS_GROUP` or `STATUS.RETURN`. `classifyStatus` returned `unknown`, and 216
orders from July–August silently fell out of **every** aggregate. July's buyout rate read
as 69.6% instead of 56.4% — the bug broke nothing, it just made the numbers wrong, quietly.

`test/status-tables.mjs` checks that every status that actually appears in orders has a
label and lands in some category. A new status in the CRM → the test fails **before**
deploy, not a month later in the reports.

One hole stays open on purpose (documented, not yet closed): `STATUS_REFUSED = 32` in
`getBuyoutByUpsell` and `getBuyoutByCalls` — those two tools count refusals only by status
32 and don't yet see 35 or 28.

---

# KeyCRM MCP-воркер (українська версія)

Cloudflare-воркер, через який Claude ходить у KeyCRM: воронки, P&L по товарах,
підсумки періоду, статистика КЦ. Живе за адресою
`https://keycrm-mcp.malviainua.workers.dev`.

## Викуп по варіантах: `get_funnel_by_variant`

Відповідає на питання *«які кольори й розміри замовляють і, головне, які краще
забирають на пошті»*. Рахує **штуки** (позиція × кількість) одного товару: інші
товари в замовленні й апсейли не рахуються, статус штуки = статус її замовлення.

- `buyout_rate` = виконано (12) ÷ (виконано + відмови на пошті 28 + 32 + 35).
  Те, що ще в дорозі (9, 20), у викуп не входить.
- Для підсумку і кожного кольору, розміру й колір × розмір: замовлено, скасовано
  (окремо `no_size_29` — «Не підійшов / Немає розміру»), чекає відправки, у дорозі,
  виконано, відмова, 95% інтервал Вілсона і `low_n`, якщо відправлено менше 20 штук.
- Для звірки: `orders_total` і `orders_by_class` — у тих самих ключах, що
  `get_funnel_by_product`; `multi_variant_orders` — замовлення з 2+ кольорами
  (частковий викуп CRM не бачить); `unknown_statuses` — статуси поза таблицями.

**Довгий період.** Фільтра за товаром у `GET /order` KeyCRM немає (звірено зі
специфікацією API 16.10.2026), тож воркер гортає всі замовлення вікна по 50. Безкоштовний
Cloudflare дає 50 підзапитів на виклик, тому один виклик читає не більше 45 сторінок.
Якщо треба більше, відповідь каже `complete: false` і несе `next.cursor` — короткий
рядок із проміжними лічильниками й контрольною сумою. Виклич ще раз з тими самими
аргументами і цим cursor; повний розріз прийде в останньому виклику. Якщо KeyCRM
посеред виклику відповість 429, інструмент віддасть частковий результат і cursor, а не помилку.

```
get_funnel_by_variant { sku: "21-225", date_from: "2025-11-01", date_to: "2025-11-20" }
```

## Повторні замовлення за номером телефону: `find_repeat_orders`

KeyCRM зливає покупців лише коли збігаються і ім'я, і телефон. Клієнт, який лишив той
самий номер з іншим іменем, отримує нову картку покупця, а оператор бачить повтор тільки
в межах однієї картки. Так на один номер назбирується кілька живих замовлень: одне вже
їде, а на інше колл-центр ще дзвонить.

Інструмент зводить замовлення за самим номером (`buyer.phone` і
`shipping.recipient_phone`, приведені до `380XXXXXXXXX`); ім'я і `client_id` не
враховуються. Він лише читає.

- `order_id` — інші живі замовлення на номер цього замовлення, створені не далі ніж за
  `window_days` від нього.
- `date_from` + `date_to` — усі групи живих замовлень на один номер серед створених за
  період, де між сусідніми за часом не більше `window_days`.
- Типово: `window_days` 14; живі — статуси до відправки і в дорозі (`live_status_ids`).
  Викуплені, відмови на пошті й скасовані, зокрема ручний статус «Дубль», не живі.
- По замовленню: id, час створення (UTC), статус, менеджер, `client_id`, джерело, товари
  з кольором і розміром. По групі: останні 4 цифри номера, на скільки карток покупця вона
  розкидана і чи однаковий у замовленнях товар і розмір. Повний номер не віддається.

Довгий період продовжується через `next.cursor`, як у `get_funnel_by_variant`. Група
може ще вирости, поки після її останнього замовлення не минуло `window_days`, тому
неповний виклик віддає лише закриті групи, а cursor каже наступному, з якої дати
перечитати хвіст.

```
find_repeat_orders { date_from: "2025-11-01", date_to: "2025-11-14" }
```

## ⚠️ Це єдине джерело правди для коду воркера

У бізнес-репозиторії (`Malvia Business/tools/`) лежать старі копії цього файлу.
**Вони не деплояться і не оновлюються.** Правити код воркера — тільки тут.

Так вирішено після 24.08.2026, коли виявилось, що копій розвелось три
(v8.3 у git, v8.4 у проді, v8.5 незакоммічена в робочій папці), і ніхто вже
не знав, яка з них жива. Незакоммічена v8.5 з OAuth-авторизацією досі лежить
у бізнес-репо — якщо колись доводитимемо її до розуму, переносити сюди.

## Як відбувається деплой

Пуш у `main`, який зачіпає код воркера або `wrangler.toml`, запускає
[.github/workflows/deploy.yml](.github/workflows/deploy.yml):

1. перевірка синтаксису;
2. `test/status-tables.mjs` — таблиці статусів цілі;
3. `wrangler deploy` у Cloudflare;
4. воркер опитується, поки не віддасть очікувану версію. Не віддав за хвилину — крок падає.

Руками в дашборді Cloudflare код більше не копіюємо.

### Що потрібно один раз налаштувати

| Де | Що |
|---|---|
| Cloudflare → Manage Account → API Tokens | токен із правами `Account → Workers Scripts → Edit` + `Account Settings → Read`, з датою протухання |
| GitHub → Settings → Secrets → Actions | `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` |
| `wrangler.toml` | `compatibility_date` — переписати з дашборда воркера, Settings → Runtime |

Токен ніде в коді не зберігається. Видаляється кнопкою в GitHub; після цього
його ще варто відкликати в Cloudflare — тоді стара копія стає мертвим текстом.

### Щоб деплой чекав підтвердження

GitHub → Settings → Environments → `production` → Required reviewers.
Тоді кожна заливка стоятиме в черзі, доки її не схвалять руками.

### Відкат

Cloudflare → воркер → Deployments → Rollback. Або `git revert` коміта — тоді
відкат поїде тим самим автоматичним шляхом і пройде ті самі перевірки.

## Секрети самого воркера

`KEYCRM_API_KEY`, `NP_API_KEY`, `MCP_SHARED_SECRET` живуть у Cloudflare і
деплоєм коду не зачіпаються. У репозиторії їх немає й бути не повинно.

## Навіщо тест таблиць статусів

24.08.2026 знайшли, що статус 35 («Відмова» на пошті) не був заведений
ні в `STATUS_GROUP`, ні в `STATUS.RETURN`. `classifyStatus` повертав `unknown`,
і 216 замовлень за липень-серпень тихо випадали з **усіх** агрегатів. Викуп за
липень читався як 69.6% замість 56.4% — помилка нічого не ламала, просто робила
числа неправильними.

`test/status-tables.mjs` перевіряє, що кожен статус, який реально зустрічається
в замовленнях, має підпис і потрапляє в якусь категорію. Новий статус у CRM →
тест упаде до деплою, а не через місяць у звітах.

Окремо лишається незакрита діра: `STATUS_REFUSED = 32` в `getBuyoutByUpsell`
і `getBuyoutByCalls` — ці два інструменти рахують відмови лише по статусу 32
і не бачать 35 та 28.
