# Раздача SPOILS из reward pool (runbook, 09.10)

Как Влад пополняет пул iDos и как SPOILS доходят до игроков за наши квесты. Основа: скиллы iDos MCP (cloud-code, quest-system, blockchain-system), типы `@idosgames/core` 0.21.1 и `@idosgames/wallet` 0.6.3, схемы `save_currency` / `save_cloud_code`, **живые тесты на `8YECHSD4-DEV` 09.10**. Контекст: [[Платформа iDos]], [[План перехода к единой экосистеме]] (фаза 3), `docs/idos-token-research.md`.

Пометки: ✅ проверено на DEV, 📄 из документации или типов, ❓ не знаем, спросить iDos.

## Коротко
- **10.10:** `Decimals` у Main на live = 6 (исправлено 09.10) ✅. Суммы утверждены Владом: 100 / 200 / 500 SPOILS. Донат: `createPlatformPoolAdapter` из `@idosgames/wallet` 0.6.4 (react/solana) собирает `deposit_spl` сам, Program ID = `RewardPoolAddress` сети → затем `donateToUsersPool(hash)`. IDL больше не нужен.
- Прежний план «наш сервер → incoming webhook → `AddQuestProgress`» **не работает**. Прогресс квеста скрипт пишет только игроку, от чьего имени он запущен (`context.UserID`). Webhook и schedule идут без игрока, а указать чужой `UserID` нельзя ✅.
- **Рабочая цепочка** ✅. Наш сервер вызывает `CloudCode/Execute` **с тикетом игрока** (как уже делает магазин SPOILS). Скрипт проверяет общий ключ, дедуп и дневной лимит, затем `server.AddQuestProgress`. После этого игрок или наш сервер вызывает `ClaimQuestReward`.
- Пока пул пуст, квест выдаёт **`Main_IOU`**, а не отказ ✅. При выводе IOU гасится из пула (`CryptoAutoRepayIouOnWithdrawal=true`) 📄.
- **До пополнения пула** нужно исправить `Decimals 0` у Main (в минте 6). Иначе 1 единица Main в iDos = 1 raw = 0.000001 SPOILS ❓ (см. «Риски»).

## Как пополнить (Влад)
Деньги двигает только Влад, с личного кошелька. Агенты не делают ничего из этого раздела.

1. **Сначала ответ iDos** (вопросы ниже): чинят ли `Decimals`, есть ли кнопка «пополнить пул» в дашборде, и покрывает ли пул квест-награды без `ServerGrantPolicy`.
2. **Путь A — донат в пул игроков** (`UsersWithdrawable`) 📄. Он делается в два шага:
   - на чейне: перевод SPOILS инструкцией `DepositSpl` в программу-пул платформы. В инструкции должны быть зашиты `userID`, `titleID` и `category`; по типам кошелька это тот же перевод, что и при депозите;
   - отчёт хэша: `client.blockchain.donateToUsersPool("solana", txHash)` с сессией iDos-аккаунта Влада.

   В ответе `DonationResponse.AmountNative` — сумма, которую iDos прочитал с чейна. Личный баланс не меняется.
   - Готовой кнопки на сайте мы не видели ❓. Карточка кошелька на idosgames.com делает депозит, а не донат: хэш уйдёт в `DepositToken` и второй раз его не использовать.
   - Своя страница доната возможна только по прямой ссылке `https://8yechsd4.idos.games`. Во фрейме idosgames.com кошелёк отдаёт `WALLET_USE_SITE_PANEL`. Нужен адаптер `depositSpl`, а IDL программы у нас нет ❓.
3. **Путь B — доля разработчика + флаг** (проще). Включить `Currency.CryptoRewardsFromDeveloperShare=true`. Это **общий флаг, а не защищённая запись Main**: на DEV он сохраняется ✅, на live его может поставить Влад или мы с его «да». Тогда нехватку пула игроков покрывает доля разработчика `DeveloperWithdrawable` 📄.
   - Доля разработчика уже растёт сама: SPOILS, потраченные игроками в нашем магазине (`pay_1k` / `pay_100k`), уходят туда 📄. Получается замкнутый круг: продажи в магазине → награды за квесты.
   - Пополнить долю разработчика вручную: `donateToDeveloper("solana", txHash)` (тот же двухшаговый донат).
   - ❓ Нужен ли при этом `ServerGrantPolicy: Backed` на Main. Схема говорит, что политика касается «каждой не-депозитной выдачи, включая квесты», и `null` = Disabled. Но на DEV квест с политикой `null` выдал IOU, а не отказ ✅. Без пула мы не видим, заработает ли реальная выдача.
4. **Комиссии.** Донат: только сетевая комиссия Solana (и, возможно, rent за ATA), платформенная не описана 📄. Вывод игрока: `DeveloperWithdrawalFeePercent` и `CommunityMarketingWithdrawalFeePercent` у нас 0, плюс скрытая платформенная комиссия ❓. Сжигания на Solana нет.
5. **Как проверить баланс пула.** Поля в `get_blockchain`, `get_currency` или клиентском API **нет**: скилл прямо пишет, что `UsersWithdrawable` клиенту не виден 📄. Остаётся:
   - сумма из `DonationResponse.AmountNative` на каждый донат (вести свой учёт);
   - дашборд iDos ❓;
   - косвенно: пока награды приходят в `Main_IOU`, пула не хватает.

## Как раздаётся (механизм)
1. **Квесты в iDos** (`save_quest`, сохраняем только с «да» Влада):
   - цикл `daily`, три квеста `spoils_slot1..3`;
   - у каждого objective `Source:"ServerApi"`, свой `MetricID` (`spoils_slot1`…), `TargetValue:1`;
   - награда `{Type:"CryptoCurrency", CurrencyID:"Main", Amount:N}`.

   Метрики разные специально: один `MetricID` закрывает **все** квесты, которые его слушают ✅ (на DEV один вызов закрыл три тестовых квеста). Суточный сброс даёт естественный лимит: каждый слот один раз в день. `Amount` — целое (long) 📄.
2. **Cloud Code** (`publish_cloud_code`), обработчик `spoilsAward`. Прототип лежит на DEV, rev 5 ✅. Что он делает:
   - сверяет `args.k` с ключом, зашитым в коде скрипта. Клиент кода не видит, логи клиенту закрыты (`RevealLogsToClient:false`). Без ключа — `JavaScriptException: forbidden` ✅;
   - дедуп по `grantId` в `UserCustomData` Internal (`spoils_seen`). Повтор возвращает `{duplicate:true}` ✅;
   - дневной лимит на игрока (`spoils_day`). Превышение возвращает `{reason:"daily_cap"}` ✅;
   - `server.AddQuestProgress(metric, v)` закрывает квест ✅.

   Обработчик внесён в whitelist `Handlers`; без этого `HandlerNotFound` ✅.
3. **Вызов с нашего сервера** ✅:
   - `POST https://api.idosgames.com/api/v2/{TitleID}/Client/CloudCode/Execute/{UserID}`;
   - заголовки `Authorization: Bearer {ticket}`, `X-IG-Platform: Web`;
   - тело `{UserID, ClientSessionTicket, FunctionName:"spoilsAward", FunctionParameter:{k, grantId, metric, value}}`;
   - ответ `Data.FunctionResult`, ошибка скрипта — в `Data.Error`;
   - просроченный тикет → `401 "Session expired"` ✅.
4. **Claim** ✅. В клиенте `@idosgames/core` 0.21.x: `client.quest.claimQuestReward(questID, cycleID?)`. Для daily обязателен `"daily"`, иначе `CycleID is required for cyclic quest` ✅. Пакетно: `claimQuestRewardsBatch([{QuestID, CycleID}])`. Сервер может вызвать сам: `POST …/Client/Quest/ClaimQuestReward/{UserID}` с тикетом. Ответ `Resources.Grant.Standard.Entries` показывает, что пришло: `Main` или `Main_IOU` ✅ (на DEV — `TST_IOU`).
5. **Вывод игроком** — через карточку кошелька iDos. Условия: аккаунт старше 7 дней, антимульти (общий адрес вывода = бан), хватает пула 📄.

### Что ещё проверили и почему не подходит
- `server.AddQuestProgress(m, v, uid)` и `({MetricID, Value, UserID})`: третий аргумент игнорируется, прогресс уходит вызывающему ✅.
- `server.ApplyResourceOperation({Operation, Reason})`: прямая выдача из скрипта, без квеста ✅. По умолчанию `CloudCode resource operations are disabled`. С `ResourcePolicy.Enabled` и пустым пулом: `Players' reward pool and developer share … do not cover a server grant` — отказ, а не IOU, потому что `CryptoIouForScriptsAndAI=false`. Тоже работает только от имени игрока и упирается в `ServerGrantPolicy`.
- Исходящий `server.HttpRequest` (скрипт сам забирает «что должен» с spoils.gg): `Outbound HTTP from CloudCode is not available on the current plan` ✅.
- Schedules не сработали ни разу за 4 слота ✅ (вероятно, тоже ограничение тарифа).
- Webhook: нужен секрет тайтла, а его создают только в дашборде (Integrations); через MCP — нет. Неверная подпись даёт `401 UNAUTHORIZED` ✅. И игрока у webhook всё равно нет.
- Main на DEV не настроен: `Crypto currency 'Main' not found in definitions` ✅. Реальный Main проверить можно только на live.

## Что нужно от iDos (Yerasyl)
1. `Decimals` у Main → 6 (сейчас 0). Как сейчас масштабируются депозит, донат и вывод?
2. Покрывает ли **пул игроков** квест-награду в Main при `ServerGrantPolicy=null`, или нужен `Backed`? Если нужен — включите `{Mode:"Backed", FundingNetworkID:"solana", PerPlayerDailyTokens, TitleDailyTokens}` (лимиты назовёт Влад).
3. Как разработчику пополнить пул: кнопка в дашборде или донат (`DepositSpl` + `DonateToUsersPool`)? Адрес и IDL программы на Solana, минимумы.
4. Где видеть баланс `UsersWithdrawable` и доли разработчика?
5. Входящий webhook не знает игрока. Планируется ли `AddQuestProgress` / grant с явным `UserID`? И доступны ли Outbound HTTP и Schedules на нашем тарифе?
6. Процент платформенной комиссии на вывод.

## Что делаем мы в коде (сделано 10.10, см. «Состояние 10.10»)
- `apps/web/src/lib/idos/`: модуль `spoils-award.ts` по образцу `store-pay.ts`. Делает `CloudCode/Execute` и `Quest/ClaimQuestReward` с тикетом, разбирает `Resources` (Main или IOU).
- Таблица выдач: `grant_id`, `user_id`, `idos_user_id`, `quest_slot`, `day`, `amount`, `status pending|sent|claimed|iou`. Идемпотентность по `grant_id` (`{day}:{slot}:{userId}`), так что дедуп двойной: у нас и в скрипте.
- Триггер: наш сервер закрывает квест в `apps/web/src/lib/quests` (`applyQuestExit`). Если `users.idos_user_id` есть, ставим выдачу в очередь. Отправляем, когда есть живой тикет: следующий запрос из iDos shell (`/api/idos/session` или отдельный `/api/idos/spoils/sync`).
- Без связки с iDos SPOILS нет, только «Свяжи iDos-аккаунт» (фаза 2 плана). На spoils.gg показываем «Забрать на iDos».
- Антиабьюз:
  - только связанные аккаунты;
  - уровень ≥ N и возраст нашего аккаунта (наша БД, до вызова; с 11.10 по умолчанию оба порога выключены: уровень 1, возраст 0);
  - дневной лимит на игрока в скрипте и у нас;
  - общий дневной бюджет тайтла у нас (счётчик в Postgres), а также `TitleDailyTokens`, если iDos включит Backed;
  - квесты без PvP (как в `QUEST_POOL`).
- Ключ скрипта хранить в env (`IDOS_CC_AWARD_KEY`), в production — отдельный ключ. Ключ DEV-прототипа в базу не пишем.
- Пока iDos не ответил: в UI «SPOILS rewards — soon», «обещанные» токены в нашей БД не начисляем.

## Риски
- **Decimals 0 при 6 в минте.** Панель кошелька переводит сумму в raw по `Decimals` из конфига (`@idosgames/wallet`). Значит, 1 Main в iDos ≈ 1 raw = 0.000001 SPOILS ❓. Донат до исправления посчитается в raw. Награда `Amount:100` выведется как 0.0001 SPOILS.
- **IOU.** Награды до пополнения пула — долг. Игрок видит «SPOILS (IOU)», вывод упирается в пул. Не обещать сумм без пула.
- **Тикет.** Выдача возможна, только пока игрок в iDos-сессии. Очередь может висеть днями.
- **Ключ в коде скрипта.** Его видит любой с доступом `config:read` к тайтлу (наш MCP-токен). Ротация = новая публикация скрипта и env.
- **Публикация Cloud Code заменяет весь скрипт.** Сначала `get_cloud_code`, потом дописываем.
- **Пул общий для всех выводов.** Пока он пуст, выводы падают с `users-withdrawable limit reached`, даже у тех, кто внёс депозит.

## Состояние 10.10 (live)
- **Cloud Code live rev 1:** `spoilsAward` (ключ = env `IDOS_CC_AWARD_KEY` на VPS, в базу не пишем), лимит 3 в день, метрики только `spoils_slot1..3`, `value` строго 1.
- **Квесты live:** `spoils_slot1/2/3` (цикл `daily`, `ServerApi`) → 100 / 200 / 500 `Main`. Шаблонные CO-квесты оставлены.
- **Порядок, а не слот:** n-е задание дня (UTC) → `spoils_slot{n}`. `grant_id = {day}:{n}:{userId}`. Суммы — `SPOILS_TASK_REWARDS` в `apps/web/src/lib/idos/spoils-rules.ts`; менять вместе с `save_quest`.
- **Код:** `apps/web/src/lib/idos/spoils-{rules,award,grants}.ts`, миграция `021_spoils_grants.sql` (на проде применена), `POST /api/idos/spoils/sync`, отправка также после `/api/idos/session`. Связка аккаунтов: при слиянии выдачи переезжают к выжившему.
- **Env на VPS:** `SPOILS_REWARDS_ENABLED=true`, `IDOS_CC_AWARD_KEY`; лимиты по умолчанию (уровень ≥ 1, возраст аккаунта не проверяется — SPOILS с первого дня, Влад 11.10; 300 выдач в день на тайтл; `SPOILS_REWARD_MIN_AGE_H` может вернуть порог).
- **Донат в пул:** `https://8yechsd4.idos.games/?donate=1` (только напрямую, не во фрейме idosgames.com), вход iDos-аккаунтом, Phantom/Solflare/Backpack → `deposit_spl` в программу пула → `donateToUsersPool(hash)`. Если отчёт упал — «Retry report» с тем же хэшем, перевод повторно не шлётся. Категория `community_reward` не подтверждена iDos (можно выбрать `game_topup`). RPC mainnet — через наш прокси `spoils.gg/api/idos/solana-rpc` (публичный RPC отдаёт браузеру 403); upstream — env `SOLANA_MAINNET_RPC_URL` или публичный.
- **10.10 Влад пополнил пул** через страницу доната (сумму не называл; баланс пула клиенту не виден). Награды должны идти в `Main`; если где-то пришёл `Main_IOU` — гасится при выводе.

## Соцзадания «Earn SPOILS» (код 10.10, не выкачено)
- Вкладка **Earn** в листе Daily Tasks. Каталог в коде: `apps/web/src/lib/idos/spoils-social.ts`, БД и проверки — `spoils-social-db.ts`, миграция `022_social_tasks.sql`, API `/api/social/tasks/**`, вебхук бота `/api/social/telegram/webhook`.
- 7 разовых заданий, id = метрика = id **постоянного** квеста iDos: `social_x_follow`, `social_tiktok_follow`, `social_youtube_sub`, `social_idos_like`, `social_idos_follow` (по 50), `social_tg_join`, `social_x_post` (по 300).
- Выдача: строка `spoils_grants` с `grant_id = social:{task}:{userId}`, `quest_slot = 0`, тот же flush; claim без `CycleID`, без «один ранг в день». Дневной бюджет отдельный: `spoils_social_days`, env `SPOILS_SOCIAL_DAILY_GRANTS` (500).
- Проверка: визит — 30 с после Open; Telegram — бот привязывает tg-id по `/start <код>`, потом `getChatMember`; пост в X — oEmbed содержит код игрока, id поста и автор не повторяются.
- Нужно от Влада: 7 квестов на iDos, белый список метрик в `spoilsAward` и исключение из лимита 3/день; env и бот — `docs/OPERATIONS.md` «Social tasks».

## Состояние DEV после тестов (09.10)
- **Квесты:** `test_spoils_reward` (Main), `test_tst_reward`, `test_tst_daily` (`TST`).
- **Валюта `TST`:** тестовая, депозиты и выводы выключены. `ServerGrantPolicy=null`, `CryptoRewardsFromDeveloperShare=false` — как на live.
- **Cloud Code rev 5:** `spoilsAward` и `schedProbe`. Schedules и Webhooks пустые, Http выключен, ResourcePolicy выключен.
- **Live `8YECHSD4`:** не трогали. Там Cloud Code пустой, квесты шаблонные (CO и предметы).
