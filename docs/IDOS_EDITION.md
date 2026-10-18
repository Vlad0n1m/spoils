# SPOILS на iDos Games — один продукт

## 0. Состояние на 09.10.2026: один билд, один сервер

Решение Влада 09.10: одна версия продукта везде — spoils.gg, Android (APK/TWA) и страница iDos
(`idosgames.com/app/8YECHSD4`). Отдельного «iDos-издания» больше нет. Разделы 1–10 ниже — история
сборки издания (05.10), их флаг `IDOS_BUILD` и отдельный стек больше не действуют.

**Что изменилось в коде**

- Флага сборки нет. `IDOS_BUILD` / `NEXT_PUBLIC_IDOS_BUILD` удалены из `apps/web` (`lib/edition.ts`,
  `edition-frame.mjs`, `session.ts`, `request-guard.ts`, `middleware.ts`, `next.config.mjs`, Dockerfile).
  SOL-экономика, кошелёк, `/economy`, `/onchain`, стартовый набор, налог в казну, NPC-лоты в сиде,
  блок Seeker и надпись «iDos Games edition» — одинаковые для всех клиентов.
- Встраивание включено всегда и настраивается **в рантайме** (перезапуск web, без пересборки):
  - `IDOS_TITLE_IDS` (например `8YECHSD4 8YECHSD4-DEV`) → CORS и Bearer-сессии только для точных
    origin `https://8yechsd4.idos.games` и `https://8yechsd4-dev.idos.games`, `/api/idos/*`
    (вход через iDos, магазин SPOILS). Без переменной `/api/idos/*` отвечает 404.
  - `Content-Security-Policy: frame-ancestors 'self' https://idosgames.com https://www.idosgames.com
    <оболочки тайтлов>` ставит `middleware.ts` на каждую страницу. `IDOS_FRAME_ANCESTORS` заменяет список.
  - Cookie spoils.gg остаётся `SameSite=Lax`. Оболочка iDos ходит с `Authorization: Bearer <seal>`
    (та же iron-session печать). Проверки Origin/CSRF (`checkApiMutation`) не ослаблены.
- Контекст «внутри iDos» только на клиенте: оболочка собирается с `NEXT_PUBLIC_SPOILS_SHELL=idos`
  (или страница во фрейме idosgames.com / `*.idos.games`). Там вместо «Connect wallet» —
  «Open on spoils.gg to connect a wallet» (iDos блокирует хосты кошельков). Вкладка SPOILS-магазина
  видна только при живой сессии iDos SDK (как раньше).
- Старый мост через iframe (`components/idos/idos-bridge.tsx`) удалён: оболочка сама собирает лобби
  и шлёт `POST /api/idos/session`.
- Связка аккаунтов: `POST /api/account/link-code` (код 8 символов, 10 минут, одноразовый) и
  `POST /api/account/link {code, confirm?}`; без входа код логинит в аккаунт кода, при входе в другой
  аккаунт — превью и слияние в аккаунт с бо́льшим XP (миграция `020_account_link.sql`,
  `lib/account/*`). iDos-аккаунт может добавить email-вход (`POST /api/account/email`).
- Анонс «$SPOILS rewards are coming»: карточка в лобби, пост в News, строка на лендинге, метка в
  квестах, кнопка «Sell / trade SPOILS» → `https://idosgames.com/app/8YECHSD4/`. Сумм и дат нет,
  в нашей БД ничего не начисляется.

**Оболочка (`deploy/idos-shell`)**

```bash
pnpm install                       # в корне репо (React/Pixi берутся из apps/web)
cd deploy/idos-shell && npm ci
npm run build:zip                  # dist/ + build.zip: API https://spoils.gg, WS wss://game.spoils.gg,
                                   # тайтлы 8YECHSD4 и 8YECHSD4-DEV (переопределяются VITE_*)
```

`build.zip` заливается через MCP тайтла: `begin_build_upload` → `curl -T build.zip "<upload_url>"` →
`finish_build_upload`. До заливки в `Blockchain.IframeConnectHosts` тайтла (`save_blockchain`) должны
быть `spoils.gg` и `game.spoils.gg`; старые `idos.spoils.gg` и `game-idos.spoils.gg` оставить на время
перехода. Второй сервер мира, когда он появится, — ещё одно имя (`game-eu2.spoils.gg`, `docs/OPERATIONS.md` «Второй
сервер мира»); хосты и цвета внутри сервера списка не меняют.

**Переезд игроков iDos-БД → main** — runbook в `docs/OPERATIONS.md`, раздел «Единый билд (iDos Games)»:
дампы → dry-run → запуск → nginx → остановка стека `spoils-idos`.
Скрипт: `apps/web/scripts/migrate-idos-db.ts`.

---

## История: отдельное издание (05.10.2026)

План и состояние отдельной сборки SPOILS для площадки iDos Games и для трека Superteam Kazakhstan ×
iDos Games. Состояние на **05.10.2026**. Пометки: **[проверено]** — видел сам в источнике (MCP-реестр
iDos `@idosgames/mcp`, исходник `@idosgames/core` 0.21.1 на npm, docs.idosgames.com, idosgames.com);
**[не проверено]** — догадка или чужие слова, подтвердить у Ерасыла или на живом тайтле;
**[решает Влад]** — решение владельца, агент его не принимает.

Короткий вывод:

1. Обязательное для трека, по словам Ерасыла: токен игры на Solana, выпущенный через iDos. Сайт
   обещает выпуск токена с bonding curve (без пресейла и доли команды, при капитализации $100K
   ликвидность уходит в DEX, LP сжигаются) **[проверено: текст главной idosgames.com]**. Страница
   `/create-dapp/` рисуется скриптом; шаги, цена и комиссии нигде не описаны **[не проверено]**.
   Выпускает Влад своим кошельком, агент этого сделать не может.
2. iDos хостит только **статичную** сборку на `{titleid}.idos.games` (`begin_build_upload` →
   `finish_build_upload`, право `build:write` у MCP настроек тайтла) **[проверено]**. Наш стек
   (Next.js + Colyseus + Postgres) туда не загружается. Сделано: статичная оболочка
   `deploy/idos-shell` (вход через SDK iDos) + наша игра на своём поддомене в iframe внутри неё.
3. Вход: оболочка входит в iDos (SSO idosgames.com, сохранённая сессия, гость) и передаёт игре
   `UserID` и билет сессии через `postMessage`; наш сервер проверяет билет запросом в Client API iDos
   (`User/GetUsageTime` с `Bearer`-билетом) и только тогда создаёт или открывает аккаунт
   **[механизм проверен по исходнику SDK; привязка билета к UserID — проверить на DEV-тайтле]**.
4. В издании выключена вся SOL-экономика: P2P-рынок и лоты казны, платный стартовый набор, баланс,
   ввод/вывод, dev-пополнение, привязка кошелька, страница `/economy`. Сервер отвечает 404, ссылки и
   кнопки скрыты. Игровой цикл (рейды, лут, CR-торговцы, XP, уровни, пасс, друзья, лидерборды)
   остаётся. Основная сборка без флага ведёт себя как раньше, денежные цифры не тронуты.
5. Задеплоить без Влада нельзя: нужен OAuth MCP настроек тайтла (`/mcp`), тайтл на сайте, VPS с
   доменом и TLS, кошелёк Влада для токена. Пошаговый план — раздел 9, чек-лист сабмита — раздел 10.

---

## 1. Что такое iDos-издание

| | Основная версия | iDos-издание |
|---|---|---|
| Код | монорепо `idosgamessol` | тот же код, флаг сборки `IDOS_BUILD=1` |
| Название в интерфейсе | SPOILS | «SPOILS — iDos Games edition» (`BRAND.name` не меняем, добавляем подпись издания) |
| Где открывается | свой домен, Android TWA | в iframe на idosgames.com (через оболочку на `{titleid}.idos.games`) |
| Вход | логин/пароль, гость, SIWS-кошелёк | аккаунт iDos через оболочку (SSO idosgames.com, гость iDos); наш сервер проверяет билет у iDos (3.3). Свой логин/пароль остаётся запасным при прямом открытии |
| База | своя Postgres | **отдельная** Postgres, отдельный стек web + game-server + cron |
| Поддомен | `SPOILS_DOMAIN`, `game.SPOILS_DOMAIN` | например `idos.SPOILS_DOMAIN` и `game-idos.SPOILS_DOMAIN` **[решает Влад]** |
| Связь с основной версией | — | **нет**: аккаунты, склад, баланс, рынок не общие |
| Деньги | как в `GAME_DESIGN.md` | SOL-экономика выключена (3.5): рынка, баланса, ввода/вывода, платного набора нет; CR, торговцы и цикл рейда те же |

Зачем отдельно: в чужом iframe действуют чужие правила (кошелёк только через сайт iDos, своя
политика cookie), а держать два режима входа и две экономики в одной базе рискованно. Отдельная
база значит, что ошибка в мосте iDos не тронет игроков основной версии.

## 2. Что известно про iDos (выжимка исследования)

Источники: MCP `@idosgames/mcp` (runtime `@idosgames/core` 0.21.0, `@idosgames/wallet` 0.6.2,
`@idosgames/module-sdk` 0.9.0, `@idosgames/react` 0.4.4, `@idosgames/app-shell` 0.11.0;
скиллы authentication, blockchain-system, cloud-code, currency-system, idosgames-getting-started,
idosgames-title-bootstrap; скелет `get_host_scaffold`), docs.idosgames.com, idosgames.com/mcp/.
Копии лежат в scratchpad сессии (`block-b/idos/`).

### 2.1 Как устроена игра на iDos [проверено]

- Проект = «хост-оболочка» (вход + лобби, `mountHost` из `@idosgames/app-shell`) + модули
  (`src/modules/{id}/`). Игра — модуль с `EngineScene` (Three, Phaser или vanilla canvas).
- Тайтл задаётся в `src/idos.title.ts` (`IDOS_TITLE_ID`, 8 символов `[A-Z0-9]`). У каждого тайтла
  есть DEV-копия `{ID}-DEV`.
- Хостинг: `{titleid}.idos.games` (прод) и `{titleid}-dev.idos.games` (DEV). Сборку загружают
  инструментами MCP настроек тайтла `begin_build_upload` → `finish_build_upload` (Vite, Unity
  WebGL и т. п.), статус смотрят через `get_build`/`list_builds`. Загружается **статичная**
  веб-сборка.
- На idosgames.com игра открывается во фрейме. Внутри фрейма прямой доступ к кошельку из игры
  запрещён (решение iDos от 17.09.2026): `depositToken*`, `withdrawToken*`, `loginWithWallet*`,
  `payWithWalletEvm` возвращают `WALLET_USE_SITE_PANEL`, кнопка кошелька вызывает
  `openPlatformWalletPanel()`, то есть карточку кошелька самого сайта.
- Два MCP: кодовый реестр (`npx -y @idosgames/mcp`, без авторизации, подключён) и MCP настроек
  тайтла (`https://site.idosgames.com/api/v2/mcp`, OAuth 2.1, права `config:read`, `config:write`,
  `cloudcode:write`, `ai:generate`). **Второй не подключён: авторизует только Влад** через `/mcp`.

### 2.2 Вход игроков [проверено]

- `client.auth`: гость (device id), email, Google, Apple, Telegram, кошелёк
  (`requestWalletChallenge` + `loginWithWallet`), SSO-код с idosgames.com (`beginSsoRedirect` →
  `loginWithSsoCode`, работает только на `idosgames.com` и `{id}.idos.games`).
- Во фрейме кошелёк сайта подписывает вход в игру сам (`loginWithWalletViaPlatform`).
- `UserID` в тайтле детерминирован (SHA-256 от email + titleID или device id), у разных способов
  входа разные `UserID`.
- У тайтла есть режим доступа `Blockchain.PlayAccess`: `Open` (по умолчанию), `AnyWithLinkedWallet`,
  `WalletOnly`. Есть гейты по балансу токена. Нам нужен `Open`.
- В комментарии скелета: лимит устройств у тайтла по умолчанию один, новый вход вытесняет живую
  сессию на другом устройстве **[проверено как текст комментария, настройку не видел]**.
- Отдельного серверного API «проверь сессию iDos» в открытых документах нет: страница Server API
  в docs.idosgames.com пустая (04.10.2026) **[проверено]**.

### 2.3 Серверная логика: Cloud Code [проверено]

- Свой JS на серверах iDos (`handlers.*`), игра вызывает `client.cloudCode.execute(name, payload)`.
  В `context.UserID` приходит подтверждённый сервером iDos игрок.
- `server.HttpRequest` ходит наружу только на хосты из allow-list тайтла, только по https, не
  больше 3 запросов за вызов, с лимитом 10 с. Ключи подставляются как `{{secret:NAME}}` и в
  коде не видны.
- Входящие вебхуки: `POST https://api.idosgames.com/api/v2/{titleID}/Public/CloudCode/Webhook/{id}`,
  подпись HMAC-SHA256 в `X-Signature` или токен в `X-Webhook-Token`. Есть расписания (5…10080 мин).
- Публикация скрипта **заменяет всю ревизию**, поэтому сначала читаем текущую.
- Среди `server.*` нет вызова «начислить валюту или предмет». Есть пользовательские данные, данные
  тайтла и квесты. Может ли наш сервер начислять игроку валюту или токен iDos, неясно (вопрос 5).

### 2.4 Валюты, предметы, токен [проверено, кроме выпуска токена]

- Валюты тайтла: виртуальные (целые, `InitialDeposit`, лимиты) и крипто (`CryptoCurrencyDefinition`:
  `Networks[]` с `NetworkID`, `ContractAddress`, `Decimals`, `MinWithdraw`; лимиты вывода в USD,
  KYC-порог; разрешения на ввод, вывод и конвертацию).
- Сети тайтла: `Blockchain.Networks[id]` с `Type: "EVM" | "Solana"`. Для Solana
  `RewardPoolAddress` = Program ID платформы, `VaultDepositAddress` = адрес хранилища для SPL.
- Ввод: игрок сам переводит токен в пул или хранилище, игра сообщает хеш, сервер iDos проверяет и
  зачисляет. Вывод: iDos сразу списывает и выдаёт подпись, игрок отправляет её в сеть. Для вывода
  есть комиссия платформы, минимальный возраст аккаунта (по умолчанию 7 дней), бан за общий адрес
  вывода, дневные и месячные лимиты.
- **Выпуск токена игры:** главная idosgames.com обещает: описываешь игру и токен, подключаешь
  кошелёк, публикуешь; цена идёт по bonding curve; без пресейла и доли команды; при капитализации
  $100K ликвидность переходит на DEX, LP сжигаются; сети BNB Chain и Solana **[проверено как
  маркетинговый текст]**. Сама страница `/create-dapp/` рендерится скриптом, шагов и цен я не
  увидел. В SDK и MCP-реестре инструмента выпуска токена нет **[проверено]**. Выпуск идёт с сайта
  кошельком владельца **[не проверено]**.

### 2.5 Уточнено 05.10.2026

Источники: MCP-реестр (`get_manifest`: `@idosgames/core` 0.21.1, `@idosgames/wallet` 0.6.2,
`@idosgames/module-sdk` 0.10.0, `@idosgames/react` 0.4.4, `@idosgames/app-shell` 0.12.0; скиллы
authentication, blockchain-system, cloud-code, checkout-system, idosgames-getting-started,
idosgames-title-bootstrap, dev-test-loop; `get_host_scaffold`), исходник `@idosgames/core@0.21.1`
(`dist/index.js` с jsdelivr, только чтение), docs.idosgames.com (`llms.txt`, API v2 · User).

**Публикация [проверено].** Право `build:write` у MCP настроек тайтла. Шаги из скилла
idosgames-getting-started: `begin_build_upload { title_id }` → `build_id`, `upload_url` на час,
`asset_base`; собрать статику с `--base=<asset_base>` или `./`; zip содержимого (`index.html` в
корне); `curl -T build.zip "<upload_url>"`; `finish_build_upload { title_id, build_id, deploy }`
→ `TestUrl` (DEV), с `deploy: true` — сразу живая версия; `get_build`, `list_builds`. Использовать
живой id тайтла, не `-DEV`. Пока тайтл не опубликован в дашборде, страницы на idosgames.com нет.
Остальные права MCP: `config:read`, `config:write`, `cloudcode:write`, `ai:generate`,
`kanban:read`, `kanban:write`.

**Свой домен у тайтла [проверено как комментарий в скелете].** Платформа умеет отдавать игру тайтла
на подключённом домене издателя (метка `<meta name="idos-game-host">`), но отдаёт она всё равно
загруженную статику, а не наш сервер. Внешнего адреса игры (URL нашего сервера в настройках тайтла)
в коде и документации нет **[не проверено, вопрос 3]**.

**SSO [проверено по исходнику].** `beginSsoRedirect({ titleID })` уводит на
`https://idosgames.com/sso/?title=…&return_to=…&state=…`; код возвращается во фрагменте URL
(`#idos_sso=…&state=…`), `readSsoCodeFromUrl()` его читает и стирает, `loginWithSsoCode(code)`
меняет на сессию (код живёт 60 с, один обмен, один тайтл). Сервер принимает `return_to` только для
idosgames.com, cloud.idosgames.com, `{id}.idos.games`, `{id}-dev.idos.games` и подключённого домена
тайтла. С нашего поддомена SSO не работает, поэтому вход делает оболочка на `{id}.idos.games`.

**Проверка сессии на нашем сервере [проверено по исходнику и docs API v2].** Клиентский API iDos:
`POST https://api.idosgames.com/api/v2/{TitleID}/Client/{Сервис}/{Действие}/{UserID}`, заголовок
`Authorization: Bearer <ClientSessionTicket>`, тело `{ UserID, ClientSessionTicket, … }`, ответ
`{ Success, Error, Data }`, 401 при плохом или просроченном билете. Наш сервер вызывает
`User/GetUsageTime` (лёгкое чтение, ничего не меняет). Что iDos откажет на билет игрока A в маршруте
игрока B — логично, но не проверено: тест на DEV-тайтле в чек-листе 9.6.

**Экономика iDos [проверено, кроме токена].** Всё, что продаёт тайтл, оценивается `PriceOptions`:
виртуальная валюта тайтла, предметы, крипто-валюта тайтла (баланс в игре, пополняется с кошелька),
покупки Google Play / App Store (`client.purchase`, проверка чеков), реклама, бесплатно. Есть магазин
(`client.store`, витрины, лимиты), лутбоксы, сезоны, лидерборды с наградами, квесты, рефералка
(по умолчанию 5% трат приглашённого в Shop и Marketplace — пригласившему, в виртуальной валюте),
P2P-маркетплейс в валюте тайтла, вывод крипто-валюты с комиссией платформы, минимальным возрастом
аккаунта, KYC-порогом и дневными/месячными лимитами. Внутри фрейма idosgames.com игра не трогает
кошелёк: ввод и вывод — кнопками кошелька сайта. Кто кому платит: игрок платит тайтлу (валюта,
крипто, IAP); платформа берёт комиссию с вывода (процент не опубликован); комиссия платформы с
покупок и с токена (bonding curve, DEX) не опубликована **[не проверено, вопрос 2 и 6]**.

**Документация.** Страницы Server API, Admin API, Secret Key, Platform Settings, Crypto, Integrations
в docs.idosgames.com пустые (05.10) **[проверено]**. Серверного API «начислить валюту игроку» в
открытых источниках нет; Cloud Code тоже не умеет начислять валюту напрямую (`server.*` — данные
игрока и тайтла, квесты `ServerApi`, HTTP наружу).

## 3. План интеграции по шагам

Порядок: сначала то, что не зависит от iDos; потом то, что ждёт ответов.

### 3.1 Флаг сборки и отдельный стек (от iDos не зависит) — сделано

Что уже есть в коде (при выключенном флаге основная сборка ведёт себя как раньше):

1. **Флаг.** `IDOS_BUILD=1` читает `apps/web/next.config.mjs` при сборке и вшивает
   `NEXT_PUBLIC_IDOS_BUILD=1` в клиент и сервер. Поэтому издание — отдельный образ: флаг
   переключается только пересборкой. Логика в `apps/web/src/lib/edition.ts` (и
   `edition-frame.mjs`, его читает next.config), тесты в `edition.test.ts`.
2. **Название.** `BRAND.edition` = «iDos Games edition», `BRAND.fullName` = «SPOILS — iDos Games
   edition» (`apps/web/src/lib/brand.ts`). `BRAND.name` везде остаётся «SPOILS» (логотипы, текст
   подписи кошелька). Полное имя видно в заголовке вкладки и вверху меню аккаунта (☰). В шапку меню
   подпись ещё не выведена: файл `menu-top-bar.tsx` сейчас правит другая задача.
3. **Работа во фрейме.**
   - Заголовок `Content-Security-Policy: frame-ancestors 'self' https://idosgames.com https://www.idosgames.com`
     на всех страницах, только в издании. Список меняется через `IDOS_FRAME_ANCESTORS`
     (https-адреса через пробел или запятую, заменяют список по умолчанию; `*`, `http://` кроме
     localhost, пути и прочий мусор отбрасываются, а если ничего не осталось — берутся адреса по
     умолчанию). `X-Frame-Options` не отправляется ни в одной сборке; в nginx его тоже не добавлять.
   - **Компромисс по `*.idos.games`.** Шаблона `https://*.idos.games` в списке по умолчанию нет: там
     лежат статические сборки всех издателей, и любая чужая игра могла бы встроить наше издание с
     той же partitioned-сессией игрока и подставить кнопки покупки/выставления (clickjacking).
     Цена: если iDos показывает игру через оболочку `https://<titleid>.idos.games` (§3.2), фрейм не
     откроется, пока в `IDOS_FRAME_ANCESTORS` не добавлен точный адрес нашего тайтла, например
     `IDOS_FRAME_ANCESTORS="https://idosgames.com https://www.idosgames.com https://<titleid>.idos.games"`
     (frame-ancestors проверяет всех предков). Шаблон можно вписать только сознательно — сборка
     предупредит об этом.
   - **Защита от CSRF.** Cookie `SameSite=None` уходит и с чужих сайтов, поэтому `src/middleware.ts`
     (`checkApiMutation` в `lib/request-guard.ts`) на каждом изменяющем `/api`-запросе
     (POST/PUT/PATCH/DELETE) отвечает 403 на cross-site / чужой `Origin` и 415 на тела форм
     (`text/plain`, urlencoded, multipart). Запросы самой страницы во фрейме iDos — `same-origin`,
     они проходят. Маршруты игрового сервера (HMAC) и cron (Bearer) проверяются своими ключами.
     Работает в обеих сборках.
   - Cookie сессии в издании: `SameSite=None; Secure; Partitioned` (`lib/session.ts`
     → `editionSessionCookie()`). В основной сборке остаётся `lax`. Partitioned-cookie живёт только
     внутри idosgames.com: если открыть поддомен издания напрямую, вход будет отдельный. Safari может
     резать сторонние cookie и так **[не проверено на устройствах]**, запасной путь — токен сессии в
     заголовке (не сделан).
   - Внутри фрейма (`window.top !== window.self`) пункт «Connect wallet» в меню аккаунта и блок
     привязки кошелька на `/wallet` (выбор кошелька, «Get Phantom») скрыты: во фрейме iDos кошелёк
     ведёт сайт. Вне фрейма (поддомен издания открыт напрямую) они остаются.
   - Pointer Lock и полноэкранный режим во фрейме зависят от атрибутов `allow` у фрейма iDos
     (вопрос 3).
4. **Отдельный стек.** `deploy/idos.compose.yml` — надстройка над `docker-compose.yml`: свой
   compose-проект `spoils-idos` (своя сеть, свои образы, свой том Postgres — значит, своя база),
   свой файл переменных `.env.idos.local`, свои порты (web 3100, игровой сервер 2667),
   `GAME_SERVER_ID` по умолчанию `idos-world-1`. Образ web собирается по тому же
   `apps/web/Dockerfile`, что и основной, с аргументами `IDOS_BUILD` и `IDOS_FRAME_ANCESTORS` (в
   основной сборке они пустые). Nginx: `deploy/nginx/spoils-idos.conf`, `idos.<домен>` → web
   издания, `game-idos.<домен>` → WebSocket.
5. **SOL-экономика выключена** (05.10, см. 3.5): сервер отвечает 404, ссылки и кнопки скрыты.
6. **`IDOS_TITLE_IDS`** (сборка и рантайм): id тайтлов, чья оболочка может входить (`ABCD1234`,
   `ABCD1234-DEV`). Из него при сборке берутся адреса оболочек для моста и, если
   `IDOS_FRAME_ANCESTORS` не задан, для `frame-ancestors` (точные адреса, без шаблонов).

#### Как собрать и запустить издание

На сервере, из корня репозитория:

1. Создать `.env.idos.local` (имя уже в `.gitignore` и `.dockerignore`, в git и в образ не
   попадёт): `cp .env.example .env.idos.local` и заполнить. Секреты **новые**, не копировать из
   основного `.env`: `SESSION_SECRET`, `CRON_SECRET`, `GAME_SERVER_HMAC_SECRET`, `POSTGRES_PASSWORD`,
   `MASTER_SEED_HEX`, `CHAIN_HASH_SALT` и прочие. Обязательно:
   - `IDOS_BUILD=1` (без него команда ниже остановится с ошибкой — защита от запуска с основным `.env`);
   - `NEXT_PUBLIC_GAME_SERVER_URL=wss://game-idos.<домен>`;
   - `GAME_SERVER_ID=idos-world-1` (или любое имя, но не как в основном стеке);
   - `IDOS_TITLE_IDS=<ID>-DEV` (потом `<ID>`): без него мост входа iDos выключен (3.3);
   - `SIWS_ALLOWED_HOSTS` не нужен: привязка кошелька в издании выключена (3.5);
   - `IDOS_FRAME_ANCESTORS` обычно не задавать: без него разрешены idosgames.com,
     www.idosgames.com и точные адреса оболочек из `IDOS_TITLE_IDS`. Если задан — заменяет весь
     список, и адрес оболочки `https://<titleid>.idos.games` надо вписать самому.
   Переменную `DATABASE_URL` compose подставит сам (своя база в контейнере `postgres` проекта).
2. Запуск (нужен Docker Compose 2.24.4+):

   ```bash
   docker compose -p spoils-idos --env-file .env.idos.local \
     -f docker-compose.yml -f deploy/idos.compose.yml up -d --build
   ```

   Все флаги обязательны: `-p` не трогает основной проект `extract` и его том, `--env-file` берёт
   переменные из `.env.idos.local`, а не из `.env`.
3. Nginx: положить `deploy/nginx/spoils-idos.conf`, заменить `SPOILS_DOMAIN`, выпустить сертификат
   (`certbot --nginx -d idos.<домен> -d game-idos.<домен>`). Нужен https: cookie издания `Secure`.
4. Проверка: `curl -sI https://idos.<домен>/play | grep -i content-security-policy` должен показать
   `frame-ancestors 'self' https://idosgames.com https://www.idosgames.com …`. На основном домене
   заголовок другой: только `frame-ancestors 'self'` (аудит безопасности, `src/lib/security-headers.mjs`).
5. После смены `IDOS_BUILD`, `IDOS_FRAME_ANCESTORS` или любого `NEXT_PUBLIC_*` — пересобрать образ
   (тот же `up -d --build`).

Локально без Docker: `IDOS_BUILD=1 pnpm --filter web build` (или `IDOS_BUILD=1` в корневом
`.env` для `next dev`) и отдельная база в `DATABASE_URL`. Для теста фрейма с локальной страницы
добавить её адрес, например `IDOS_FRAME_ANCESTORS="https://idosgames.com http://localhost:5173"`.

### 3.2 Клиент игры на хостинге iDos — сделано 05.10 (`deploy/idos-shell`)

**Требование iDos (Ерасыл, 05.10):** игра хостится у iDos на поддомене тайтла; встраивать чужой сайт
(iframe на наш домен) нельзя. Бэкенд (API, игровой сервер, база) остаётся на нашем VPS.

Поэтому `deploy/idos-shell` — уже не оболочка с iframe, а весь клиент: лобби и PixiJS-клиент из
`apps/web`, собранные Vite в статику (`npm run build`, ~20 МБ, 363 файла).

1. Вход iDos (SSO / сохранённая сессия / гость), как раньше; `autoLogin()` только при сохранённой
   сессии (иначе SDK молча создаёт гостя).
2. Билет iDos → `POST https://idos.<домен>/api/idos/session` → **токен сессии** (та же запечатанная
   iron-session, но в заголовке `Authorization: Bearer`, а не в cookie: на поддомене тайтла это
   стороннее cookie, Safari его режет). Первый вход шлёт `Bearer none`. Токен в localStorage.
3. Все `fetch("/api/…")` приложения уходят на `VITE_SPOILS_API_URL` с токеном (`src/api.ts`);
   игровой сервер — `VITE_SPOILS_GAME_SERVER_URL` (Colyseus сам отвечает CORS). Это голый `wss://`-origin: в мире
   гексов путь хоста `/h1`…`/h4b` клиент добавляет сам из ответа входа, сборка отказывает адресу с путём, не `ws(s)` и
   `ws://` на публичный хост (`deploy/idos-shell/game-server-url.ts`, WP-17).
4. Next-специфичное заменено заглушками: `next/link`, `next/navigation` (`src/shims`); панели лобби
   `/play?panel=…` маппятся на путь страницы (`src/nav.ts`); ссылки на другие страницы сайта
   (новости, правила) открываются на `idos.<домен>` в новой вкладке; шрифты свои (`src/fonts`).
5. Пути к `public/` переписываются в относительные при сборке (тестовая копия живёт в `/v/<build>/`).

Сервер (только `IDOS_BUILD=1`): `lib/session.ts` читает токен из заголовка; CORS и исключение из
CSRF-проверки — только для origin тайтла (`https://<id>.idos.games`, `-dev`) из `IDOS_TITLE_IDS`.

```bash
cd deploy/idos-shell && npm ci
VITE_SPOILS_API_URL=https://idos.spoils.gg VITE_SPOILS_GAME_SERVER_URL=wss://game-idos.spoils.gg \
  VITE_IDOS_TITLE_IDS="8YECHSD4 8YECHSD4-DEV" npm run build
cd dist && zip -qr ../build.zip . -x ".well-known/*" ".gitkeep" && cd ..
```

Проверено 05.10 на тестовой копии (версия 5): гость iDos → мост → аккаунт, лобби с фоном, рейд
через `wss://game-idos.spoils.gg`, стрельба. Подмена `userId` → 401, `/api/me` без токена — без
игрока, чужой origin не получает CORS-заголовков.

### 3.3 Мост входа (auth bridge) — сделано, вариант Б

1. Оболочка (3.2) входит в iDos.
2. Страница издания в iframe (`components/idos/idos-bridge.tsx`, в корневом layout только при
   `IDOS_BUILD=1`) шлёт «hello» каждому разрешённому адресу оболочки (`NEXT_PUBLIC_IDOS_SHELL_ORIGINS`,
   собирается из `IDOS_TITLE_IDS` при сборке) и ждёт ответ только от `window.parent` с этого адреса.
3. Ответ уходит в `POST /api/idos/session` (same-origin, CSRF-проверка middleware). Сервер:
   тайтл должен быть в `IDOS_TITLE_IDS` (рантайм); если сессия уже этого игрока — `same`, без
   запроса в iDos; иначе лимит по IP, проверка билета у iDos (`lib/idos/verify.ts`, таймаут 5 с, при
   сбое iDos — 503, никогда не «пускаем на всякий случай»).
4. Аккаунт: `users.idos_user_id = "{TitleID}/{UserID}"` (unique, миграция 013; DEV и прод — разные
   аккаунты). Первый вход создаёт пользователя: ник из имени iDos по нашим правилам или `raider_NNN`,
   email-заглушка `<sha256>@idos.invalid` (домен `.invalid` не доставляется), пароль не bcrypt — вход
   по паролю в такой аккаунт невозможен. Дальше обычная cookie-сессия издания.
5. Страница перезагружается один раз; при следующих загрузках сервер отвечает `same`.

Билет сессии iDos проходит через наш сервер один раз и нигде не сохраняется. В URL он не попадает.
В основной сборке `/api/idos/*` — 404 (middleware и сам маршрут).

Вариант А (Cloud Code + `server.HttpRequest` на наш хост с `{{secret:…}}`) остаётся запасным, если
iDos не привязывает билет к UserID: тогда меняем `verify.ts` на приём подписанного билета от
обработчика Cloud Code.

### 3.4 Токен игры на Solana через iDos

1. Тайтл: web3, сеть Solana **[решает Влад + ответ iDos: mainnet или devnet]**.
2. Выпуск через idosgames.com → Create (`/create-dapp/`): описание игры и токена, кошелёк Влада,
   публикация. Подписывает Влад; стоимость и комиссии **[решает Влад, не проверено]**.
3. Привязка к тайтлу: `CryptoCurrencies[<id>]` с `Networks[{ NetworkID: "solana", ContractAddress: <mint> }]`
   и `Blockchain.Networks.solana`. Если сайт делает это сам — проверить через `get_currency` /
   `get_blockchain` MCP настроек тайтла **[не проверено]**.
4. Где токен виден: страница и карточка тайтла на idosgames.com, кошелёк сайта (ввод/вывод — только
   там), README и сабмит (адрес mint, ссылка на Solscan).
5. В нашу экономику токен не входит: курсов к CR нет, наград в токене из нашего кода нет (серверного
   начисления у iDos нет, см. 2.5). Возможные награды в токене — только конфигом iDos (лидерборды,
   сезоны, магазин тайтла) **[решает Влад: размер]**.

### 3.5 Экономика издания: что убрано, что остаётся, что заменяет iDos — сделано

Основание: на iDos деньги ходят через тайтл (его валюты, магазин, крипто-валюта = токен игры, кошелёк
сайта), а не через P2P-торговлю за SOL с нашим кастодиальным балансом; во фрейме сайта игра к
кошельку не допускается. Поэтому в издании вся SOL-часть выключена **на сервере** (404) и **в UI**
(скрыто). Переключатель один: `IDOS_BUILD=1` → `lib/edition.ts` (`SOL_ECONOMY`, `EDITION_UI`,
`editionBlock`). Основная сборка не меняется; денежные цифры не тронуты.

| Наше (основная версия) | В издании | Как |
|---|---|---|
| P2P-рынок (с 05.10 за CR), лоты казны, SOL-эскроу | **CR-рынок остаётся** (с 05.10, вечер), лотов казны нет, SOL-эскроу убран | `/api/market/*` работает; `/api/onchain` → 404; Shop = Market · Traders · SPOILS; цена лота не выше цены торговца на тот же def (см. «Магазин SPOILS») |
| Платный стартовый набор (SOL) | **убрано**; без набора игрок идёт в рейд с базовым снаряжением (как сейчас у всех без набора) | `/api/stash/starter` → 404; карточка набора и «Buy starter kit» скрыты. Набор за CR или за валюту тайтла iDos — **[решает Влад]** (новая цена = новая денежная цифра) |
| Баланс SOL, ввод, вывод, dev-пополнение | **убрано** | `/api/wallet/*`, `/api/withdraw` → 404; плашка баланса и «Wallet» в складе скрыты; `/wallet` → редирект на `/play` |
| Привязка кошелька (SIWS) | **убрано** (кошелёк ведёт сайт iDos) | `/api/wallet/link*` → 404; «Connect wallet» скрыт |
| Страница `/economy` и `/api/economy/stats` | **убрано** (это прозрачность SOL-экономики) | редирект на `/play`, API → 404, ссылки скрыты |
| CR, торговцы, автопродажа хлама | остаётся | без изменений |
| Рейды, лут, потерянный пул, XP, уровни, пасс, квесты, друзья, пати, лидерборды | остаётся | без изменений |
| Вход | аккаунт iDos через мост (3.3); свой логин/пароль и гость — запасной при прямом открытии | `/api/idos/session` |
| Токен игры (SPL через iDos) | крипто-валюта тайтла; ввод/вывод кошельком сайта | вне нашего кода (3.4) |
| Награды за лидерборды и сезоны | в нашей игре только косметика, как и раньше; призы в валюте/токене — конфигом лидербордов iDos | **[решает Влад]**, после ответа iDos о начислениях |

Тексты без SOL: правила (Info · Rules: блок «Credits» вместо «Two currencies»), Shop · Traders
(«Credits stay in the game…»), подсказка Shop, гейт склада, пустой склад, лендинг, меню аккаунта
(«iDos Games account» вместо email-заглушки), aria-метка дока. Дочищено 05.10: страница `/alpha` и
строки альфы на лендинге, в регистрации и в Info (`content/alpha.ts`: «No real money…» вместо тестового
рыночного баланса, без набора, кошелька и ссылки на Economy), патч-ноуты (`content/news.ts`: без блока
Sign-In with Solana, «Valuables go back into the loot pool» вместо казны), правила Info («valuables go
back to the lost pool»), ссылки «Economy» на `/news` и в правилах, пустой лоадаут («Buy gear from the
traders» вместо «Buy a starter kit»), множитель хламщика в чеке рейда («junker ×» вместо «market ×»).

Предметы казны в издании. В основной версии в казну (`items.state = 'treasury'`) уходят: налог 1%
с входящей в потерянный пул стоимости (`enterPool` → `applyTreasuryTax`) и уники, исчезнувшие с
трупом игрока или с земли (A6, `expireToTreasury`); казна потом продаёт их на рынке. В издании рынка
нет, и такие предметы копились бы навсегда, поэтому (`lib/economy/pool.ts`, параметр `treasury`,
по умолчанию `SOL_ECONOMY`):
- налог 1% не берётся: всё, что входит в пул, остаётся в потерянном пуле, аккумулятор `tax_acc` не
  трогается;
- A6-истечение кладёт уники обратно в потерянный пул (`lost_pool`, без износа, без налога, причина
  `expire`); привязанные (bound) и изношенные (0 %) уничтожаются — так же, как по правилам пула;
  в итоге `raids/end` они считаются в `pooled`, `treasury` = 0;
- демо-сид (`scripts/seed-economy.ts`) в издании по умолчанию не создаёт лотов казны (`--listings=0`).
Основная сборка не меняется. Тесты: `lib/inventory/raids.test.ts` («iDos edition (no treasury)…»).

`/api/stash` в издании не отдаёт `balance`, `market` и `kit` (поля опущены, не нули; лишние запросы не
делаются); клиент считает их необязательными (`hasStashMoney`, `lib/lobby/stash-response.ts`).
Награда уровня «Market selling unlocked» в издании не показывается нигде (`defaultSellUnlockLevel` →
null: таблица наград, вкладка Rewards, окно повышения уровня, Info).

#### Магазин SPOILS (05.10, вечер)

Оплата токеном SPOILS (крипто-валюта тайтла `Main`) через магазин тайтла iDos: витрина `spoils`, секция
`pay`, офферы `pay_1k` и `pay_100k` (ровно 1 000 и 100 000 SPOILS, выдают только служебную валюту SR).
Наш сервер покупает `a × pay_100k + b × pay_1k` тикетом игрока (`lib/idos/store-pay.ts`) и выдаёт товар
только если iDos списал ровно столько `Main`, сколько просили (у USD-цены списание 0). Если 100k прошёл,
а 1k нет — заказ `refund_owed`, ничего не выдаём, сумма записана для ручного возврата.

- Цены в центах (`lib/idos/shop-rules.ts`), пересчёт по Jupiter (`IDOS_TOKEN_MINT`, кэш 60 с, без цены
  свежее 10 мин — не продаём), округление вверх до 1 000 SPOILS, все цены в пределах 1–100 ¢.
- Товары: ящики `crate_common` 5 ¢ / `crate_rare` 15 ¢ / `crate_epic` 40 ¢ — случайная вещь этой редкости
  **из потерянного пула** (не печатается), блок продажи 3 рейда; цена × дефицит × спрос; не ниже
  `pool_min_reserve` и 5 вещей редкости. `starter_kit` 10 ¢ (общий дневной лимит 3 с основной версией),
  `cr_pack` 5 ¢ (+2 000 CR, 5 в день), `supporter` 25 ¢ и `patron` 100 ¢ (донат, титул один раз).
- Заказы: `idos_orders` (миграция 017), `pending → paid → delivered | failed | refund_owed`; повтор с тем же
  `requestId` не платит второй раз. API: `GET /api/idos/shop`, `POST /api/idos/shop/buy`,
  `POST /api/idos/balance` (только издание, только аккаунт iDos).
- Клиент: вкладка Shop · SPOILS только внутри клиента iDos (`window.__SPOILS_IDOS__`,
  `lib/idos/client-session.ts`).
- Анти-арбитраж: цена лота на CR-рынке не выше цены торговца на тот же def (`traderPriceCap`), в обеих
  сборках.
- Ручной разбор: заказы `refund_owed` и долго висящие `pending` (iDos не ответил) —
  `select * from idos_orders where status in ('refund_owed','pending') order by created_at`.

Оставшиеся хвосты:
- cron `chain-events` (события на Solana devnet от нашего ключа) в издании не трогал: без
  `CHAIN_AUTHORITY_SECRET` он сам отвечает `configured:false`.

### 3.6 Публикация

См. раздел 9 (пошагово) и 10 (сабмит).

## 4. Что уже есть для «meaningful Solana integration» вне iDos

Основная версия: SIWS-привязка кошелька (`components/wallet`, `lib/wallet`, `api/wallet/link`),
SOL-рынок и казна (`lib/inventory`, `api/market`), девнет по умолчанию. В iDos-издании SIWS во
фрейме, скорее всего, не нужен (кошелёк ведёт сайт). Засчитают ли судьи Solana-часть основной
версии вместе с токеном iDos, вопрос 7. В самом издании SOL-часть выключена (3.5): Solana в
издании — это токен игры через iDos.

## 5. Вопросы к Ерасылу (блокер)

Статус 05.10: вопрос 3 частично закрыт (хостинг только статики — есть; внешнего адреса не нашёл),
вопрос 4 закрыт исследованием (проверка билета через Client API, вариант Б сделан; осталось
подтвердить привязку билета к UserID), вопрос 10 закрыт (во фрейме нужен SSO-переход или
сохранённая сессия, оболочка делает оба). Остальные открыты; главные — 1, 2, 7.

1. **Тайтл.** Создание тайтла на сайте уже работает (раньше падало)? Для трека нужен web3-тайтл
   с сетью Solana? Mainnet или devnet?
2. **Токен на Solana.** Как именно выпустить токен игры на Solana через iDos: create-dapp на
   idosgames.com или другой путь? Работает ли bonding curve на Solana mainnet уже сейчас? Сколько
   стоит выпуск и кто платит? Можно ли задать название, тикер, картинку, предложение? Токен сам
   привязывается к тайтлу как крипто-валюта (`CryptoCurrencies` + `Networks[].ContractAddress`)
   или это делаем мы через `save_currency`/`save_blockchain`?
3. **Хостинг.** Можно ли указать у тайтла внешний адрес игры (наш сервер, `idos.<домен>`) или
   только загружать статичную сборку (`begin_build_upload`)? Если только сборку: разрешён ли
   вложенный iframe с нашего домена? Какие `sandbox`/`allow` у фрейма на idosgames.com
   (fullscreen, pointer lock, autoplay, storage access)? Можно ли подключить свой домен?
4. **Проверка игрока на нашем сервере.** Есть ли серверный API, чтобы проверить сессию или
   `UserID` iDos (страница Server API в документации пустая)? Или правильный путь — Cloud Code с
   `server.HttpRequest` на наш хост и `{{secret:…}}`? Кто добавит наш хост в allow-list и секрет в
   Integrations?
5. **Начисления с нашего сервера.** Может ли наш сервер начислить или списать игроку валюту либо
   токен тайтла (награды сезона)? В `server.*` Cloud Code такого вызова нет. Есть ли Server или
   Admin API с Secret Key?
6. **Вывод токена на Solana.** Работает ли SPL-вывод через пул платформы для токена игры? Какая
   комиссия платформы? Нужно ли разработчику пополнять пул? Какие значения по умолчанию у
   `MinAccountAgeDays`, KYC и лимитов?
7. **Требования трека.** «Building with iDos» — это обязательно SDK или модули iDos, или хватает
   тайтла, токена и игры на idosgames.com? Что судьи считают meaningful Solana integration?
   Засчитается ли наша своя Solana-часть (SIWS, SOL-рынок)? Какие поля в форме сабмита: ссылка на
   тайтл, адрес токена, GitHub?
8. **Устройства.** Лимит устройств тайтла по умолчанию один? Можно поднять до 2–3 (телефон + ПК)?
9. **Режим доступа.** Подтвердить, что `PlayAccess = Open` по умолчанию и игру не закроет гейт по
   балансу токена.
10. **SSO во фрейме.** Внутри фрейма idosgames.com игрок входит автоматически сессией сайта или
    должен нажать «Continue with iDos Games» (`beginSsoRedirect`, уход со страницы)?
11. **Телефон.** Игра на idosgames.com с телефона открывается в альбомной ориентации и на весь
    экран? Есть ли Android-приложение iDos, где будет игра?
12. **Бренд.** Можно ли назвать «SPOILS — iDos Games edition» и использовать наш арт? Нужны ли
    логотип или «Powered by iDos»?
13. **Сроки модерации.** Сколько занимает выход тайтла в каталог и есть ли ревью?

## 6. Риски

| Риск | Что будет | Что делаем |
|---|---|---|
| Ерасыл не ответит до 07.10 | интеграция не успеет к 13.10 | запасной минимум: токен через сайт + тайтл + игра по ссылке, вход своим логином; честно описать в сабмите |
| Выпуск токена на Solana через iDos не работает или платный | нет обязательного пункта трека | спросить сразу (вопрос 2); тратить ли деньги на выпуск, решает Влад |
| Создание тайтла всё ещё падает | нечего настраивать и загружать | ждать фикса iDos; оболочку и мост делаем на DEV-конфиге заранее |
| Вложенный iframe, cookie, Safari | на iPhone не держится сессия, нет полноэкранного режима | `Partitioned` cookie, запасной вариант с токеном в заголовке, тест на устройствах |
| Лимит устройств = 1 | вход с телефона выкидывает с ПК | вопрос 8; в мосте не плодить лишние входы (`autoLogin` сначала) |
| Allow-list хоста и секрет в Integrations ставит только владелец тайтла | мост не заработает | Влад делает OAuth для MCP и вписывает секрет сам |
| Токен на bonding curve выглядит как мемкоин | вопросы судей и игроков | в питче и UI токен — значок и награды, без обещаний цены; никаких курсов к CR и SOL |
| Юридический статус токена и денег в РК | см. `ALPHA_PLAN.md`, D1 | без вывода денег в нашем коде; вывод токена ведёт iDos |
| Конфликт команд Colosseum (Влад в Yield AI) | сабмит в Colosseum под вопросом | решает Влад, к iDos-треку не относится |
| Два стека на одном слабом VPS | нагрузка | издание с одним шардом, проверка нагрузки перед live |
| Утечка между изданиями | игроки или деньги смешаются | разные базы, разные секреты, нет общих таблиц |

## 7. График до 13.10.2026 06:59 UTC

Оба дедлайна совпадают: Colosseum 12.10 23:59 PT (PDT, UTC−7) = 13.10 06:59 UTC. Сдаём с запасом,
**12.10 до 18:00 UTC**.

| Дата | Что | Кто | Зависит от |
|---|---|---|---|
| 04.10 вс | план, вопросы Ерасылу | агент, Влад | — |
| 05.10 пн | ✅ флаг, стек, гейтинг SOL-экономики, мост входа, оболочка, тесты | агент | — |
| 05–06.10 | Влад: OAuth MCP настроек тайтла (`/mcp`), тайтл web3 + Solana, DEV-тайтл; VPS, DNS, TLS (9.1–9.3) | Влад | ответ iDos 1, 3 |
| 06.10 | стек издания на VPS, `IDOS_TITLE_IDS=<ID>-DEV`; оболочку на DEV; тест моста (9.6) | агент + Влад (секреты) | OAuth, VPS |
| 06–07.10 | выпуск токена на Solana через iDos, mint в тайтл (9.5) | Влад (кошелёк) | вопрос 2 |
| **07.10** | **контрольная точка**: вход через iDos не работает → запасной путь (Cloud Code, вариант А) или игра по прямой ссылке | Влад | — |
| 08–09.10 | тест на телефоне и ПК во фрейме idosgames.com, исправления | агент | — |
| 10.10 | live-сборка оболочки (`deploy: true`), публикация тайтла, карточка | Влад (дашборд), агент (MCP) | модерация iDos |
| 11.10 | README, демо-видео, тексты сабмита | Влад, агент | — |
| 12.10 | сабмит Superteam Earn и Colosseum до 18:00 UTC | Влад | — |

## 8. Что не трогаем

- Денежные цифры, курсы, комиссии, размер раздачи — только Влад.
- Ключи, сид-фразы, секреты — вписывает Влад, в репозиторий не попадают.
- Работа сессии «Economy»: кнопки стартового набора, cron `economy-daily`, страница `/economy`,
  `econ-sim.mjs`, `ALPHA_PLAN.md`.
- Нейтральный бренд SPOILS без казахстанской или постсоветской подачи (iDos — партнёр, не сеттинг).

## 9. Деплой: пошагово (что делает Влад, что агент)

Агент сам задеплоить не может: OAuth MCP настроек тайтла, создание тайтла, VPS/DNS и кошелёк для
токена — только Влад. Значения переменных в репозиторий не кладём, ниже только имена.

### 9.0 Что нужно от Влада (сводка)

1. Авторизовать MCP `idosgames-title` (`/mcp` в терминальном `claude`): тайтл SPOILS, права
   `config:read`, `config:write`, `build:write`. После этого агент читает настройки и заливает
   оболочку в DEV.
2. VPS с Docker Compose 2.24.4+, nginx, certbot (можно тот же, что для основной версии).
3. Домен и две `A`-записи на IP VPS: `idos.<домен>` (сайт издания) и `game-idos.<домен>` (WebSocket).
4. `.env.idos.local` в корне репозитория на VPS — новые значения (п. 9.2.3), агенту их не показывать.
5. Сказать агенту домен и Title ID — дальше он даёт команды с подставленными значениями.
6. Публичный GitHub-репозиторий (сейчас у репозитория нет remote) — для сабмита (§10).

### 9.0.1 Состояние на 05.10.2026

- VPS Hetzner `spoils-1` (Helsinki, 4 vCPU / 8 ГБ, Ubuntu 26.04), код в `/opt/spoils` (git bundle, не
  GitHub), `.env.idos.local` сгенерирован на сервере (`openssl rand`, chmod 600, значения нигде не
  выводились). Docker 29, Compose 2.40, nginx 1.28, certbot 4; ufw: 22, 80, 443.
- Стек `spoils-idos` поднят, проверки 9.2.6 на 127.0.0.1:3100 зелёные (CSP с `8yechsd4(-dev).idos.games`).
- nginx: catch-all и порт 80 (acme webroot `/var/www/certbot`); полный конфиг с 443 —
  `/root/spoils-idos.conf.full`, ставится после сертификата.
- Ждём: домен `spoils.gg` в реестре .gg (A-записи `idos`, `game-idos`, `game`, `@` → VPS заведены у
  регистратора), затем `certbot certonly --webroot -w /var/www/certbot -d idos.spoils.gg -d game-idos.spoils.gg`.
- 05.10 12:26 UTC домен появился в зоне .gg; сертификат Let's Encrypt (`idos.spoils.gg`, `game-idos.spoils.gg`,
  продление certbot.timer + reload nginx), полный конфиг nginx включён, проверки снаружи зелёные.
- Оболочка v3 (`https://idos.spoils.gg/play`) — Live: https://8yechsd4.idos.games/ и
  https://idosgames.com/app/8YECHSD4/. Проверено: вход iDos SSO и гостем, мост создаёт аккаунт,
  повторный вход — `same`; подменённый `userId` с настоящим билетом → 401 `invalid_session` (9.6.3).
- Известно: свой выстрел рисуется по эху сервера (+RTT +≤50 мс), звук — сразу; исправление — предсказание
  эффектов выстрела в клиенте.

- Основная версия на том же VPS (05.10): проект `extract`, `/opt/spoils/.env` (секреты сгенерированы на сервере;
  `CHAIN_AUTHORITY_SECRET` — из `programs/.keys/authority.json`), Solana **devnet**, тестовое пополнение
  включено (`NEXT_PUBLIC_WALLET_DEV_TOPUP=1`, `WALLET_DEV_TOPUP_PRODUCTION=1`), гостевая игра включена, вывод
  выключен (нет `HOT_WALLET_SECRET_B58`). https://spoils.gg и `wss://game.spoils.gg`, сертификат `spoils.gg`.
  Ключ программы `AHgxhkN5Qu9T9nuV5yBaSU2oR6Xk7XA1QkrYRcUiPgNN` на devnet с балансом 0 — пополнить через
  https://faucet.solana.com, иначе события остаются в очереди.
- 05.10 вечер: основная версия обновлена до 69aec18 (бэкап базы `/root/extract-20261005-1554.dump`, `.env` —
  `/root/env-backup-20261005-1554`). Миграции 014 (маркет за CR), 015 (вещи на Solana), 016 (лут альфы) применены;
  в `.env` добавлен `ONCHAIN_COLLECTION`. Программа событий и `spoils_market` задеплоены на devnet, ключ
  `AHgx…PgNN` пополнен, события пишутся. `/onchain` живой. При перезапуске game-server аннулирован 1 рейд
  (игрок был на карте). Издание iDos (`spoils-idos`) не пересобиралось.

### 9.1 Тайтл и доступ агента (Влад)

1. idosgames.com → дашборд издателя → создать тайтл: web3, сеть Solana. Записать **Title ID**
   (8 символов `[A-Z0-9]`); DEV-копия будет `<ID>-DEV`, её адрес `https://<id>-dev.idos.games`.
2. Подключить MCP настроек тайтла в Claude Code: `.mcp.json` →
   `{"mcpServers":{"idosgames-title":{"type":"http","url":"https://site.idosgames.com/api/v2/mcp"}}}`,
   затем `/mcp` → idosgames-title → авторизовать в браузере. Отметить тайтл и права `config:read`,
   `config:write`, `build:write` (и `cloudcode:write`, если понадобится вариант А). Ключей и
   заголовков нет — OAuth.
3. Настройки тайтла (через дашборд или агентом по MCP после п. 2):
   - `Blockchain.PlayAccess.Mode = Open` (гостей и вход без кошелька не закрывать);
   - лимит устройств — поднять до 2–3, если есть настройка (вопрос 8);
   - карточка: название «SPOILS — iDos Games edition», описание на английском, иконка, скриншоты
     (`docs/screens/`), жанр shooter / extraction;
   - валюты тайтла для нашей игры не нужны (экономика игры живёт на нашем сервере).

### 9.2 Сервер, DNS, TLS (Влад, агент подскажет)

1. VPS (тот же, что основной, если тянет; см. `SCALING.md`), Docker Compose 2.24.4+, nginx, certbot.
2. DNS: `A`-записи `idos.<домен>` и `game-idos.<домен>` → IP VPS.
3. На VPS из корня репозитория: `cp .env.example .env.idos.local`, заполнить **новыми** секретами
   (не копировать основные): `SESSION_SECRET`, `CRON_SECRET` (16+ символов), `GAME_SERVER_HMAC_SECRET`,
   `WORLD_SEED_SECRET`, `POSTGRES_PASSWORD`, `MASTER_SEED_HEX` (64+ hex; без него `/api/idos/session` не
   создаст аккаунт), `CHAIN_HASH_SALT`. Генерация, например: `openssl rand -hex 32`. Обязательно:
   - `IDOS_BUILD=1`
   - `IDOS_TITLE_IDS=<ID>-DEV` (на время теста), потом `<ID>` или `"<ID> <ID>-DEV"`
   - `NEXT_PUBLIC_GAME_SERVER_URL=wss://game-idos.<домен>`
   - `GAME_SERVER_ID=idos-world-1`
   - `NEXT_PUBLIC_SITE_URL=https://idos.<домен>`
   - `IDOS_FRAME_ANCESTORS` — не задавать (тогда: idosgames.com, www.idosgames.com и адреса
     оболочек из `IDOS_TITLE_IDS`); задавать только если iDos покажет игру с другого адреса
   - `SIWS_ALLOWED_HOSTS` не нужен (привязка кошелька в издании выключена)
4. Запуск:

   ```bash
   docker compose -p spoils-idos --env-file .env.idos.local \
     -f docker-compose.yml -f deploy/idos.compose.yml up -d --build
   ```

   Проверка конфигурации без запуска: тот же набор флагов с `config` вместо `up -d --build`
   (05.10 агент прогнал с заглушками: проект `spoils-idos`, порты 3100/2667 на 127.0.0.1, свой том
   `spoils-idos_postgres_data`, `IDOS_TITLE_IDS` доходит до сборки web).
5. nginx: `deploy/nginx/spoils-idos.conf` → заменить `SPOILS_DOMAIN`, `nginx -t && systemctl reload nginx`,
   `certbot --nginx -d idos.<домен> -d game-idos.<домен>`.
6. Проверки:

   ```bash
   curl -sI https://idos.<домен>/play | grep -i content-security-policy
   #   frame-ancestors 'self' https://idosgames.com https://www.idosgames.com https://<id>-dev.idos.games
   curl -s -o /dev/null -w '%{http_code}\n' https://idos.<домен>/api/market/listings   # 404
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://idos.<домен>/api/withdraw    # 404
   curl -s -o /dev/null -w '%{http_code}\n' https://idos.<домен>/wallet                 # 307 → /play
   ```

7. После смены `IDOS_BUILD`, `IDOS_TITLE_IDS`, `IDOS_FRAME_ANCESTORS` или любого `NEXT_PUBLIC_*` —
   пересобрать образ тем же `up -d --build`.

### 9.3 Сборка и загрузка оболочки (агент по MCP после 9.1; или Влад руками)

```bash
cd deploy/idos-shell
npm ci
VITE_SPOILS_EDITION_URL=https://idos.<домен>/play npm run build
cd dist && zip -r ../build.zip . && cd ..
```

Дальше инструментами MCP `idosgames-title` (живой id тайтла, не `-DEV`):

1. `begin_build_upload { title_id: "<ID>" }` → `build_id`, `upload_url`, `asset_base`;
2. `curl -T build.zip "<upload_url>"` (обычный PUT без заголовков; ссылка живёт час);
3. `finish_build_upload { title_id: "<ID>", build_id, deploy: false }` → `TestUrl` (DEV-адрес);
   если ещё распаковывается — `get_build`;
4. проверить `TestUrl` (9.6), затем `finish_build_upload { …, deploy: true }` — живая версия.

Пока домена нет, для проверки входа на DEV собирать с заглушкой
`VITE_SPOILS_EDITION_URL=https://idos.spoils.invalid/play`: вход iDos / гость проходит, после него
iframe пустой (адрес не существует). Перед боевой заливкой — пересобрать с настоящим адресом.

Без MCP: то же через дашборд iDos (загрузка сборки), если там есть такая кнопка **[не проверено]**.

### 9.4 Публикация тайтла (Влад)

Дашборд → опубликовать тайтл (без этого у живой сборки нет страницы на idosgames.com). Срок
модерации — вопрос 13.

### 9.5 Токен на Solana (Влад, своим кошельком)

1. idosgames.com → Create (`/create-dapp/`): игра SPOILS, токен (название, тикер, картинка — бренд
   нейтральный), сеть **Solana**, подключить кошелёк Влада, опубликовать. Агент кошелёк не трогает.
2. Записать адрес mint, ссылку на Solscan, ссылку на страницу токена.
3. Проверить, что токен привязан к тайтлу: агент по MCP `get_currency` / `get_blockchain`
   (`CryptoCurrencies[…].Networks[].ContractAddress = <mint>`, `Blockchain.Networks.solana`). Если не
   привязан — `save_currency` / `save_blockchain` после согласования с Ерасылом (сначала `get_`, save
   заменяет секцию целиком).
4. Решить **[Влад]**: продаются ли за токен вещи в магазине тайтла, есть ли призы лидербордов в токене.
   В наш код токен не встраиваем.

### 9.6 Сквозная проверка на DEV (агент + Влад)

1. `https://<id>-dev.idos.games` → «Continue with iDos Games» → вход на idosgames.com → возврат →
   игра в iframe, в меню аккаунта «iDos Games account», ник из iDos.
2. Перезагрузка — тот же аккаунт без нового входа на сайте (refresh-токен, ответ моста `same`).
3. **Безопасность моста:** подменить в консоли оболочки `userId` на чужой с тем же билетом →
   `/api/idos/session` должен ответить 401. Если iDos отвечает Success — мост не включать в прод,
   переходить на вариант А (Cloud Code).
4. Гость iDos → отдельный аккаунт издания; рейд, лут, торговцы, XP, пасс работают.
5. Нет вкладки Market, кошелька, набора за SOL; `/api/market/*` → 404.
6. Телефон (Android Chrome, iPhone Safari) во фрейме idosgames.com: ввод, звук, полноэкранный режим,
   сессия держится. Safari и partitioned cookie — риск (раздел 6).
7. Потом `IDOS_TITLE_IDS=<ID>` (или оба), пересобрать web, `deploy: true` для оболочки.

### 9.7 Чек-лист деплоя

- [ ] Тайтл создан (web3, Solana), Title ID записан — Влад
- [ ] MCP `idosgames-title` авторизован с `build:write`, `config:read/write` — Влад
- [ ] DNS `idos.` и `game-idos.` → VPS; TLS выпущен — Влад
- [ ] `.env.idos.local` с новыми секретами и `IDOS_TITLE_IDS` — Влад
- [ ] стек `spoils-idos` поднят, проверки 9.2.6 зелёные — агент
- [ ] оболочка собрана и загружена на DEV, 9.6 пройден (включая п. 3) — агент + Влад
- [ ] токен на Solana выпущен, mint привязан к тайтлу — Влад
- [ ] live-сборка оболочки, тайтл опубликован — Влад/агент
- [ ] README: раздел «iDos Games edition» (ссылка на тайтл, mint, как запустить стек) — агент

## 10. Сабмит: чек-лист

Superteam Earn (трек Superteam KZ × iDos) и Colosseum, дедлайн 13.10.2026 06:59 UTC, сдаём 12.10 до
18:00 UTC. Обновлено 05.10.

**Ссылки (заполнить по мере готовности):**

| Что | Значение | Статус |
|---|---|---|
| Страница тайтла на idosgames.com | https://idosgames.com/app/8YECHSD4/ | live 05.10 |
| Прямой адрес оболочки | https://8yechsd4.idos.games/ | live 05.10 (оболочка v3) |
| Сайт издания | https://idos.spoils.gg/play | live 05.10 |
| Токен (mint, Solscan) | SPOILS / `SPOILS`, mint `2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos`, https://solscan.io/token/2jWPc277xY4HQSnqNBJK9Md6YGaxQBwas3ofjJURidos | выпущен 05.10 10:02 UTC (mainnet); привязку к тайтлу проверить |
| GitHub | — | нет remote, создать репозиторий |
| Трейлер | https://www.youtube.com/watch?v=MunQ4wpESBk | есть |
| Демо-видео с входом через iDos | — | снять после 9.6 |
| Логотип токена | `docs/store/token-{1000,512,256}.png` (прозрачный круг) | есть (05.10) |
| Обложка | `docs/store/cover-1920x1080.jpg`, `cover-1536x1024.jpg` | есть (05.10) |
| Скриншоты | `docs/store/screens/` (лобби, карта); бой, лут, босс, выход — доснять | частично |

**Superteam Earn:**

- [ ] Ссылка на игру: страница тайтла на idosgames.com (и прямой `https://<id>.idos.games`)
- [ ] Built with iDos: тайтл на iDos, вход через SDK `@idosgames/core` (оболочка `deploy/idos-shell`),
      хостинг сборки на iDos, мост входа с проверкой билета на сервере
- [ ] Solana: токен игры на Solana через iDos (mint, Solscan); в основной версии — SIWS и программа
      событий на devnet (упомянуть как задел)
- [ ] GitHub: публичный репозиторий или доступ судьям; README — раздел «iDos Games edition» есть
      (05.10), английское вступление наверху README — сделать
- [ ] Видео: трейлер (ссылка выше) + демо 2–3 мин: вход через iDos → лобби → рейд → лут → выход →
      торговцы/уровень → токен на странице тайтла
- [ ] Описание проекта (EN), 3–5 скриншотов из `docs/screens/`, команда, контакты

**Colosseum** (отдельная форма; вопрос с командой решён 04.10):

- [ ] Название, однострочник, описание (EN)
- [ ] Ссылка на проект (тайтл iDos или основной сайт), GitHub, трейлер, демо-видео
- [ ] Что на Solana: токен через iDos, SIWS, программа событий (devnet)

**Перед отправкой:**

- [ ] Ерасылу: ссылка на тайтл и mint до сабмита (подтвердить, что трек засчитывает такой вариант)
- [ ] Прогнать 9.6 на живом адресе ещё раз в день сдачи
