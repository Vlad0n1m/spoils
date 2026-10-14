# План реализации: мир из гексов, база гильдии, сезон S1

> Статус: план (14.10.2026), код не менялся. Спецификации: `docs/HEX_WORLD.md` (мир, ворота, ивенты, лут, чат, карта) и
> `docs/GUILD_SEASON_RULES.md` (очки, база, лидерборды, анти-абуз, призы). Ссылки вида «HW §7.6» — на `HEX_WORLD.md`,
> «GS P-4» — на `GUILD_SEASON_RULES.md`.
> Работа в тихом режиме: коммиты локально, **ничего не пушим**; каждый пакет — своя ветка и worktree
> (`.claude/worktrees/wp-<N>-<slug>`).
> Решения Влада 14.10 внесены (§5, п. 1, 15, 33): игровая зона тайла — гекс; кап ивентов в штуках T2 200 / T3 300 / T4 400
> без грейдов; NFT каждому verified-участнику топ-3, прошедшему проверку права.

## 0. Как устроен план

### 0.1 Две ветки
- **`main`** — совместимые релизы, которые можно выкатить на текущую Steppe без новой сборки оболочки iDos (схема
  Colyseus, хэш карты и `protocolV` не меняются): WP-1, WP-2, WP-3, WP-13, WP-11, WP-12 (web и паёк в симуляции на
  существующих полях `InvItem`) и web-часть WP-14.
- **`hex-world`** — интеграционная ветка ломающего релиза (новая карта, схема, протокол). Ответвляется от `main` после WP-2,
  раз в неделю вливает `main`. Пакеты WP-4…WP-10, WP-14 (клиент), WP-15…WP-19 ветвятся от неё и вливаются в неё.
- Совместимые пакеты не трогают `packages/shared/src/schema.ts`, `protocol.ts` и генератор карты Steppe — иначе их нельзя
  выкатить до гексов.

### 0.2 Миграции
Номера закреплены заранее, чтобы параллельные ветки не спорили. Каждая миграция — SQL-файл в `apps/web/migrations/`
(идемпотентный, только расширяющий, `SET lock_timeout = '2s'`) плюс блок в `apps/web/src/db/schema.ts`, чтобы `db:push`
не показывал разницы. Частичные уникальные индексы и CHECK (`raid_hops_one_open`, `raids_tile_cycle`, знак компенсаций
`season_points`) зеркалятся в `schema.ts` через `uniqueIndex(...).where(...)` и `check(...)`, как в 028–031, — иначе
`drizzle-kit push` их удалит. **Проверка дрейфа** (`scripts/db/schema-drift.sh`): все SQL на чистую БД → `drizzle-kit
push` в режиме сравнения даёт пустой diff; каждый пакет с миграцией прогоняет её локально, WP-17 включает её в CI.
Между пакетами нет FK — связи по id проверяют код и ночные инварианты, поэтому порядок применения не важен, кроме явно
указанных зависимостей.

| № | Файл | Пакет | Ветка |
|---|---|---|---|
| 032 | `032_preseason.sql` | WP-1 | main |
| 033 | `033_loot_v2.sql` | WP-3 | main |
| 034 | `034_world.sql` | WP-7 | hex-world |
| 035 | `035_hops.sql` | WP-8 | hex-world |
| 036 | `036_world_events.sql` | WP-10 | hex-world |
| 037 | `037_season_v1.sql` | WP-11 | main (web-часть) |
| 038 | `038_guild_base.sql` | WP-12 | main (web-часть) |
| 039 | `039_integrity.sql` | WP-13 | main |
| 040 | `040_chat.sql` | WP-14 | hex-world (web-часть можно в main); нужна 039 (`user_sanctions`) |
| 041 | `041_season_payouts.sql` | WP-16 | hex-world |

### 0.3 Общие файлы (горячие точки конфликтов)

**Реестры** — файлы, куда параллельные пакеты только дописывают по строке или блоку; конфликт в них текстовый и
сливается механически (это единственное исключение из правила «в одной волне — разные файлы», §2):

| Реестр | Кто дописывает | Правило |
|---|---|---|
| `apps/web/src/db/schema.ts` | все с миграциями | свой блок `// --- WP-N ---` в конец |
| `deploy/cron/schedule.json`, `apps/web/vercel.json` | WP-1, WP-3, WP-7, WP-10, WP-11, WP-12, WP-13, WP-14, WP-15, WP-16 | одна строка на задачу; итоговую сверку делает WP-17 |
| `packages/shared/src/index.ts` | WP-2, WP-4, WP-5, WP-13 (`integrity-rules`, `crash-report`) | одна строка `export` на модуль |
| `packages/shared/src/item-defs.ts` | WP-3, WP-5, WP-7, WP-10, WP-12 | только дописывание своих def |
| `apps/web/src/lib/admin/invariants.ts` | WP-3, WP-8, WP-10, WP-11, WP-13 | каждая проверка — свой файл `lib/admin/invariants/<name>.ts`, в реестре строка регистрации |
| `apps/web/src/lib/integrity/detectors/loaders.ts` (`EVENT_LOADERS`) | WP-13 (реестр), WP-8 (A-13 `transit_conservation`), WP-10 (A-3, A-4, A-5, A-6, A-8, A-12, A-15) | загрузчик — свой файл `detectors/loaders/<rule>.ts` (строки своих таблиц → вход чистого правила из `detectors/events.ts`), в реестре одна строка; без неё ночной прогон шлёт алерт `loader_missing`, как только таблица появилась |

**Файлы с владельцем** — правятся строго по очереди волн; в одной волне у файла один владелец:

| Файл | Владельцы по волнам | Правило |
|---|---|---|
| `packages/shared/src/{types,schema,protocol}.ts` | WP-13 (1, только `types.ts`) → WP-7 (3) → WP-8 (4) → WP-10 (5) | WP-13 — одна строка: необязательное `PlayerExitReport.telemetry` (протокол не меняется); WP-9 работает на типах из WP-7/WP-8 |
| `apps/web/src/lib/inventory/raids.ts` | WP-1 (0) → WP-3 (1), затем WP-13 (1) → WP-11 (2) → WP-8 (4) → WP-10 (5) | WP-13 и WP-11 меняют только строку вызова (запись `telemetry`, `awardSessionPoints`) |
| `apps/game-server/src/sim/match.ts` | WP-3 (1), затем WP-13 (1) → WP-7 (3) → WP-8 (4) → WP-10 (5) | WP-13 — только строка вызова `sim/telemetry.ts` после вливания WP-3 |
| `apps/web/src/lib/spoils-pay/ledger.ts` | WP-1 (0) → WP-3 (1), затем WP-13 (1) | WP-1 — только `retryGrants` (порядок и счёт своих выдач для cron); WP-3 ветвится после вливания WP-1 (зависит от него, §2); WP-13 вливается после WP-3, его правка — строка вызова `faucetShare()` из нового `lib/spoils-pay/faucet.ts` |
| `apps/web/src/lib/economy/daily.ts` (`economy-daily`) | WP-3 (1) → WP-7 (3) → WP-15 (4) | регулятор → уровни открытости → снимки доски |
| `components/menu/panels/guild-panel.tsx` | WP-1 (0) → WP-12 (2) → WP-15 (4) → WP-14 клиент (5) | новые вкладки — отдельными файлами, в панели только регистрация |
| `components/menu/panels/season-tab.tsx` (вкладка Season) | WP-1 (0) → WP-15 (4) | WP-11 меняет только DTO (`lib/season/types.ts`), вкладку под доску v1 переводит WP-15 |
| `lib/account/merge.ts` | WP-13 (1) → WP-12 (2) | WP-13 — флаги, `account_links`, санкции, адрес выплаты (`inheritPayoutDest`, Z-6); WP-12 — путь выхода из гильдии |
| `components/hud.tsx` | WP-9 (4) | WP-9 монтирует пустые `<FeedTicker/>` (`game/feed-ticker.ts`) и `<EventPills/>` (`game/event-pills.ts`); WP-10 и WP-14 наполняют свои файлы и `hud.tsx` не трогают |
| Контракт `assignment` (`app/api/world/assignment`, game-server `world/assignment.ts`, `index.ts`) | WP-7 (3) | WP-7 задаёт все поля (`plans`, `feed` пустые до WP-10/WP-14) и создаёт заглушки-подписчики `world/event-runner.ts`, `world/feed-relay.ts` и провайдер `lib/world/event-planner.ts`; WP-10 и WP-14 наполняют только их |

### 0.4 Общие требования к каждому пакету
- Тесты на всю логику, которую пакет меняет; `pnpm -r test` и `pnpm -r typecheck` зелёные; для сервера — `soak.test.ts`
  и `perf.bench.ts` без регресса бюджета (`PERF_BUDGET`).
- Тесты web с базой — только на своей БД пакета (`createdb extract_test_wp_<N>_<slug>`, схема — `DATABASE_URL=… pnpm
  --filter web db:push --force`), не на общей `extract_test`: харнесс `lib/inventory/test-db.ts` берёт
  `TEST_DATABASE_URL`, иначе `DATABASE_URL`, если это локальная база (localhost, 127.0.0.1, ::1, сокет) и `test` в
  её имени отдельным словом (`extract_test_wp_1_preseason`, но не `latest`), иначе общую `extract_test` (до WP-1 —
  только `TEST_DATABASE_URL`: задавать обе переменные).
- Числа — только из модулей WP-2; UI-строки на английском без цифр-литералов (`ui-numbers.test.ts`).
- Никаких `<form>` в клиенте; новые поля схемы — только простые типы без `@view` (HW §0.1).
- Миграция пакета проходит проверку дрейфа (§0.2) до вливания.
- Документ, который пакет меняет по факту реализации (`HEX_WORLD.md`, `GUILD_SEASON_RULES.md`, `OPERATIONS.md`), правится
  в том же пакете.
- Коммит — осмысленное английское сообщение; без push.

## 1. Пакеты работ

### WP-1. Предсезонные исправления очков (main, сразу)
**Цель.** Закрыть дыры текущих очков v0 до гексов, пока идёт предсезон: снимок гильдии на входе (GS P-1); лут в очках
только из найденного в рейде (уникальные, созданные в этом рейде, — не чужие лоадауты; GS P-2 в упрощённом виде для
Steppe); `verified_daily` только за сессию ≥ 8 мин с пропуском на входе и стажем 24 ч (GS P-8); PvP-очки: ≤ 10 на
убийцу в сутки, одна засчитанная смерть жертвы в сутки, гильдия жертвы ≥ 72 ч (часть GS P-7); уникальное место
(`row_number` + тай-брейк GS P-15 без `reached_at`); плашка предсезона (GS §1); вызов `retryGrants` по cron.
**Файлы:** `apps/web/src/lib/inventory/{raids,world}.ts`, `apps/web/src/lib/season/{points,verified,season,config,types}.ts`,
`packages/shared/src/season.ts`, `apps/web/src/app/season/{page,season-live}.tsx`, вкладка Season
`components/menu/panels/season-tab.tsx` (в `guild-panel.tsx` только её регистрация, не менялась), тизер на главной
`components/season/season-landing.tsx`, новые `components/season/preseason-note.tsx`,
`app/api/cron/retry-grants/route.ts`, `apps/web/scripts/preseason-sweep.sql`, `retryGrants` в
`lib/spoils-pay/ledger.ts` (волна 0, до владельцев волны 1 — §0.3), `lib/inventory/test-db.ts` (выбор тестовой БД, §0.4),
`deploy/cron/schedule.json`, `apps/web/vercel.json`, `.env.example`; документы `GUILD_SEASON_RULES.md`, `GUILDS.md`,
`OPERATIONS.md`, `docs/code-maps/guild-season.md`.
**Миграция 032** (только расширяющая): `raid_entries.guild_id uuid null` (снимок при `enterRaid`) и его заполнение у
активных входов, которые принял старый web (членство началось не позже входа; заполняются только пустые снимки, так что
повтор ничего не меняет); индексы чтений P-7 и P-8 — `pvp_kills_victim_idx` (засчитанные смерти жертвы за сутки) и
частичный `season_points_verified_day_idx` (бонусы verified гильдии за сутки), отдельной транзакцией. Перенос уже
записанных очков в `s0` — не миграция, а `scripts/preseason-sweep.sql` (§3 фаза A).
**Тесты:** снимок гильдии (вступил/вышел посреди рейда), обмен снаряжением между гильдийцами = 0 очков лута, короткий рейд
не даёт verified, лимиты PvP, уникальность мест при равных очках, `retryGrants` идемпотентен.
**Готово, когда:** пробелы 1–5, 8, 10 из карты кода «guild-season» (`docs/code-maps/guild-season.md`, §5) закрыты
тестами; выкатка — только web.
**Зависит от:** —. **Параллельно с:** WP-2.
**Статус (14.10):** сделано в ветке `wp-1-preseason` (не влито, не выкачено); пробелы 1–6, 8, 10 закрыты (таблица ниже).
- **Недельный лимит → излом (P-13).** Жёсткого лимита 2 500 больше нет: строка очков пишется целиком, неделя гильдии
  считается через излом GS P-13 с числами решения 39 (§5: K = 8 000, доля 0,3 — копии `SEASON.KNEE_K` / `KNEE_RATE` в
  `packages/shared/src/season.ts`, функция `preseasonWeekScore` = `guildWeek` из WP-2, в SQL — `weekScoreSql`). S недели —
  все засчитанные очки, бонус verified тоже. Вклад участника на вкладке Season — его доля засчитанной недели (c × W / S).
  K уточнит econ-sim (Rules v1, WP-11/WP-18) — меняется одна константа.
- **Сессия гильдии (P-1):** снимок `raid_entries.guild_id` + то же членство на выходе. **P-2** на Steppe — только
  `alphaFound` (предметы пула не в луте). **P-6/P-7** «только при эвакуации убийцы» (решение 36).
- **P-7:** «засчитанное» убийство = строка с очками > 0; лимиты дня — по UTC-дню убийства (время смерти жертвы по её
  отчёту), а не выхода убийцы; гильдия жертвы — по сессии, которую закончило убийство (смерть жертвы в сессии убийцы с
  `killedBy` = его ник, затем активный вход, затем любая смерть, затем последний вход) — точный id входа жертвы
  передаст WP-8. Две смерти одной жертвы от двух убийц, оформленные одновременно, разводит advisory-блокировка по жертве.
- **P-8:** лимит 20 бонусов на гильдию в сутки (блокировка строки недели гильдии); в день выкатки бонус, уже выданный
  старым web под id S1, второй раз под `s0` не выдаётся.
- **Предсезон (GS §1):** флаг — env `SPOILS_PRESEASON` до таблицы `seasons` (WP-11); пока он включён, очки идут в сезон
  `s0` (`SeasonInfo.pointsId`), пропуск и фонд — в `SPOILS_SEASON_ID`. Тексты `/season` и тизера на главной про NFT —
  «каждому eligible verified-участнику топ-3» (GS §7.1), длина сезона из правил.
- **Колонка и индексы 032** — в определениях `raidEntries`, `pvpKills`, `seasonPoints` с меткой `// --- WP-1 ---` (новых
  таблиц нет).
- **Ревью WP-1 (14.10, исправлено с тестами):** выход блокирует строки недель гильдии заранее, по порядку недель
  (убийство до полуночи понедельника, оформленное после неё, раньше брало две строки в обратном порядке относительно
  другого выхода гильдии — взаимная блокировка); вход, принятый старым web (между `psql 032` и деплоем или при откате),
  без снимка получает на выходе гильдию по тегу из сохранённого ответа входа (та же заливка, что в 032), а не теряет очки
  до запуска sweep; `preseason-sweep.sql` проставляет снимки отдельной транзакцией до блокировки таблиц очков (выход
  держит строку входа и затем пишет очки — была взаимная блокировка); индексы 032 для подсчётов P-7/P-8; харнесс тестов
  берёт `DATABASE_URL` только для локальной базы с `test` отдельным словом.
- **При вливании вместе с WP-2:** `apps/web/src/lib/ui-numbers.test.ts` (WP-2) держит базовый список ALLOW со старыми
  строками `app/season/page.tsx` и `season-live.tsx`; WP-1 их уже поменял (NFT, длина сезона, излом), поэтому тест после
  слияния покажет устаревшие и новые строки — ALLOW этих двух файлов обновить по выводу теста (WP-15 потом переводит
  страницы на `SEASON_RULES`). Новых цифр в строках WP-1 нет, кроме прежних «top 3» и «50/30/20».
  **Сделано при вливании WP-2 в `hex-world` (14.10):** ALLOW двух файлов обновлён по выводу теста; `SEASON.PRESEASON_ID`
  (id `s0`, не число правила) — в `NOT_RULES` `rules-book.test.ts`; тест `season.test.ts` сверяет копии v0 в `season.ts`
  с `SEASON_RULES` (лимиты P-7/P-8, длина, излом, `preseasonWeekScore` = `guildWeek`, подписи тай-брейка и плашки).
- **Визуальная проверка** (14.10, локальный web на своей тестовой БД, тёмная тема, предсезон включён):
  `docs/screens/wp-1-preseason/` — `/season` и главная на 375 px (плашка в шапке `/season` и в тизере, подсказки
  тай-брейка «by guild age» / «by guild id» в строках доски, текст излома), вкладка Season в лобби на 844×390 (лобби
  только в альбомной ориентации, в портретной — «Rotate your phone»): плашка сверху и у кнопки Buy, строка недели сверх
  излома («8,180 count: past 8,000 a week …»), вклад участников, подсказка тай-брейка у своей гильдии, правило излома.
  Найдено и исправлено: на 375 px подсказка тай-брейка обрезалась многоточием (теперь переносится); пункты списков во
  вкладке Season налезали друг на друга — глобальный `text-box-trim` в `globals.css` обрезает блок пункта по базовой
  линии, отступ между пунктами увеличен. Тот же эффект возможен в других списках `list-disc` с `space-y-0.5` вне WP-1.

**Пробелы карты кода «guild-season»** (`docs/code-maps/guild-season.md` §5 — разведка 14.10 по `main` на 7568884, текст
сохранён дословно) и тесты, которые их закрывают (`apps/web/src/lib/season/preseason.test.ts` — имя `describe` содержит
номер пробела; `apps/web/src/lib/season/season.test.ts`; `packages/shared/src/season.test.ts` — чистые функции):

| № | Пробел (по карте) | Чем закрыт в WP-1 | Тест |
|---|---|---|---|
| 1 | Лимит 2 500 насыщает доску: у активных гильдий место решает бонус verified без лимита (пропуска × дни) — топ-3 покупается пропусками | излом P-13 (K 8 000, 0,3) вместо лимита — у доски нет потолка, где все равны; бонус verified ограничен (≤ 20 × 5 на гильдию в сутки, рейд ≥ 8 мин, пропуск на входе, стаж 24 ч) и идёт в S под излом | shared `season P-13 … (gap 1)`; `season.test.ts` «the week's knee (GS P-13, gaps 1 and 6)», «the SQL knee and the shared one agree»; `P-8: verified daily (gaps 1, 2)` |
| 2 | Бонус verified за любой выход (`dead`, `mia`, `timeout`) любой длины — «сыграл рейд» = «вошёл» | P-8: ≥ `XP.MIN_ONMAP_MS` на карте (исход любой — правило Влада), пропуск на входе, стаж 24 ч. Бесплатный кит бонус не отнимает (GS P-8; ×0,5 бесплатного кита — P-3, WP-11) | `P-8 … (gaps 1, 2)` — «only for a raid of 8+ min», «the pass must be held at entry; 24 h …», лимит 20 и одновременные выходы |
| 3 | PvP без лимита на убийцу: кормушка из альтов 5-го уровня; жертва на бесплатном ките ничего не теряет | P-7: ≤ 10 на убийцу, 1 засчитанная смерть жертвы в сутки (по дню убийства, также при одновременных выходах двух убийц), гильдия жертвы по снимку убитой сессии и ≥ 72 ч, только при эвакуации убийцы, строка на убийство. Ставка жертвы (`victim_no_stake`), «легитимность» гильдии жертвы и `pair_daily` — WP-11 | `P-7: PvP day limits … (gap 3)` — шесть тестов; `season P-7` в shared |
| 4 | Очки лута за передаваемое снаряжение (всё не из своего лоадаута) | P-2 для Steppe: только `alphaFound` этого рейда | `P-2 … (gap 4)` |
| 5 | Очки босса (и PvP) при смерти убийцы; засчитывается последний удар | P-6/P-7: только при эвакуации (`exitBossPoints`, `pvpKillSkip` → `not_extracted`). Доля урона по боссу (`boss_share`) — WP-11/WP-10 | `P-6, P-7 … (gap 5)`; `season P-6` в shared; `season.test.ts` «boss kills pay … on an extract» |
| 6 | Лимит делает вклад «кто первый»: после лимита рейды поздних участников дают 0 | сверх цели WP-1: лимита нет, вклад — доля засчитанной недели (c × W / S), одинаковая для всех участников недели. Дележ приза с даты пропуска (Z-1) — WP-16 | `season.test.ts` «the week's knee (GS P-13, gaps 1 and 6)» |
| 8 | Смена гильдии посреди рейда (очки идут гильдии на выходе) | P-1: снимок `raid_entries.guild_id` + то же членство на выходе (`joined_at ≤` входа) | `P-1 … (gap 8)` — четыре теста; `season P-1` в shared; 032 на откатываемой транзакции |
| 10 | У `retryGrants` нет вызова | cron `retry-grants` каждые 10 мин; повтор и пересекающиеся запуски ничего не выдают дважды; маршрут — 401 без `Bearer CRON_SECRET`, ответ `{ ok, granted }` | `preseason banner and the retry-grants cron (gap 10)` — три теста; `app/api/cron/retry-grants/route.test.ts` — два |

Пробелы 7 (призы, стаж, кик и роспуск — WP-11, WP-16), 9 (сбор гильдийцев на шард — выбор сервера, WP-7/WP-9), 11 (чат —
WP-14), 12 (новый источник очков = миграция — WP-11, WP-10), 13 (база гильдии — WP-12, WP-10) — не WP-1.

### WP-2. Книга правил (main, только новые файлы)
**Цель.** Все константы и чистые функции обеих спецификаций в shared-модулях; это контракт для всех остальных пакетов.
**Файлы (новые):** `packages/shared/src/{world-rules,resource-events,tile-loot,season-rules,guild-base,chat}.ts` и тесты;
экспорт в `packages/shared/src/index.ts`; `scripts/rules-digest.mjs` (sha256 канонического JSON, `WORLD_RULES_V`,
`SEASON_RULES_V`); каркас `ui-numbers.test.ts` с allowlist.
**Функции:** `stakeCentsOf`, `slotPrice`, `tileBudget`, `extractPoints`, `unitPoints`, `pvpCounts`, `guildWeek`,
`seasonScore`, `compareGuilds`, `prizeEligible` (право и NFT — Z-1…Z-3, Z-5, Z-7; доля SPOILS — ещё и Z-6; без порога
вклада), `prizeSplit`,
`scoreHolders`/`prizeHolders` (чистые предикаты по истории членства), `zeroReasonLabel`, `kothRound` (чистое ядро раунда
насоса, с `CONTEST_MIN`), `parseGates`/`encodeGates`, `loadSpeedMult`.
**Тесты:** формулы и свойства — инвариант бюджета `PER_ARRIVAL · RV.AVG_MINT ≤ 0,55 · STAKE.FULL`; кап =
`floor(TIER_CAP / w)` (нефть 200 / 300 / 400 бочек, ценность ивента 200 / 300 / 400 BP на любом виде, электроника T4 —
399) и груз = 2 × w (полная ноша 28–30 BP на любом тире); излом и 10 лучших недель; `compareGuilds` — строгий полный
порядок; `prizeEligible` — право (NFT) по Z-1…Z-3, Z-5, Z-7, доля SPOILS ещё и по Z-6, без порога вклада и лимита
получателей, поздний пропуск даёт право при Z-2, Z-3, Z-5, Z-7;
`prizeSplit` — потолок max(25 %, 1/n), сумма ≤ `S_g`, остаток явный, доли ушедших после T−21 — в остаток, получатель с
`P_u` = 0 получает NFT и 0 SPOILS; `kothRound` — квота стороны, `perRoundUnits` = cap / 25 стороне и ≤ 2 держателю, порядок
выдачи, гистерезис, держатель без ставки не создаёт спора; `parseGates` — протухание; **пример GS §9.2–§9.4 и §9.6
воспроизводится функциями** (W [IW] = 8 630, донат 360 / 270 / 36, доли 37 000 и 2 500, 15 NFT) — если число в
документе разойдётся с кодом, тест падает и правится документ.
**Готово, когда:** модули покрывают все таблицы констант HW §2–§12 и GS §1–§7; тесты зелёные; дайджест правил печатается.
**Зависит от:** —. **Параллельно с:** WP-1.
**Статус (14.10): сделано** в ветке `wp-2-rules` (от `hex-world`: на момент сборки `hex-world` = `main` + 4 коммита
только с документами — решения Влада 14.10). **Путь в `main`:** вливание `wp-2-rules` приносит и эти документы (код
`main` и `hex-world` одинаков); если `main` должен остаться без них — локальная ветка `wp-2-rules-main` от `main` с тем же
кодом без `docs/` и `knowledge/` (пересобирается так же: дерево `main` + файлы кода из `wp-2-rules`). Модули и функции —
таблица HW §0; `RULES_BOOK` и канонический JSON — `rules-book.ts` (тест проверяет, что в книге все экспортируемые константы
модулей, и что ни одна подпись модуля не набирает число руками — подписи собираются из констант); дайджест —
`node scripts/rules-digest.mjs`. Из корня пакета новая `extractPoints` доступна как `extractPointsV1`: старая (v0) в
`season.ts` остаётся до WP-11. Подписи с числами собирают функции модулей (ворота, вайп, новички, лимит входов,
серверы, насос, груз, шлюзы базы, лента — таблица HW §0), чтобы WP-9/10/12/14/15 не собирали их руками.
`apps/web/src/lib/ui-numbers.test.ts` проверяет сам: все UI-файлы (`.tsx`, `.ts` в `src/game/` и `src/components/`),
импортирующие значения модулей правил, новые UI-файлы плана (`PLANNED`, вкл. `game/{gates-system,wipe-escape,
event-pills,feed-ticker}.ts`) с момента создания и существующие файлы, которые перепишут WP-9/10/12/15 (`CHECKED`, вкл.
`game/{fullmap,intro,renderer}.ts` и `components/battle-screen.tsx`, с базовым `ALLOW` их прежних цифр — он только
сокращается, устаревшая строка роняет тест). Проверяются JSX, UI-атрибуты, текст Pixi и любые строки, похожие на текст
(константы, объекты, `toast()`, пропсы), а также подписи, собранные вручную из констант книги (шаблон или JSX, где текст
смешан с `SEASON_RULES.…`, `BASE.…` и т. п.) — такие подписи пишет функция модуля; исключение — `/season/rules`.
Запуск `pnpm --filter web test` (свой `tsx` в devDependencies web; входит в `pnpm -r test`).
Сверка документов с кодом (тесты shared читают `docs/`; на ветке со старыми документами, где книги ещё нет, —
пропуск): `spec-labels.test.ts` — каждая UI-строка HW и GS с цифрой собрана функцией книги и совпадает с текстом или
помечена как пример данных; `rules-book.test.ts` — каждое имя `КОРЕНЬ.ПОЛЕ` в HW и GS есть в `RULES_BOOK` или в `EXTERNAL`
(числа старых модулей — `WORLD`, `NPC`, `XP`, `GUILD` — под тем же хэшем), иначе это код протокола или карты. Одно число —
одно место: копии сведены (`ROW_CAP.EXTRACT` → `EXTRACT.MAX`, легитимность жертвы — `PVP.LEGIT_MIN_POINTS`, паёк —
`BASE.RATION.CR_EQ_MAX`, хранение удалённого офицером — `CHAT.CHANNELS.guild.deletedKeepMs`, сброс HP Chemist —
`RES_PLAN.BOSS_RESET_MS`, блок, клетка и цикл тайла — из `WORLD`); старые числа `economy.ts`/`world-events.ts`, которые
книга меняет, ждут WP-3 (`TRANSITION`, раздел WP-3). WP-2 правит вне новых файлов только `economy.ts` (две строки:
неиспользуемые `REPAIR_*` читают `ITEM_SINKS`).
Решения по умолчанию, которых не было в спецификациях: «родные» биомы видов ивентов (HW §9.2), смесь оружия тайника T2/T4
(HW §10.7), правила округления очков и денег (GS P-10), Z-7 только между держателями права и без транзитивности (GS §7.1),
отказ ворот несёт свои числа (HW §7.2), «сейфы» §6.3 — запертые комнаты, а не контейнеры `safe` §6.4, Z-9 по парам
гильдий (§5 п. 74), флаг вида ивента — параметр `released_resources`, а не константа (§5 п. 75), адрес выплаты (Z-6) —
условие доли SPOILS, а не NFT (§5 п. 76), «топ-10» — одна константа `SEASON_RULES.TOP_PLACES` (из неё
`PRIZE.COSMETIC_PLACES`), окно обслуживания — `MAINTENANCE` (55 мин = цикл тайла + закрытие входа из лобби).

### WP-3. Лут v2 на Steppe — совместимый релиз L1 (main)
**Цель.** HW §10 на текущей карте: убрать пул потерянного и старую экономику; бюджет торгуемого на шард-цикл (Steppe:
BASE 4, PER_ARRIVAL 0,6, CAP 24, ставка против `STAKE.FULL[T2]`); D21 и `mintClass`, «Worn»; ремонт с привязкой, износ
оружия, `LIST_MIN_DUR`; регулятор M/D; защита курса интентов; `BOUND_OFFERS` прочь; альфа-предметы bound;
`lib/onchain/core.ts` → `lib/prizes/nft.ts`; запись `found_*` и `scored_at`; `legendaryToken` от web в ответе `raids/open`
(счёт `LEGENDARY_PER_SERVER_DAY`); мягкий лимит `DAILY_TRADABLE_SOFT_CAP` при выносе; каталог CR-косметики (титулы,
спреи — только категории, которых нет в магазине; список Влада) как сток CR вместо `BOUND_OFFERS`, показ — со сборкой №1.
**Порядок [Влад]:** решение 14.10 ставит «чистку старой экономики» в конец, после базы. WP-3 идёт раньше как
совместимый релиз: бюджет торгуемого, ставка и «Worn» нужны гексам с первого дня, а на Steppe их можно обкатать без
новой оболочки. Если Влад держится порядка 14.10 — WP-3 переезжает в волну 5, а WP-7/WP-8 берут `found_*` из 033 без
остальной чистки.
**Файлы:** shared `economy.ts`, `alpha-loot.ts` (реэкспорт `tile-loot.ts`), `item-defs.ts`; game-server
`sim/{containers,items,death,pool-place,match,extraction}.ts`, новые `sim/{mint,stake}.ts`, `sim/econ/*`
(`pool-mirror` → `mint-mirror`); web `lib/inventory/{raids,world}.ts`, `lib/economy/{pool,params,daily}.ts`,
`lib/market/*`, `lib/idos/shop-rules.ts`, `lib/p2p/market.ts`, `lib/spoils-pay/{rules,ledger}.ts`, маршруты
`app/api/{market,idos/shop,stash/starter,onchain,trader/bound}` (удаление), новые `app/api/trader/repair`,
`app/api/cron/spoils-price`; `components/lobby/trader-junker.tsx` (убрать вкладку снаряжения).
**Миграция 033:** `items.found_by, found_entry_id, found_tier, found_at, found_world, mint_class, scored_at, clean`;
`spoils_price_samples`; `economy_param_log`; `economy_params.mint_mult_t1..t4`; `lost_pool`/`treasury` → `destroyed`
(`v2_pool_closed`), `onchain` → `destroyed` (`v2_devnet_closed`), активные CR-лоты → `cancelled`, `origin='alpha'` → bound
(список в лог миграции).
**Тесты:** EV контейнеров ±5 % на 400 сидах; бюджет (правило `q`, однократность, ставка по надетому, затухание, понижение
редкости); класс находки; ни одной резолюции «в пул»; `applyExit` уничтожает вместо пула; ремонт делает bound; спот ×2/×4
не уменьшает сумму интента; инвариант `mint_conservation`; legendary без токена падает как epic, 13-й токен за сутки не
выдаётся при параллельных `raids/open`; 41-я торгуемая находка за UTC-сутки выносится bound.
**Готово, когда:** econ-bench на Steppe показывает M/D 0,8–0,95; выкатка web → game server (через минуту после вайпа),
оболочка не меняется; UI ремонта придёт со сборкой №1.
**Переход со старых констант (WP-2 оставил их до WP-3).** Вызовы Steppe читают прежние числа, книга — новые; WP-3
переводит вызовы на книгу, а старые имена делает реэкспортом книги или удаляет:
`CONTAINER.ROLLS` [1, 1, 1, 2, 2] (`economy.ts`) → `CR_FLOW.CONTAINER_ROLLS` [1, 2, 2, 2, 2]; скаляр `EVENT_BUDGET.JUNK_CR`
1 200 (`world-events.ts`) → `CR_FLOW.EVENT_JUNK_CR` по тиру; `LATE_REFILL` (`world-events.ts`: 80 контейнеров, 400 CR) →
`CR_FLOW.LATE_REFILL` (50, 250); `AUTOSELL` (`economy.ts`: 400 / 900, минимум 0,4) → `CR_FLOW.AUTOSELL` (800 / 2 500, 0,25);
комиссия рынка `MARKET.FEE_BPS` (`economy.ts`) и `P2P_FEE_BPS` (`apps/web/src/lib/spoils-pay/rules.ts`) — из
`ITEM_SINKS.MARKET_FEE`. `REPAIR_CR_PER_POINT` / `REPAIR_MAX_DECAY` в `economy.ts` (не используются с v2) WP-2 уже сделал
чтением `ITEM_SINKS` (было 0,1, стало 0,25). Список расхождений — `TRANSITION` в `packages/shared/src/tile-loot.test.ts`:
тест падает, когда пара совпала (WP-3 перевёл вызов — строку убрать), и когда старое число поменяли, не трогая список.
К концу WP-3 список пуст.
**Зависит от:** WP-1 (`raids.ts`), WP-2. **Параллельно с:** WP-4, WP-5, WP-13.
**Решения Влада:** Raider kit, альфа-предметы bound, лимит 40 находок, косметика за CR.

### WP-4. Гекс-математика, раскладка, расписание (hex-world)
**Цель.** HW §2–§4 как чистые функции: координаты, раскладка `s1a`, фазы и `tileCycleAt`, секторы, уровни открытости,
`openTiles(server, at)`; форма игровой зоны (HW §2.2, решение Влада 14.10): `inHex`, `hexDepth`, координаты края (u, v)
и центры ворот, `clampToTile` — целыми числами, без √3 и trig.
**Файлы (новые):** `packages/shared/src/map/hex/{coords,layout,schedule,open-level,shape}.ts` + тесты.
**Тесты (`hex-layout.test.ts`, `hex-shape.test.ts`):** все свойства HW §2.3 (включая число ворот по тирам); соседние фазы
∈ {2..7}; вход из лобби открыт в любой момент на ≥ 4 T1 (L3), ≥ 2 (L2), ≥ 1 (L0/L1); у сектора A всегда T1 с ≥ 20 мин;
уровни L0–L3 связны и у каждого тайла есть открытый сосед ближе к T1; ≤ 4 тайла в фазе. Форма: центры ворот —
середины краёв (HW §2.2, таблица слотов); вершины x 40 / 16 344; (u, v) → (x, y) → (u, v) с ошибкой ≤ 1 px;
`clampToTile` не выпускает круг радиуса r за край и скользит вдоль косого края без дрожания.
**Зависит от:** WP-2. **Параллельно с:** WP-3, WP-13. Небольшой.

### WP-5. Генератор тайла (hex-world)
**Цель.** HW §6: `generateTile`, размер параметром, маска гекса (клетки вне гекса — `RIM`, `MapData.shape`) и край гекса
как примитив индекса коллизий в `map/query.ts` (движение скользит, пули и лучи обрываются, гранаты отражаются — HW §2.2),
архетипы по `ZoneKind`, биомы, зоны по углам гекса (HW §6.3), дороги, река, ворота на серединах краёв в координатах края,
коридоры и точки прибытия, двор в центре с наборами всех видов и `convoyPath`, эвакуации (E1/E2 у вершин края `home`,
платная T2 — самая далёкая от ворот точка), спавны T1 полосой вдоль края, `TILE_SPOTS`, `validateTile`, покрытие хэша
(включая `TILE.HEX`), `world-s1a.json`.
**Файлы:** `packages/shared/src/map/{types,generate,context,pois,spots,terrain,query,locks}.ts`, новые
`map/hex/{recipe,biomes,plan,gates,site,tile}.ts`, `map/hex/world-s1a.json`, `scripts/gen-world-meta.mjs`,
`map/determinism.test.ts`; `item-defs.ts` (`key_t2..t4`).
**Тесты:** `validateTile` на 300 сидах × все тиры × все наборы двора (всё внутри гекса, заливка не выходит в `RIM`, ни
один MOVE-объект не пересекает край, зоны рецепта помещаются при сдвиге двора до 512 px, на каждом T1 ≥ 24 спавнов);
коллизии с краем гекса — движение, пуля, граната на всех шести краях; детерминизм (grep-тест на `map/hex/*`); золотой хэш
Steppe `b069fc24` не меняется (у Steppe маски нет); `world-s1a.json` совпадает со свежей генерацией; p95 генерации
< 250 мс в Node.
**Зависит от:** WP-4. **Параллельно с:** WP-3, WP-13, WP-14 (web).

### WP-6. Замеры до фиксации чисел (spike, hex-world, не выкатывается)
**Цель.** Проверить три предположения, на которых держится дизайн: генерация тайла на телефоне ≤ 400 мс (Seeker, средний
Android в TWA, iPhone в iframe iDos); память сервера на 27 статических рантаймов; хоп на Seeker ≤ 1,5 с и стабильность
переиспользования WebGL-контекста в iOS iframe (`switchRoom` против dispose + start).
**Файлы:** `scripts/bench/{tile-gen-phone.html,runtime-mem.mts,hop-proto/*}`, dev-страница `app/dev/hex-bench` (только dev).
**Выход:** цифры в новом `docs/HEX_BENCH.md` и `knowledge/` (`docs/SCALING.md` в волне 3 правит только WP-17; сводку в
него переносит WP-18); решение о плане Б (`/api/world/tile/<mapId>.bin` с CDN) и о числах `GATE.CHANNEL_MS`/`SHIELD_*`.
**Зависит от:** WP-5 (генератор); прототип хопа — без зависимостей. **Параллельно с:** WP-7.

### WP-7. Комнаты тайлов, хосты, API мира (hex-world)
**Цель.** HW §3–§5, §7.4, §8, §12.1, §12.5: `TileDirectory` вместо `WorldDirectory`; комната на (мир, тайл, цикл) с картой,
хэшем и `siteKind`; сон, `reopen_empty`; free-list индексов NPC и паркованные индексы людей; бюджеты `NPC_TILE`; патчи
ходьбы двора; `assignment` и heartbeat; места (`tileSeats`, `seat_claims`, квота стороны), лимит входов; вход по тайлу и
`Auto`; DTO карты мира и серверов; уровни открытости в `economy-daily`; void по heartbeat; бюджет торгуемого по тайлу
(`tileBudget`, `TILE_SPOTS`, `MINT_TABLES` по тиру тайла вместо шард-цикла Steppe); индексы людей во free-list после
исхода (HW §7.8); платная эвакуация T2 (`evac_flare`: def, продажа у торговца с ростом цены за UTC-день, находка в
контейнерах T3/T4, списание в начале канала, учёт `EVAC.PAID_PER_CYCLE` в `tile_evac_uses` под блокировкой W,
`BattleState.evacLeft`); домашний сервер гильдии (GS §5.6, `POST /api/guild/home-server`); `GET /api/party/where`;
`GET /api/client-config` (флаги клиента, `rulesVersion`, `protocolV`). Контракт `assignment` — целиком (§0.3), с
заглушками `world/event-runner.ts`, `world/feed-relay.ts` на хосте и `lib/world/event-planner.ts` на web; строки ленты
берёт из `feedSince()` WP-14.
**Файлы:** game-server `src/world/{tile-directory,assignment,heartbeat,clock,event-runner,feed-relay}.ts` (замена
`directory.ts`; последние два — пустые заглушки), `rooms/{battle-room,define,room-auth}.ts`,
`sim/{match,nav,vision,regions,spawn,npc,environment,extraction}.ts`, `net/web-api.ts`, `index.ts`, `env.ts`; shared
`constants.ts` (`WORLD` → `TILE`), `schema.ts` (`BattleState.tile`, `siteKind`, `evacLeft`), `types.ts` (DTO, хвостовые
поля тикета), `item-defs.ts` (`evac_flare`, реестр); web `lib/world/{seats,hex,servers,open-level,status,home-server,
evac}.ts`, заглушка `lib/world/event-planner.ts`, `lib/lobby/join.ts`, `lib/inventory/{world,raids}.ts` (open/enter/void),
`lib/inventory/report-schemas.ts` (`mapId`), `lib/economy/daily.ts`, маршруты
`app/api/world/{hex,hex/me,servers,servers/me,server,assignment,heartbeat,join}`, `app/api/raids/open`,
`app/api/party/where`, `app/api/client-config`, `app/api/guild/home-server`, `app/api/trader/flare`.
**Миграция 034:** `world_servers`, `world_tiles`, `world_tile_open`, unlogged `room_heartbeats`, `seat_claims`,
`tile_evac_uses`; `raids` + `world_id, tile_key, tile_cycle, layout_id, map_hash, host_path, reopen, reopen_empty,
protocol_v, site_kind` и `raids_tile_cycle`; `raid_entries` + `world_id, tile_key, leg_no, party_id, free_kit`;
`users.world_server`; `guilds.home_server_id, home_set_at`.
**Тесты:** директория с внедрённым временем — открытие на `startsAt − PREWARM` по фазам, вайп вразнобой, сон и
пробуждение без новых бросков, `reopen_empty` даёт 0 созданных предметов; параллельные `enter` под блокировкой не
превышают `SEAT.CAP` и квоту стороны; лимит входов (только бесплатный кит с 5-го уровня); контракт `assignment`;
связность патчей ходьбы; `tileBudget` по тиру тайла и `creditedTiers`; 300 входов из лобби за цикл T1 не упираются в 448
рантаймов; `evac_flare`: цена 800 → 1 200 → 1 600 за день, сброс в 00:00 UTC, 5-й параллельный выход на тайл за цикл
отказан, флаг списан в начале канала и не возвращается при отмене; домашний сервер: смена не чаще 14 дней, только на
сервер ≥ 7 дней и ≥ 30 % `active_fill`, заморозка с T−21; `party/where` не отдаёт чужих.
**Готово, когда:** локально мир L1 (9 тайлов) на одном хосте: вход на T1 по тайлу, вайпы вразнобой, void-orphans по хосту,
карта мира отдаёт DTO, платный выход на T2 работает.
**Зависит от:** WP-4, WP-5, WP-14 (web: `feedSince`). **Параллельно с:** WP-6, WP-17.

### WP-8. Ворота и протокол хопа (hex-world)
**Цель.** HW §7.1–§7.3, §7.5–§7.8: ворота в симуляции (зона, канал, щит, точки прибытия, Gate watch, строка `gates`,
личные флаги), сессия/ноги/хопы, `TransitSnapshot`, reserve/commit/abort/arrive, состояние `transit`, код 4106, rejoin по
состоянию хопа, `applyExit` по сумме ног, `applyEnd` с `inflight`, правки void, разрешение `transferred` в леджере, жетоны
по userId, `raid_kills`, расширение `pvp_kills`; серверная часть квеста `First crossing` (шаг «переход на T2 с ≥ 20 мин»,
отметки контейнеров, одна bound `evac_flare` при выходе); строки ленты `boss_killed`, `legendary_extracted` при выходе.
**Сессия жертвы P-7 (наследство WP-1, GS P-7):** отчёт о выходе убийцы называет жертв только по userId, поэтому web
угадывает убитую сессию жертвы по её отчёту о смерти (`killedBy` = ник убийцы) и время убийства — по нему же. WP-8, раз
он меняет `PlayerExitReport` (`types.ts`) и пишет `raid_kills`, передаёт для каждой жертвы id её входа (ноги) и время
убийства (поле рядом с `victims` или строка `raid_kills`) и заполняет из них `pvp_kills.victim_guild_id` (снимок
`raid_entries.guild_id` того входа) и время; `victimSession` в `lib/season/points.ts` (или его замена в движке WP-11)
берёт их, а догадка остаётся только для отчётов без поля (старый сервер).
**Файлы:** game-server новые `sim/gates.ts`, `world/{hop,arrivals}.ts`, правки `sim/{match,items,death,spawn,extraction,xp}.ts`,
`rooms/battle-room.ts`; shared `types.ts` (`TransitSnapshot`), `quests.ts` (`First crossing`), `protocol.ts`
(`C2S.GATE`, `C2S.READY`, `S2C.TRANSIT`, `CLOSE_CODES.TRANSIT`), `schema.ts` (`BattleState.gates`,
`SelfState.gateFlags/gateReadyAt/shieldUntil`); web новый `lib/inventory/hop.ts`, правки
`lib/inventory/{raids,loadout,world,report-schemas}.ts`, `lib/lobby/join.ts`, `app/api/raids/hop/{reserve,commit,abort,
arrive}`, `lib/admin/invariants/{loadout-match,transit}.ts` (реестр).
**Миграция 035:** `raid_legs`, `raid_kills`, `raid_hops` (+ `raid_hops_one_open`, индексы from/to), `pvp_kills` +
`killer_guild_id, victim_guild_id, victim_stake_cents, victim_dmg, tile_key, tier`.
**Тесты:** интеграция «две комнаты в одном процессе» с инъекцией сбоя на каждом шаге протокола: двойной arrive (клиент и
сервер) в одном тике; rejoin мёртвого по транзит-тикету; переподключение на каждом тике заморозки; W недоступен 8 с;
конец комнаты A с `reserved` и `committed`; сессия из 4 ног с одним боссом даёт 1 босса; находка на T3 → 2 хопа →
эвакуация даёт очки один раз; `lock_raids` −1 за сессию; ни один uid не дублируется и не теряется (soak со случайными
хопами); abort после потерянного ответа commit возвращает тикет и не размораживает; commit после `RESERVE_TTL_MS` → 409 и
`expired`; хост B мёртв между reserve и commit → 409, игрок в A цел; жертва умерла, сменила гильдию и снова вошла в тот же
шард до выхода убийцы → очки P-7 по гильдии убитой сессии из id входа в отчёте (не по догадке); W лежит на вайпе A при `reserved` → void, а не MIA;
новичок: ворота закрыты до первой эвакуации, при < 10 засчитанных рейдов нет прохода на тайл с < 15 мин до вайпа
(`gateFlags`), ставка ниже `GATE.KIT_CENTS` — `kit_light` с числами `have`/`need` (подпись `gateDenyLabel`, HW §7.2;
так же `guild_limit` и `waitMs` у `reserve_cooldown`); `First crossing` выдаёт флаг один раз и только после
возврата на T1 с эвакуацией.
**Целостность (контракт с WP-13):** загрузчик A-13 `transit_conservation` — файл `lib/integrity/detectors/loaders/transit.ts`
(хопы, чьи предметы не сходятся по ночной проверке `transit`, → `{ hopId, userId, missing, extra }`) и одна строка в
`detectors/loaders.ts`; колонка `raid_entries.party_id` (HW §15) — по ней Z-9 считает смешанные отряды
(`lib/integrity/sisters.ts` читает её сам, как только колонка есть: отряд = матч + `party_id`, гильдия — гильдия сессии);
id тайла входа — для слабой подсказки «входы в один тайл» (`lib/integrity/weak.ts`, сейчас тайл = матч).
**Готово, когда:** все тесты зелёные; ручной прогон T1 → T2 → T3 → T2 → T1 → эвакуация на локальном мире; ночной прогон
целостности показывает `transit_conservation` со статусом `ok` (не `waiting`/`loader_missing`).
**Зависит от:** WP-7. **Параллельно с:** WP-9, WP-15.

### WP-9. Клиент мира (hex-world)
**Цель.** HW §6.9, §12: панель карты мира, выбор сервера, `Auto`, часы лобби по `serverTime`, `MapWorker` + LRU, заготовка
карты соседа, `GameRenderer.switchRoom` с `WEBGL_lose_context`, экран `Crossing…`, системы `gates` и `wipeEscape`,
предупреждения о вайпе, вкладка World в оверлее `M`, `Update required`, квест `First crossing`, напарники на карте;
кромка за гексом (чанки целиком вне гекса не запекаются — одна заливка), контур гекса на миникарте и во вкладке `Tile`.
**Файлы:** `apps/web/src/components/menu/{world-panel,server-picker,hex-map,world-card,play-controller}.tsx`,
`lib/lobby/{panels,use-world,play-state}.ts`, `components/battle-screen.tsx`, `components/hud.tsx`,
`game/{renderer,fullmap,intro,map-art,terrain-tiles,hud,world-events}.ts`, новые
`game/{map-worker,map-cache,gates-system,wipe-escape}.ts` и заглушки `game/{feed-ticker,event-pills}.ts`,
`game/systems-registry.ts`, `lib/colyseus.ts` (Map url →
Client), `lib/game-server-url.ts`; квест `First crossing` только рисует (определение в `quests.ts` — WP-8).
В `hud.tsx` WP-9 монтирует пустые `<FeedTicker/>` и `<EventPills/>` (файлы `game/feed-ticker.ts`, `game/event-pills.ts`
наполняют WP-14 и WP-10, §0.3).
**Тесты:** выбор цели стрелки (ворота, эвакуация по `closeAt`, платная с флагом, новичок); протухание `gates`; `skew`; LRU
не вытесняет текущую карту; сброс синглтонов при `switchRoom`; число запечённых чанков гекс-тайла ≤ 188 из 256 (68 — за
кромкой); E2E лобби без `<form>` (headless Playwright).
**Из книги правил (WP-2):** подписи `wipeWarnLabels` (пилюля и тосты вайпа), `firstCrossingSteps`, `noFreeExtractHint`,
`freeKitLimitLabel`, `newServerLabel`, `serverPickErrorLabel`, `gateLabel`/`gateDenyLabel`/`gateReadyLabel`, `tierName`,
`paidEvacLeftLabel` (`Evac 2/4` на карте мира), `maintenanceLabel` (окно обслуживания, HW §15). Под `ui-numbers` уже и
`game/fullmap.ts` (вкладки `Tile`/`World` оверлея `M`), `game/intro.ts` (карточка `Crossing…`/`DEPLOYING`),
`components/battle-screen.tsx`, `game/renderer.ts` — их прежние цифры в `ALLOW` (`CLOSES 00:00`, …) пакет переводит на
`fmtCountdown`/книгу и убирает из списка.
`hud.tsx`, `world-card.tsx`, `play-controller.tsx`, `game/hud.ts`, `game/world-events.ts` уже под `ui-numbers` (`CHECKED`);
базовый allowlist `hud.tsx` (`5 s cooldown`) пакет переводит на константу движения и убирает из `ALLOW`.
**Зависит от:** WP-7 (DTO), WP-8 (протокол). Можно начать на моках после WP-4. **Параллельно с:** WP-8, WP-10.

### WP-10. Ивенты и ресурсы (hex-world)
**Цель.** HW §9: планировщик на web, исполнитель на хосте, `EventLedger`, нефть / вода / конвой (металлолом, электроника,
банк, лаборатория — под флагами фаз), ресурс как предмет с грузом, книга `resource_units` и все переходы (выдача, хоп,
выход, конец комнаты, void), итог ивента, признак «оспорено» и флаги A-3…A-5, A-15 на `DONE`, `OIL.CONTEST_MIN`, лента,
HUD и декали. **Донат и очки за ресурсы** (их хвосты из WP-11/WP-12 делает этот пакет — до него ресурсов нет):
`POST /api/guild/base/donate` (GS B-2, P-4…P-5, P-9, `requestId`, `DONATE_GRACE_MS`), задача `resource-score`, окно доната
`Counts for points` / `Base only`.
**Файлы:** shared `resource-events.ts` (реализация), `item-defs.ts` (`cat: resource`, вес `w`, без грейда), `movement.ts`
(груз), `world-events.ts` (обход двора, радиусы от размера карты), `schema.ts` (`WorldEvent`), `economy.ts` (без автопродажи
ресурсов); game-server `world/event-runner.ts` (заглушка WP-7), `sim/{resource-events,inventory,death,items,npc,boss-fight,
match}.ts`; web `lib/world/{event-planner,resource-events}.ts`, `app/api/world/{resource-mint,event-summary,event,
events/[id]}`, `lib/inventory/{raids,hop,report-schemas}.ts`, `lib/p2p/market.ts` (лоты ресурсов),
`lib/guild/donate.ts`, `app/api/guild/base/donate`, `lib/season/resource-score.ts`, `lib/admin/invariants/resources.ts`,
cron `world-event-plan`, `resource-score`; клиент `game/{world-events,world-events-marks,fullmap,hud,map-art,
event-pills}.ts` (`hud.tsx` не трогает), окно доната `components/menu/panels/guild-donate-dialog.tsx` и кнопка — одна
строка в `guild-base-tab.tsx` WP-12 (в волне 5 этот файл больше никто не трогает).
**Миграция 036:** `world_events`, `resource_units` (+ индексы), `world_event_participants`.
**Тесты:** `kothRound` (стороны, квота, порядок, гистерезис, `CONTEST_MIN`: бесплатный альт не останавливает насос
стороны со ставкой); кап по тиру (`TIER_CAP` 200 / 300 / 400 BP, нефть 200 / 300 / 400 бочек) и темп `perRoundUnits` = cap / 25
(квота стороны за 6,25 мин на любом тире); выдача остовов, терминалов, вскрытий и кейсов Chemist в сумме равна капу;
детерминизм и бюджеты планировщика (`MAX_LIVE`, час, сутки, гарантия нефти); commit/reveal сида;
property-тест уравнения ивента со случайными хопами, смертями, вайпами и падениями; худший случай NPC ≤ 448;
совпадение предсказания скорости с грузом на клиенте и сервере. Донат: каждое условие P-4 по отдельности даёт свой
`zero_reason` (`foreign_resource` для `ground_gift`/`corpse_free`/`mg = null`, `late_donation`, `uncontested`,
`home_server`); трофей 50 % и `TROPHY_DAILY_MAX`; двойной клик с одним `requestId` — одна строка; seq донатится один раз;
очки ивента до `DONE` пишутся после `DONE` ровно один раз; A-15 на синтетике «спарринга».
**Готово, когда:** на локальном мире нефть T3 проходит полный цикл: план → анонс → спор → вынос через ворота → донат →
очки, и пример GS §9.4 воспроизводится строками журнала.
**Из книги правил (WP-2):** `pumpLabel`, `loadLabel`, `unitsToastLabel`, `eventPillLabel`, `quotaReachedLabel`; флаг вида
`resEventEnabled(kind, economy_params.released_resources)` (список отдаётся клиенту с состоянием мира, по умолчанию —
`scheduledResources`); переход единицы в `guild_store` ставит `resource_units.clean = false`, `DonatedUnit.clean` берётся
оттуда (склад даёт 0 очков, GS §4.5). Базовый allowlist `game/world-events.ts` (`×1.5`) — перевести в книгу. Признак
«оспорено» на `DONE` — `contestedFor(G, удары EventLedger, гильдии)`: квалифицированный соперник — `qualifiedRival`, урон
считается в обе стороны и только от стрелков, проходящих `canContest` (`ContestHit.fromCanContest`); результат идёт в
`DonatedUnit.contested`. Сброс HP Chemist — `RES_PLAN.BOSS_RESET_MS`, как у всех боссов ивентов.
**Целостность (контракт с WP-13):** загрузчики чистых правил `lib/integrity/detectors/events.ts` — каждый своим файлом
`detectors/loaders/<rule>.ts` и одной строкой в реестре `detectors/loaders.ts` (`EventLoaders` задаёт, что вернуть):
A-3 `coexist` (`SidePairSummary` по сторонам ивента), A-4 `afk_hold` (`HolderRound` по раундам насоса), A-5 `feeder`
(трофеи P-5 с уроном жертвы по стороне убийцы), A-6 `uncontested_share` (очки гильдии за закрытую неделю и их часть с
неоспоренных ивентов), A-8 `ground_pickup` (единицы ресурса и поднятые с земли), A-12 `late_spike` (донаты сезона в BP),
A-15 `sparring` (пары квалифицированных сторон на `DONE`). Тест пакета: ночной прогон на локальном мире показывает эти
правила со статусом `ok`, ни одного `loader_missing`.
**Зависит от:** WP-5, WP-7, WP-8, WP-11, WP-12. **Параллельно с:** WP-16, WP-14 (клиент), WP-17.

### WP-11. Движок очков сезона v1 (web; можно выкатить в предсезон на Steppe)
**Цель.** GS §1–§3, §6.8, §8.7: таблица `seasons` и архив `s0`; P-1…P-15 (на Steppe — одна нога); счёт аккаунта, излом,
10 лучших недель, поправки PvP на закрытии недели, метки и компенсирующие строки, дайджесты, счёт по держателям счёта
(`scoreHolders` из WP-12; до его вливания — заглушка «текущие участники»), снимок состава T−21 (`season-roster-lock`),
`prizeEligible`, `zero_reason`, персонал (`staff` по `account_links` WP-13), общий потолок связанных аккаунтов (P-11).
Очки за ресурсы (P-4, P-5, P-9) и `resource-score` — в WP-10.
**Файлы:** web `lib/season/{points,award,session-summary,board,claims,digest,week-close,roster-lock,verified,config}.ts`,
`app/api/season/{board,board/me,rules,digests}`, `lib/admin/invariants/season.ts` (реестр), cron `season-week-close`,
`season-roster-lock`;
`packages/shared/src/season.ts` (убрать v0-копии, см. «Наследство WP-1»); одна строка вызова в `lib/inventory/raids.ts`.
**Миграция 037:** `seasons`, `season_rules_changelog`, `season_week_digests`, `season_user_weeks`, `season_claims`,
`season_rosters`, `season_results`, `season_board_daily`, `season_point_marks`; `season_points` + `tier, leg_no,
zero_reason, voids_id, rule, orig_user_id, victim_guild_id`, nullable `guild_id`, CHECK источников + `donate`, `trophy`,
CHECK знака для компенсаций; отзыв `UPDATE`/`DELETE` на `season_points` у роли приложения;
`economy_params.season_points_paused`; `season_guild_weeks` + `raw, w, closed, reached_at, digest`.
**Наследство WP-1:** излом P-13 в v0 уже есть (`preseasonWeekScore` / `weekScoreSql`, K и доля из решения 39), лимита
`WEEKLY_GUILD_CAP` больше нет: в `season_guild_weeks` поля `points + bonus` — это S недели, W считается при чтении. WP-11
переносит это на `guildWeek` и кэш `w`, добавляет аккаунт (P-11), 10 лучших недель и поправки PvP. Очки предсезона уже
лежат под `season_id = 's0'` (архивировать нечего — только строка `seasons` для `s0`, если нужна); env
`SPOILS_PRESEASON` и `SeasonInfo.pointsId` заменить на `seasons`. Убрать v0-копии в `packages/shared/src/season.ts` в
пользу `season-rules.ts`: `SEASON.VERIFIED_DAILY_MAX`, `VERIFIED_MIN_TENURE_MS`, `PVP_KILLER_DAILY_MAX`,
`PVP_VICTIM_DAILY_MAX`, `PVP_VICTIM_GUILD_MIN_AGE_MS`, `S1_LENGTH_DAYS`, `KNEE_K`, `KNEE_RATE`, `PRESEASON_ID`,
`SEASON_KNEE_RATE_BPS`, `preseasonWeekScore`, `isBonusSource`, `sessionGuild`, `exitBossPoints`, `verifiedDailySkip`,
`pvpKillSkip` (`PreseasonPvpKillInput`), `seasonBoardCompare`, `seasonTieStep`, `SEASON_TIE_LABEL` (тексты уже совпадают с
`TIE_STEP_LABEL`), тип `SeasonSkip` (→ `ZeroReason`). Строка `pvp` в v0 держит в `at`/`week` время убийства (смерть
жертвы), лимиты дня P-7 считаются по нему; сессию жертвы (`victimSession`) v0 угадывает по отчётам — до WP-8 так и
остаётся, после WP-8 брать `pvp_kills.victim_guild_id` / id входа жертвы.
**Тесты:** пересчёт доски из журнала совпадает с кэшем; деление аккаунта на N не поднимает очки (свойство); излом и лучшие
недели; поправки PvP; уникальность мест; уход до T−21 пересчитывает счёт, после T−21 — нет, кик — никогда; снимок
состава пишется один раз при повторных запусках; связанные аккаунты — один потолок и один P-8; стабильный хэш
дайджеста; пример GS §9.2–§9.3 и журнал GS §9.5 воспроизводятся из строк.
**Из книги правил (WP-2):** потолок строки — `rowCap` (эвакуация — `EXTRACT.MAX`), легитимность гильдии жертвы —
`SEASON_RULES.PVP.LEGIT_MIN_POINTS` за `LEGIT_WINDOW_DAYS`.
**Целостность (контракт с WP-13):** A-11 «упор в `ACCOUNT_WEEK_MAX`» WP-13 уже читает сам (`detectors/sessions.ts`
`loadCapWeeks`): неделя аккаунта, чьи засчитанные очки в `season_points` сезона дошли до потолка, плюс строки с
`zero_reason = 'account_week_max'` — пакет сохраняет это имя колонки и значение. Z-5 (санкции) — только через
`seasonSanctionKinds(season, users)` (сезонная санкция действует в своём сезоне), не `liveSanctionKinds`. Персонал и
общий потолок связанных (P-11) — `account_links` (`isLinked`) и подтверждённые толпы `confirmedCrowds`.
**Запись hold / release / void (GS §8.6–§8.7) — WP-11** (таблицы его; в `/admin/integrity` WP-13 этих действий нет):
функции в `lib/season/marks.ts` (строки `season_point_marks`, компенсирующие строки `voids_id`, глобальный
`economy_params.season_points_paused`), маршрут `app/api/admin/season/marks` по образцу
`app/api/admin/integrity/sanctions` — `writerOnly` (`lib/integrity/admin-route.ts`, только `INTEGRITY_WRITERS`), строка
`admin_audit` через `writeAudit` (`lib/integrity/audit.ts`) со ссылкой на флаг; hold одной гильдии — только с флагом этой
гильдии (`integrity_flags.guild_id`), строк аккаунта — с его флагом (`flagConcerns` из `lib/integrity/sanctions.ts`).
Кнопки — свой компонент в `app/admin/integrity/` и по одной строке вызова в `FlagRow` и досье гильдии (`page.tsx`, §0.3).
**Зависит от:** WP-1, WP-2, WP-13 (связи, санкции); `scoreHolders` — WP-12 (вливается после него); сводка ног — от WP-8
(до него — адаптер одной ноги). **Параллельно с:** WP-5, WP-12, WP-14 (web).

### WP-12. База гильдии и членство (web; можно выкатить до гексов без доната)
**Цель.** GS §4–§5: уровни, апгрейд, склад базы, паёк (с L1) и топливо, общий склад, слоты косметики и мастерская,
рекруты, кик и роспуск с задержками и вето, резерв тегов, история членства и функции держателей `scoreHolders` /
`prizeHolders` (контракт для WP-11, WP-16); вкладка `Base`. Донат и домашний сервер сюда не входят: донат — WP-10
(ресурсов до него нет), домашний сервер — WP-7 (таблица серверов).
**Паёк в симуляции:** стаки `ration_*` не сливаются с обычными, не выбрасываются, не кладутся на склад, не лутаются с тела,
исчезают при смерти, автопродажа 0 (флаги существующего `InvItem`, схема не меняется — релиз совместим со Steppe).
**Файлы:** shared `guild-base.ts` (реализация), `guild.ts`, `item-defs.ts` (`ration_*`, реестр); game-server
`sim/{items,inventory,death}.ts` (паёк; в волне 2 sim больше никто не трогает); web
`lib/guild/{base,ration,storage,members,holders,guild,rules}.ts`,
`app/api/guild/{base,base/upgrade,base/ration,storage/deposit,storage/withdraw,kick,kick-cancel,disband,disband-cancel}`,
новый `components/menu/panels/guild-base-tab.tsx` (+ регистрация в `guild-panel.tsx`), `lib/account/merge.ts` (путь выхода),
cron `guild-recruit-term`.
**Миграция 038:** `guild_bases`, `guild_base_store`, `guild_donations`, `guild_base_log`, `guild_rations`, `guild_storage`,
`guild_member_history`, `guild_pending_actions`, `guild_tag_holds`; `economy_params.base_cost_scale, released_resources`.
**Тесты:** шлюзы с заменой по `released_resources`, шлюз ≤ BP шага на каждом уровне; топливо и сон базы; условия пайка
(включая L1) и его привязка в симуляции (нельзя выбросить, передать, снять с тела); лимиты склада и `clean = false`; кик
крупного вкладчика через 24 ч с вето; роспуск 72 ч и запрет после блокировки; срок рекрута; `scoreHolders` до и после
T−21 (уход, кик, вступление в другую гильдию).
**Из книги правил (WP-2):** подпись замены шлюза `gateReplacedLabel` (`Gold not released — any 1,200 BP`), `releasedDays`,
`gateResourceLive`; подписи `disbandScheduledLabel` (M-6), `leaveGuildLabel` (M-4, до и после блокировки), `membersLabel`;
«топ-10» для задержки действий и запрета роспуска — `SEASON_RULES.TOP_PLACES`. `guild-panel.tsx` уже под `ui-numbers`
(`CHECKED`) с базовым allowlist из 4 строк (`15 minutes`, `12 hours`, `24 h`, `7 days`): пакет переносит эти сроки в
`GUILD`/`BASE` и убирает строки из `ALLOW`.
**Целостность (контракт с WP-13):** `guild_member_history` — одна строка на промежуток членства с колонками книги правил
`MembershipSpan`: `user_id uuid`, `guild_id uuid`, `joined_at timestamptz`, `ended_at timestamptz null`, `"end" text null`
(`left` | `kicked` | `disbanded`; null, пока открыт). Открытые промежутки можно хранить или нет — адаптер
`lib/integrity/membership.ts` добавляет текущих участников сам. По нему WP-13 считает A-7 (вступления ушедших, кики
вкладчиков, ≥ 3 гильдий за сезон) и состав T−21 для Z-9; таблица не по контракту — алерт `schema_mismatch` ночного
прогона. Тесты WP-13 `lib/integrity/integrity-contracts.test.ts` («A-7 on WP-12's history», «from the roster lock on, the
T−21 roster counts») создают таблицу сами — после вливания WP-12 убрать из них `create table` и прогнать на настоящей.
**Зависит от:** WP-2, WP-13 (`merge.ts`). **Параллельно с:** WP-5, WP-11, WP-14 (web).

### WP-13. Целостность и анти-абуз (main)
**Цель.** GS §8: граф аккаунтов (`account_links`, корни кошельков через `spoils-pay/rpc.ts`, `session_marks` — после
решения Влада о хэшах), детекторы A-1…A-13, флаги и очередь, `/admin/integrity` (Flags, Links, Guild dossier,
Sanctions/Appeals, Payouts), `user_sanctions` и проверка в `caller()`, `session_epoch`, повторное подтверждение, адрес
выплаты, телеметрия в `raid_exits`, кольцевой буфер сообщений для крашей, реплеи на диске и закрепление (аварийное
удаление незакреплённых при 85 % диска, HW §13), учёт квестовых SPOILS (если Влад согласен), страница privacy под хэши
сети и устройства (GS §7.6) — до включения `session_marks`.
**Файлы:** web `lib/integrity/{signals,roots,graph,flags}.ts`, `lib/integrity/detectors/*`, `app/admin/integrity/*`,
`app/api/admin/integrity/*`, `lib/lobby/route-helpers.ts`, `lib/session.ts`, `lib/account/merge.ts`,
`lib/spoils-pay/faucet.ts` и строки вызова в `ledger.ts` (`faucetShare()`) и `lib/idos/spoils-grants.ts`
(`questDeviceFree` — квестовые выдачи ставятся в очередь там, а не в `lib/spoils-pay/grants.ts`: тот — обработчики оплат),
`lib/admin/guard.ts`, `lib/admin/invariants/{links,staff}.ts` (реестр), строка записи телеметрии в
`lib/inventory/raids.ts`, хранение реплеев, `app/privacy/page.tsx`; game-server `sim/telemetry.ts` и строка вызова в
`sim/match.ts`, `rooms/{battle-room,message-ring}.ts` (буфер, отчёт о падении), `world/replay-upload.ts`; shared
`integrity-rules.ts`, `crash-report.ts` (+ строки в `index.ts`, необязательное поле в `types.ts`); cron `integrity`,
`integrity-roots`, `replays-retention`. По одной строке сверх списка (третий проход): `lib/request-guard.ts`
(`/api/integrity/crash` — маршрут сервер-сервер), `game/renderer.ts` (`rememberGpu`), `components/menu/main-menu.tsx`
(`PayoutChangeNotice`).
**Порядок в волне 1:** WP-13 вливается после WP-3 — его правки в `ledger.ts`, `raids.ts`, `match.ts` (владелец в волне —
WP-3) делаются строкой вызова после ребейза (§0.3).
**Миграция 039:** `session_marks`, `wallet_roots`, `account_links`, `integrity_flags`, `user_sanctions`, `sanction_appeals`,
`replay_pins`, `spoils_faucet`; `raid_exits.telemetry`; `users.session_epoch, payout_dest, payout_dest_at`.
**Тесты:** связь только по прямым рёбрам (нет транзитивности); каждый детектор на синтетике; флаги идемпотентны; санкция
блокирует в `caller()` в пределах 30 с; запись в админке только из allowlist; доля фонда с iDos-трат считается только
сверх `received_base`; закреплённые реплеи не удаляются аварийной очисткой.
**Из книги правил (WP-2):** детекторы дают входы Z-9 — доля сессий в смешанных отрядах, пары с `handoff`, общие корни
кошельков; порог — `SEASON_RULES.Z9`, решение — `sisterGuilds` (на проверке WP-16 снимает гильдии через `sisterRemoved`).
Запрет слияний с T−21 — для гильдий топ-`SEASON_RULES.TOP_PLACES`.
**Зависит от:** WP-2; вливается после WP-3. **Параллельно с:** WP-3, WP-4.
**Статус (14.10): сделано** в ветке `wp-13-integrity` (от `hex-world`; не влито, не выкачено; что и как —
`GUILD_SEASON_RULES.md` §8.11, выкатка — `OPERATIONS.md` «Целостность и анти-абуз»).
- **Книга правил:** новый модуль `packages/shared/src/integrity-rules.ts` (`INTEGRITY`, `linkWeight`/`isLinked`,
  `DETECTORS`, `SANCTION_SCOPE`, `SEASON_SANCTIONS`, `appealMaxChars`, `ExitTelemetry`, `routeRepeat`) — в
  `RULES_BOOK.season` и в проверках `rules-book.test.ts`. WP-2 чисел §8 не заводил; новые числа, которых нет в спеке:
  `A2.SHARE_MIN_KILLS`, `HANDOFF.WINDOW_DAYS`, `A11.ROUTE_MIN_CELLS` / `ROUTE_REPEATS`, `A15.DMG_MULT` (= «2 ×» спеки), `TELEMETRY.*`,
  `REPLAYS.FLAG_PIN_DAYS`/`WEEKLY_PINS` (= «+30 дней», «3 сессии»), `QUEST_ACCOUNTS_PER_DEVICE_DAY`, `WEAK.P2P_MEDIAN_MIN`
  (5 сделок для медианы), `WEAK.WINDOW_DAYS` (28). `REPLAY.RETENTION_DAYS` в `replay.ts` теперь 60 (=
  `INTEGRITY.REPLAYS.RETENTION_DAYS`, проверяет тест). Константы реализации (не правила): журнал чтения — одна строка на
  админа и цель за 30 мин; «нужно подтверждение» для запуска iDos — 30 мин; перепроверки корня кошелька `unknown` —
  7 (1, 2, 4… дня).
- **Миграция 039** + блок `// --- WP-13 ---` в `schema.ts`; дрейф проверен скриптом WP-3 `scripts/db/schema-drift.sh`
  (`--base hex-world`): пусто сверх шума drizzle-kit. Сверх списка плана: у `replay_chunks.data` снят NOT NULL (чанки на
  диске), CHECK `users_payout_dest_kind`.
- **Строки вызова в файлах волны 1:** `ledger.ts` — `faucetShare()` перед записью долей; `raids.ts` — `telemetry` в
  `insert(raidExits)`; `match.ts` — `attachTelemetry()` в `finishPlayer`. Ещё по строке-две: `invariants.ts` (реестр, свой
  `invariants/check.ts` — копия файла WP-3, при слиянии совпадёт), `report-schemas.ts` (поле `telemetry`), `types.ts`
  (необязательное `PlayerExitReport.telemetry`), `track.ts` (отметки), `lobby-context.tsx` (`useDeviceMark`),
  `spoils-grants.ts` (`questDeviceFree`), `route-helpers.ts` (`caller()`), маршруты входа (`stampSession`),
  `/api/guild/[action]` (re-auth), `/api/wallet/link` (re-auth подписью), `/api/admin/replays/[matchId]` (журнал чтения),
  `replay-recorder.ts`/`replay-upload.ts` (чанки без людей), `battle-room.ts` (телеметрия, кольцо).
- **Второй проход (14.10):** iDos-сессия при устаревшем epoch или нужном подтверждении проверяет тикет и выдаёт новый
  токен (уже выпущенная оболочка не блокируется); подтверждение подписью — только уже привязанного кошелька, с токеном;
  `lib/admin/guard.ts` сверяет epoch и бан; `/api/me` и `/api/account/sanctions` — epoch; отметка устройства — на аккаунт;
  журнал чтения реплея на всех путях, раз в 30 мин; фонд — сквозной счёт трат по сезонам (GS §8.9, примечание); корни
  `unknown` перепроверяются; слабые подсказки P2P и тайлов в досье; адрес выплаты следует за привязкой кошелька;
  закрепления реплеев (админ, неделя) с концом, как обещает `/privacy`; аварийная очистка — по одному, по возрасту; soak
  меряет телеметрию; **интерфейс игрока**: «Account & payouts» (адрес выплаты, санкции с Appeal, Log out everywhere),
  уведомление о санкции, окно «Confirm it's you» в действиях гильдии; теневые санкции игроку не видны. Найдено тестами:
  вставка в очередь `wallet_roots` падала (тип параметра) — шаг корней в cron не работал.
- **Тесты:** shared `integrity-rules.test.ts`; game server `sim/telemetry.test.ts`, `rooms/message-ring.test.ts`, дополнения
  `replay-upload.test.ts`, `replay-recorder.test.ts`, soak с телеметрией; web `lib/integrity/{detectors,pure,integrity-db,
  integrity-contracts,replays,roots,routes}.test.ts` (`routes.test.ts` — маршруты в request scope Next: штамп iDos, Log out everywhere, сброс
  админом, все пути подтверждения, ворота T−30 гильдии, бан через `caller()`) —
  связь только по прямым рёбрам, каждый детектор на синтетике, флаги идемпотентны, бан в `caller()` (`sessionGate`) в
  пределах `INTEGRITY.SESSION_CACHE_MS`, запись в админке только `INTEGRITY_WRITERS`, доля фонда с iDos-трат только сверх
  `received_base` (через настоящую оплату `payIntentWithIdos`), закреплённые реплеи не удаляет ни ретенция, ни аварийная
  очистка, слияние (отказы `open_flags` / `season_lock`, перенос санкций, связь пары).
- **Третий проход (14.10):** загрузчики правил событий — реестр `detectors/loaders.ts` (§0.3; владельцы — WP-8 и WP-10, их
  разделы), без загрузчика при живой таблице — алерт `loader_missing`; A-7 и состав Z-9 — через адаптер `membership.ts` на
  контракте `MembershipSpan` (колонки `guild_member_history` записаны в разделе WP-12; не по контракту — алерт
  `schema_mismatch`, без таблицы — `partial`); A-11 «упор в `ACCOUNT_WEEK_MAX`» — из `season_points` уже сейчас (+
  `zero_reason` WP-11); σ ввода A-11 — между нажатиями по часам клиента (`seq` × `INPUT_DT_MS`), без сетевого джиттера,
  порог спеки без изменений, σ прихода — только улика; падение процесса после сообщения (A-10) — отчёт `CrashReport` →
  `POST /api/integrity/crash` → флаг `crash_after_msg` на последнего отправителя не-ввода; Z-9 — `sisters.ts` на составе
  T−21, смешанные отряды по `raid_entries.party_id` WP-8 (до него `null`), ночной флаг `sister_guilds`,
  `confirmedSisterPairs` для WP-16; толпы — рёбра считаются (GS §8.2 исключает только белый список), с `REVIEW_FROM` —
  флаг A-1 `link_crowd`, выше `EDGE_MAX` рёбер нет, подтверждённый флаг — группа для Z-7 (`confirmedCrowds`); запись
  рёбер пачками; корни кошельков — ежечасный cron `integrity-roots` (4 параллельно, бюджет 40 с) и сразу при привязке,
  ночной прогон их не ждёт и держит бюджет 100 с; handoff — без таблицы всех пар (замер 1 500 аккаунтов × 28 дней, 126 тыс.
  сессий: ≈ 0,1–1,6 с), смена после вайпа не считается (`FORCED_END_MS`), аккаунт со сменами больше чем с `MAX_PARTNERS`
  аккаунтами рёбер не даёт (иначе соседние ежедневные слоты дают сотни тысяч ложных пар — найдено замером);
  `seasonSanctionKinds` (сезонная санкция — только в своём сезоне); кэш банов и epoch — после коммита; слияние: адрес
  выплаты вторичного у основного — дата слияния и Z-6 после T−14; A-14 — `guildSanctionAllowed` в книге правил и
  чек-лист в досье; рендерер GPU — из WebGL-контекста самой игры (`gpu-hint.ts`, своего контекста нет), `/privacy`
  дописана; Z-6 — уведомление владельцу в лобби на каждом устройстве. Новые числа (нет в спеке): `CROWD.REVIEW_FROM`
  (50), `CROWD.EDGE_MAX` (500), `HANDOFF.FORCED_END_MS` (1 мин), `HANDOFF.MAX_PARTNERS` (3 — §8.1 «2–4 аккаунта»),
  `A14.MIN_MEMBERS` (= «≥ 3» спеки). Константы реализации: 4 корня параллельно, ≤ 1 000 за прогон, 40 с бюджета
  `integrity-roots`, 100 с бюджета ночного прогона, 1 000 аккаунтов в списке флага толпы.
- **Четвёртый проход (14.10):** запрет слияний с T−21 — по текущим участникам и составу T−21 (`seasonRosterMembers` в
  `membership.ts`: ушедший или кикнутый после блокировки остаётся держателем счёта, M-8), а не только по `guild_members`;
  сезонная санкция — только с флагом этого аккаунта (`flagConcerns`: его `user_ids`, слитый в него вторичный, флаг его
  гильдии — теперь или в прошлом), иначе `flag_not_theirs`; аварийная очистка реплеев — только от `REPLAY_DISK_BUDGET_GB`
  (без бюджета — только тревога: на томе лежит не только реплей), стоп после 20 удалений без снижения, строка алерта на
  каждое удаление (сообщения до ~1 800 знаков); ребро `wallet_root` — только при первом SOL до привязки кошелька, как в
  таблице GS §8.2 (раньше — первый SOL вообще, и пыль на известный пустой кошелёк делала грифера «корнем»); первый SOL после
  привязки — слабая подсказка в досье (`lateFundingPairs`). Цитата `INTEGRITY.A11.INPUT_SIGMA_MS` в GS §8.11 — с корнем
  (тест цитат книги правил был красным).
- **Ревью (14.10, состязательное):** повторное подтверждение подписью кошелька — только для кошелька, привязанного не
  позже входа сессии (`walletReauthCounts`; украденная сессия привязывала свой кошелёк, подписывала ещё раз и меняла адрес
  выплаты); вход и слияние по коду привязки штампуют epoch без `authAt` (код выпускает и украденная сессия); пара слияния
  не даёт флага A-1 (иначе каждая пара с общим устройством блокировала следующее слияние); `passive_victim` и кики A-7
  называют в `user_ids` только жертву (кормление соперника не блокирует его слияния и не засчитывает его участников для
  A-14); закрытый флаг, в который прогон добавил аккаунт, снова `open` (`evidence.reopened`, алерт, закрепление
  реплеев); A-11 повтор маршрута за O(n log n) (`routeRepeatFast`, ~21 с → ~2 с на 90 тыс. выходов, не блокирует web);
  кольцо A-10 держит ввод и пинг отдельно (пинг указывал на случайного игрока, ввод вытеснял сообщения), падающий тик
  шлёт отчёт раз в `TICK_REPORT_EVERY_MS`; кэш банов не укорачивает более длинный бан; санкция на id слитого аккаунта
  ложится на основной; самоперевод не прячет первого финансиста кошелька. Тесты на каждое; дрейф 039 — пусто.
- **Осталось / решения:** загрузчики A-3…A-6, A-8, A-12, A-15 пишет WP-10, A-13 `transit_conservation` — WP-8 (их
  разделы; до того статус `waiting`); смешанные отряды Z-9 — с колонкой `party_id` WP-8; контрактные тесты A-7/Z-9
  прогнать на настоящей `guild_member_history` после WP-12; выход из гильдии при слиянии — WP-12; выплаты, манифест, Z-7 с
  толпами, Z-9 и A-14 на проверке — WP-16 (его раздел). **[Влад]:** фонд «за сезон» буквально или сквозным счётом (GS §8.9;
  сейчас сквозной); новая сборка оболочки iDos — окна пакета внутри iDos и сохранение токенов (квота сборок, шаги —
  `OPERATIONS.md`); уведомление на сам старый адрес выплаты (Z-6) — только транзакцией, сейчас владельцу пишет игра и
  админ по флагу; `INTEGRITY_HASH_SECRET` включать после выкатки `/privacy` (текст обновлён 14.10, теперь с рендерером GPU и
  отчётом о падении); том `REPLAY_DIR` и `REPLAY_DISK_BUDGET_GB` — **[Влад/WP-17]** (фрагмент compose — `OPERATIONS.md`).
  Новые числа выше (`CROWD.*`, `HANDOFF.FORCED_END_MS`, `HANDOFF.MAX_PARTNERS`) — **[Влад]** подтвердить до заморозки
  правил (WP-18). Вместе с ними **[Влад]**: корень кошелька — только первый SOL до привязки (по спеке, сделано) или и
  после неё (ловит альтов, привязанных пустыми, но подделывается пылью на известный адрес). Запись hold/release/void
  (GS §8.6–§8.7) — у WP-11 (его раздел).

### WP-14. Чат, лента, модерация (web — main; клиент — hex-world)
**Цель.** HW §11: `chat_messages` и каналы, long-poll + LISTEN/NOTIFY, фильтр, лимиты в БД, slow mode, блоки, жалобы с
защитой от групповой травли, санкции, апелляции, `/admin/moderation`, перенос гильдейского чата, фильтр ников, лента
`sys:<world>` (вместо `lib/world/events.ts`), док чата в лобби, бегущая строка в рейде.
**Файлы:** shared `chat.ts`; web `lib/chat/{bus,ring,poll,send,filter,limits,sanctions,moderation,channels,appeals}.ts`,
`app/api/chat/*`, `lib/guild/chat.ts` (обёртка), `app/api/guild/chat/route.ts`, фильтр в регистрации/гостях/iDos,
`lib/world/events.ts` (`postFeed()`, лимиты и склейка; сигнатуры для производителей не меняются — `sector_closes`,
`server_opened` пишет WP-7, `boss_killed`/`legendary_extracted` — WP-8, `event_*` — WP-10, `base_level` — WP-12,
`season_top3` — WP-11; они только импортируют),
`lib/chat/feed.ts` (`feedSince()` для `assignment`), `components/menu/chat-dock.tsx`, `components/admin/moderation-*`,
`app/admin/moderation`; клиент (hex-world, волна 5) — `game/feed-ticker.ts` (заглушка WP-9), game-server
`world/feed-relay.ts` (заглушка WP-7: строки ленты из `assignment` → `ev` людям своих комнат), замена старого
гильдейского чата на док в `guild-panel.tsx`; cron `chat-retention`.
**Миграция 040:** `chat_messages`, `chat_cursors`, `user_blocks`, `chat_reports`, `chat_channel_settings`; перенос
`guild_chat` и `guild_chat_reports`. Нужна 039.
**Тесты:** фильтр (zero-width, bidi, конфьюзаблы, ссылки, адреса, caps, повторы, зарезервированные ники); лимиты; slow mode с
гистерезисом; supersede между двумя процессами через NOTIFY; кольцо (`gap`, дочитка после обрыва LISTEN); авто-действие
(безгильдийцы — одна группа, кластер — один жалобщик, скрытие против mute); эскалация; апелляции; нагрузка
`scripts/load/chat-poll` на двух web-процессах, 500 клиентов: p95 доставки < 1,5 с, CPU < 30 % ядра.
**Из книги правил (WP-2):** адресаты строки ленты — `feedChannels` (`server_opened` — во все серверы, `allServers`), строки
комнаты — `tileTickerText` (`CHAT.TILE_TICKER`), подпись запрета Global — `CHAT.LOCKED_NEW_LABEL` (собрана из
`GLOBAL_WRITE`), строка медленного режима — `slowModeLabel(gapMs)`; срок хранения удалённых офицером строк —
`CHAT.CHANNELS.guild.deletedKeepMs`.
**Зависит от:** WP-13 (миграция 039); клиент и лента в рейде — WP-7, WP-9. **Параллельно с:** web — WP-5, WP-11,
WP-12; клиент — WP-10, WP-16, WP-17.

### WP-15. Лидерборды и сезонный UI (hex-world)
**Цель.** GS §6: доска гильдий (`Season | This week | Last week`, колонка `Prize`, раскрытие `bySource`/`Not counted`),
личные доски с периодом `day`, вкладка `Contribution` (журнал строк с `zero_reason`, как GS §9.5) и чек-лист `You`,
состояния сезона, `/season/rules` с блоком Official Season Rules (текст Влада/юриста, версия и sha256, GS §7.6),
строка в окне покупки пропуска (GS Z-1), дайджесты, снимки по дням, почёт недели, публичный changelog
(`season_rules_changelog`, `economy_param_log`, `world_tile_open`) и статистика ивентов по серверам на `/season`. Territory — под флагом и только
после WP-10 (ему нужны итоги ивентов), иначе в фазе C.
**Файлы:** `components/menu/panels/{leaderboards-panel,guild-contribution-tab}.tsx` (+ регистрация в `guild-panel.tsx`),
`app/season/{page,rules/page}.tsx`, окно пропуска `components/menu/season-pass-dialog.tsx`, `lib/world/leaderboards.ts`
(`map` → `day`), снимки `season_board_daily` в `lib/economy/daily.ts`.
**Тесты:** `ui-numbers.test.ts` по этим компонентам; DTO с открытыми картами; `period=map` принимается как `day`; окно
пропуска всегда показывает `Your prize share counts points from the day you get the pass.` (отсечки T−28 больше нет — Z-4
снят); `/season/rules` показывает sha256, совпадающий с `rules-digest`.
**Из книги правил (WP-2):** `app/season/{page,season-live}.tsx` и `leaderboards-panel.tsx` уже под `ui-numbers` (`CHECKED`);
базовый allowlist страниц сезона (`100 days`, `50/30/20`, `Top 3`, `4 – 10`, `8+ min` …) пакет заменяет числами из
`SEASON_RULES` (`LENGTH_DAYS`, `PRIZE.POOL_BPS`, `PRIZE.COSMETIC_PLACES`, `MIN_SESSION_MS`) и убирает из `ALLOW`. Подписи —
функциями книги, не шаблонами из констант (`ui-numbers` это ловит): `preseasonBannerLabel`, `prizePoolLabel`,
`seasonScoreColumnLabel`, `weekCountedLabel`, `leftMembersPointsLabel`, `weeklyAccountLimitLabel`, `prizeShareLabel`,
`prizeCheckLabel` (чек-лист `You` из `prizeEligible().checks`), `membersLabel`; `/season/rules` печатает саму книгу и
от этого правила освобождён.
**Зависит от:** WP-11. **Параллельно с:** WP-8, WP-9.

### WP-16. Конец сезона, выплаты, NFT (hex-world; готов до T−14)
**Цель.** GS §7: проверка (чек-лист в админке), `Provisional`/апелляции/`Final`, манифест (дважды, одинаковый хэш),
неподписанные транзакции SPOILS и чеканки NFT пачками для подписи Влада, статусы выплат, косметика 4–10, прогон на devnet.
NFT места — каждому получателю из списка права GS §7.1 (каждый verified-участник топ-3, прошедший Z-1…Z-7; решение Влада
14.10; список считает `prizeEligibleLinked` по всем кандидатам топ-3 сразу — Z-7 только между держателями права),
SPOILS — тем же получателям по вкладу; пачка чеканки рассчитана на ≤ 24 получателей на гильдию плюс кикнутых с
правом.
**Файлы:** web `lib/season/{final,payout,review}.ts`, `lib/prizes/nft.ts`, `app/admin/season/*`, `app/api/admin/season/*`,
cron `season-final`.
**Миграция 041:** `season_payouts`, `season_nft_mints`.
Доли ушедших после T−21 остаются в знаменателе и уходят в фонд S2 (GS §7.3); публикация — список (тег, ник, %, сумма) и
отдельно подписи без привязки к никам (GS §7.5); выплата `held`, пока кошелёк не прошёл проверку по санкционным спискам
(GS §7.6).
**Тесты:** манифест детерминирован; сумма ≤ фонда; потолок, доли ушедших после T−21 и остатки — отдельными строками;
уникальность выплат; повтор не платит дважды; NFT получает и получатель с `P_u` = 0, а SPOILS ему — 0; пример GS §9.6
воспроизводится до SPOILS (15 NFT, доли 37 000 и 2 500).
**Из книги правил (WP-2):** вклад — `prizeContributionMilli(rows, pass_at, недели)` (строки после `pass_at`, донат — в неделю
выноса); Z-9 на проверке — `sisterRemoved(доска, подтверждённые пары)`; пример GS §9.6 в `season-rules.test.ts` уже
выводит 15 получателей из 16 кандидатов и `P` позднего покупателя из строк. Получатели доли — `prizeEligible().spoils`,
NFT — `.ok`: право без адреса выплаты (Z-6) идёт в `prizeSplit({nftOnly})` — NFT без SPOILS (§5 п. 76). Чек-лист проверки —
`reviewChecksFor(place)` (`REVIEW_CHECKS`), виды и статусы выплат — `PAYOUT_KINDS`/`PAYOUT_STATUSES`.
**Из целостности (WP-13):** Z-9 — `confirmedSisterPairs(db, season)` (подтверждённые флаги `sister_guilds`) →
`sisterRemoved(доска, пары)`; Z-7 — прямые связи `account_links` и группы подтверждённых толп `confirmedCrowds` (выше
`INTEGRITY.CROWD.EDGE_MAX` попарных рёбер нет); Z-5 — `seasonSanctionKinds(season, users)`; Z-6 — открытый флаг
`payout_dest` держит выплату, платить только по адресу с `current = true`; **санкция против гильдии целиком** (место, очки)
— только при `guildSanctionAllowed(...).ok` (A-14, чек-лист в досье гильдии: участие её стороны и доказательство с её
стороны), иначе — только строки PvP от конкретных жертв (A-2).
**Зависит от:** WP-11, WP-12 (`prizeHolders`), WP-13. **Параллельно с:** WP-10, WP-14 (клиент), WP-17.

### WP-17. Инфраструктура и деплой (hex-world)
**Цель.** HW §5.4, §15: 4 хоста на сервер в compose (уникальные `GAME_SERVER_ID`, отказ при дубле), nginx
`location /hN/` и upstream на 2 web-контейнера, `DATABASE_DIRECT_URL` для LISTEN, реплеи на томе диска, все задачи cron,
шаг миграций через psql до деплоя и `migrate` без `--force`, скрипты blue/green и окна обслуживания, путь хоста в
`VITE_SPOILS_GAME_SERVER_URL` оболочки.
**Файлы:** `docker-compose.yml`, `deploy/nginx/spoils.conf`, `deploy/cron/schedule.json`, `apps/web/Dockerfile` (`migrate`),
новые `deploy/scripts/{migrate,bluegreen,maintenance}.sh`, `deploy/idos-shell/vite.config.ts`, `docs/OPERATIONS.md`,
`docs/SCALING.md`.
CI: `scripts/db/schema-drift.sh` (§0.2) на каждый PR; `pnpm -r test` (в нём `pnpm --filter web test` — grep-тест
`ui-numbers.test.ts`, без БД); итоговая сверка реестров cron (`schedule.json` = `vercel.json`).
**Тесты:** прогон на стенде (копия прода): падение одного хоста — `reopen_empty` только его тайлов; рестарт одного
web-контейнера во время хопа — хоп завершается; `migrate` отказывается от разрушающего diff; дрейф схемы в CI ловится на
синтетическом примере (индекс только в SQL).
**Из WP-13:** именованный том под `REPLAY_DIR` у сервиса `web` и `REPLAY_DISK_BUDGET_GB` (фрагмент — `OPERATIONS.md`
«Целостность и анти-абуз», п. 3), необязательный том под `CRASH_DIR` game server; задачи cron `integrity` (03:00, 120 с) и
`integrity-roots` (каждый час, 60 с) в сверке реестров.
**Зависит от:** подготовка (compose, nginx, скрипты миграций и окна, CI дрейфа) — ни от чего; финал (4 хоста по тайлам,
blue/green, сверка cron) — от WP-7. **Параллельно с:** волна 3 — WP-6, WP-7 (только `docker-compose.yml`, nginx, скрипты,
`OPERATIONS.md`, `SCALING.md`); волна 5 — WP-10, WP-14 (клиент), WP-16.

### WP-18. Калибровка и заморозка правил (hex-world)
**Цель.** Подтвердить числа до Rules v1.0. econ-sim (`scripts/econ/econ-sim.mjs`): сценарии `base500`, `lowpop60`,
`altfarm`, `nostake_squad`, `gatepingpong`, `washtrade`, `pump`, `repairarb`, `kitarb`, `crash`, `soloserver`, `alliance`,
`feeder`, `parking`, `sparring`, `contestgrief` (бесплатные альты на насосе T2), `bribe` (уход вкладчика до и после T−21),
`splitcap` (один человек на двух аккаунтах против `ACCOUNT_WEEK_MAX`), `deepevents` (ивенты T3/T4 против T2 при бочке
1 BP на любом тире, §5 п. 71); выход — M/D по тирам, медиана кита и CR, время собрать кит, нетто-зарплата, BP гильдии в
сутки **по переноске** (ходки с ресурсом × ноша, не выдача сервера), доля доната в очках, распределение недельных S (для
K, `DONATE_PTS_PER_BP` и `ACCOUNT_WEEK_MAX`), заселённость ивентов по тирам. Нагрузка: один хост, 7 тайлов, 125 клиентов,
гарнизон T4 и ивент — тик p99 ≤ 10 мс, RSS за полный цикл; объём реплеев за сутки (HW §13).
Повтор замеров на телефонах (WP-6) на финальном клиенте.
**Файлы:** `scripts/econ/*`, `apps/game-server/src/sim/econ/*`, `scripts/load/*`, `docs/SCALING.md` (+ сводка из
`docs/HEX_BENCH.md`); правки чисел — только в модулях WP-2.
**Готово, когда:** коридоры HW §10.13 и калибровка GS §4.2 сходятся в допуске; доля доната в очках активной гильдии
25–40 %; пример GS §9 пересчитан выходом econ-sim (формулы те же); решение Влада по диску реплеев; `rules-digest`
зафиксирован, sha опубликован в `/season/rules`.
**Зависит от:** WP-3, WP-7, WP-8, WP-10, WP-11.

### WP-19. Выкатка S1 (всё вместе)
**Цель.** Сборка оболочки №1, репетиция на стенде, окно обслуживания, запуск сезона (§3).
**Зависит от:** всех.

## 2. Граф зависимостей и параллельные волны

| Пакет | Зависит от | Ветка |
|---|---|---|
| WP-1 | — | main |
| WP-2 | — | main |
| WP-3 | WP-1, WP-2 | main |
| WP-4 | WP-2 | hex-world |
| WP-5 | WP-4 | hex-world |
| WP-6 | WP-5 | hex-world (spike) |
| WP-7 | WP-4, WP-5, WP-14 (web: `feedSince`) | hex-world |
| WP-8 | WP-7 | hex-world |
| WP-9 | WP-7, WP-8 (моки — с WP-4) | hex-world |
| WP-10 | WP-5, WP-7, WP-8, WP-11, WP-12 | hex-world |
| WP-11 | WP-1, WP-2, WP-13; `scoreHolders` — WP-12 (ноги — WP-8) | main → hex-world |
| WP-12 | WP-2, WP-13 | main → hex-world |
| WP-13 | WP-2; вливается после WP-3 | main |
| WP-14 | WP-13 (039); клиент — WP-7, WP-9 | main (web) + hex-world (клиент) |
| WP-15 | WP-11; Territory — WP-10 | hex-world |
| WP-16 | WP-11, WP-12, WP-13 | hex-world |
| WP-17 | подготовка — —; финал — WP-7 | hex-world |
| WP-18 | WP-3, WP-7, WP-8, WP-10, WP-11, WP-12 | hex-world |
| WP-19 | все | — |

**Волны.** В одной волне у каждого файла один владелец (§0.3), кроме реестров (§0.3: `schema.ts`, cron, `index.ts`,
`item-defs.ts`, `invariants.ts` — только дописывание, конфликт текстовый). Порядок вливания внутри волны указан там, где
второй пакет меняет файл владельца строкой вызова.

| Волна | Пакеты | Владение и порядок |
|---|---|---|
| 0 | WP-1 ∥ WP-2 | WP-1 — `season.ts`, `raids.ts`, `guild-panel.tsx`; WP-2 — новые файлы, строки `index.ts`, скрипт `test` и devDependency `tsx` в `apps/web/package.json` (+ `pnpm-lock.yaml`), две строки `REPAIR_*` в `economy.ts` |
| 1 | WP-3 ∥ WP-4 ∥ WP-13 | WP-3 владеет `match.ts`, `raids.ts`, `ledger.ts`, `daily.ts`; WP-13 вливается после WP-3 (строки вызова в них), владеет `merge.ts`, `battle-room.ts`; WP-4 — только `map/hex/*` |
| 2 | WP-5 ∥ WP-12 → WP-11 ∥ WP-14 (web) | WP-5 — `map/*`; WP-12 — `lib/guild/*` (кроме `chat.ts`), `merge.ts`, sim пайка, `guild-panel.tsx`; WP-11 — `lib/season/*`, строка в `raids.ts`, вливается после WP-12 (`scoreHolders`); WP-14 — `lib/chat/*`, `lib/guild/chat.ts`, `lib/world/events.ts`, `guild-panel.tsx` не трогает |
| 3 | WP-6 ∥ WP-7 ∥ WP-17 (подготовка) | WP-7 владеет `match.ts`, `types.ts`, `schema.ts`, `extraction.ts`, `daily.ts`, контрактом `assignment`; WP-6 пишет `docs/HEX_BENCH.md`; WP-17 — compose, nginx, скрипты, `OPERATIONS.md`, `SCALING.md` |
| 4 | WP-8 ∥ WP-9 (на моках) ∥ WP-15 | WP-8 — `match.ts`, `protocol.ts`, `schema.ts`, `types.ts`, `raids.ts`, `extraction.ts`, `battle-room.ts`, `lib/lobby/join.ts`; WP-9 — `game/*`, `components/menu/{world-panel,server-picker,hex-map,world-card,play-controller}.tsx`, `lib/lobby/{panels,use-world,play-state}.ts`, `hud.tsx`, `battle-screen.tsx`; WP-15 — `components/menu/panels/{leaderboards-panel,guild-contribution-tab}.tsx`, `guild-panel.tsx`, `app/season/*`, `daily.ts` |
| 5 | WP-10 ∥ WP-16 ∥ WP-14 (клиент) ∥ WP-17 | WP-10 — `match.ts`, `schema.ts`, `raids.ts`, `hop.ts`, `event-runner.ts`, `event-pills.ts`, `guild-base-tab.tsx`, `lib/guild/donate.ts`; WP-16 — `lib/season/{final,payout,review}.ts`, `lib/prizes/*`, админка сезона; WP-14 — `feed-ticker.ts`, `feed-relay.ts`, `guild-panel.tsx`; WP-17 — infra |
| 6 | WP-18 → WP-19 | последовательно |

Волна 0 по факту WP-1 (14.10): вместо `guild-panel.tsx` — вкладка `season-tab.tsx`; ещё `lib/season/*`, `app/season/*`,
тизер `season-landing.tsx` и `retryGrants` в `ledger.ts` (§0.3: WP-1 (0) раньше владельцев волны 1).

Тяжёлых задач одновременно — не больше двух (правило ночного плана 05.10; рендер-воркеров Chromium ≤ 4 на Mac 18 ГБ).

## 3. Последовательность выкатки (web + game server + оболочка iDos)

### Фаза A — совместимые релизы на Steppe (до гексов)
1. **WP-1:** psql `032` (колонка и снимок у входов в полёте) → деплой web → когда появились первые строки `s0`, psql
   `scripts/preseason-sweep.sql` (перенос старых очков в `s0`, повторять можно; `OPERATIONS.md` «Предсезон») →
   `docker compose restart cron`. Оболочка не меняется. `SPOILS_PRESEASON` не задавать (включён).
2. **WP-3:** psql `033` → деплой web → game server **через минуту после вайпа** (правило `OPERATIONS.md`). Оболочка не
   меняется; подпись `Worn` и ремонт в UI придут со сборкой №1.
3. **WP-13, WP-12, WP-11:** psql `039`, `038`, `037` → деплой web; паёк WP-12 в симуляции — game server через минуту после
   вайпа (схема не меняется). Доска v1 и база (без доната) работают в предсезон на реальных данных. Страница privacy
   (WP-13) — до включения `session_marks`.
4. **WP-14 (web):** psql `040` → деплой web; старая оболочка продолжает ходить в `/api/guild/chat` (обёртка).

### Фаза B — ломающий релиз «мир из гексов»
0. **Предусловия:** Влад освободил квоту iDos ≥ 70 МБ; WP-18 пройден, Rules v1.0 заморожены; репетиция на стенде с копией
   прода (миграции, деплой, хоп, падение хоста, откат) прошла; VPS готов **[Влад, деньги]**.
1. **T−24 ч:** баннер на `/play` и в ленте; оболочка №1 загружена в iDos с `deploy=false`.
2. **Миграции `034`–`036`, `041`** через `deploy/scripts/migrate.sh` (psql, `lock_timeout 2s`), до деплоя; затем `migrate`
   без `--force` показывает пустой diff.
3. **T−55 мин:** вход из лобби на Steppe закрыт; после последнего вайпа Steppe мир пуст.
4. **Web** (флаг `hex` выключен) → проверка `/api/world/*` → **хосты h1…h4** (`worldDigest` совпадает с JSON веба) →
   строка `seasons` S1 (`starts_at` = 00:00 UTC дня запуска), архив `s0` (до WP-11 — `SPOILS_PRESEASON=0` и рестарт web:
   доска S1 с нуля, `s0` в журнале) → флаг `hex` включён, открыт уровень по онлайну
   (L0/L1) → **переключение оболочки iDos** на сборку №1 (`deploy=true`) и обновление spoils.gg / TWA.
5. **Смоук:** вход на T1, хоп T1 → T2 → T1, эвакуация, донат, карта мира, чат, доска, падение одного хоста на стенде.
6. **Откат:** до переключения оболочки — предыдущие образы web и сервера; после — только вперёд (резервная сборка №2).
   Steppe-код остаётся в репозитории (`mapId = "steppe"`), но после миграций назад не выкатываем.

### Фаза C — после запуска
- Совместимые правки — blue/green по тайлам (HW §15), без окна.
- Флаги без новой сборки: ивенты фазы 2 (день 15) и 3 (день 36), Territory, роль `mod`.
- Сборка №2 — резерв на исправления; №3 — финал сезона (экран итогов, NFT).

## 4. Риски

| Риск | Вероятность | Что делаем |
|---|---|---|
| Генерация тайла на телефоне > 400 мс | средняя | WP-6 до фиксации; план Б — бинарь тайла с CDN |
| Повторный WebGL-контекст роняет iOS iframe | средняя | `switchRoom` в v1, `WEBGL_lose_context`; запасной путь dispose + start |
| Протокол хопа: дюп или потеря предметов | средняя, ущерб высокий | одна точка движения (commit), интеграционные тесты со сбоями, `transit_conservation`, `itemsHash` |
| Один VPS: падение процесса void-ит тайлы хоста | средняя | 4 хоста, `reopen_empty`, «никогда не рестартить все хосты», blue/green |
| Мёртвый мир при малом онлайне | высокая на старте | уровни L0–L3, `Auto` сводит людей, `MAX_LIVE` от числа гильдий |
| Нагрузка 500 игроков не замерена | высокая | WP-18 до покупки VPS; сон пустых комнат |
| Квота iDos (3 сборки × ~22 МБ) | средняя | весь клиент под флагами в сборке №1; удаление старых версий — Влад |
| `drizzle-kit push --force` по живым таблицам | низкая, ущерб высокий | миграции через psql до деплоя; `migrate` без `--force` |
| Числа экономики и очков не сойдутся | средняя | econ-sim сценарии, публичный changelog, `base_cost_scale` до старта в обе стороны |
| Конфликты параллельных веток | средняя | номера миграций заранее, владельцы горячих файлов по волнам (§0.3) |
| Юридический риск платного пропуска с призом | неизвестна | блок Official Season Rules (GS §7.6) — текст Влада/юриста до старта S1; без него первая выплата не уходит |
| Диск под реплеи (оценка 100–270 ГБ за 60 дней при 80 ГБ) | высокая при полном сервере | замер WP-18; том под реплеи или короче хранение — Влад; до решения — аварийная очистка незакреплённых (HW §13) |
| Подкуп вкладчика соперника уйти до T−21 | низкая | после T−21 уход счёт не меняет (GS M-4); до T−21 — остаточный риск, у гильдии 3 недели на ответ |
| Калибровка базы и очков доната по переноске не сойдётся | средняя | `base_cost_scale` и `DONATE_PTS_PER_BP` до старта двигаются в обе стороны по econ-sim (WP-18) |
| Приватность хэшей сети и устройства | низкая | только HMAC, 120 дней, решение Влада |
| Теснота гекс-тайла (65 % площади квадрата при прежних числах на тайл) | средняя | замеры WP-6 и econ-sim WP-18; вариант урезать числа по площади — Влад (§5 п. 66) |
| Ивенты T3/T4 пустуют: бочка везде 1 BP (решение 14.10) | средняя | econ-sim WP-18; вариант — множитель очков доната по тиру (§5 п. 71) |
| Сроки: S1 = 100 дней от запуска гексов | — | предсезон продолжается на Steppe; пропуск переносится |

## 5. Решения для Влада (по умолчанию — вариант в скобках; строим по нему, пока нет ответа)

Пункты, помеченные **Решено Владом 14.10**, — уже не вопрос, а вводные.

**Мир**
1. **Решено Владом 14.10:** игровая зона тайла — гекс, вписанный в квадрат 16 блоков; всё вне гекса — непроходимая кромка;
   6 ворот — на краях гекса, где есть сосед; спавны, эвакуации, двор и зоны — внутри гекса; карта мира — гексы. HW §2.2
2. Карта тайла живёт весь сезон, а не новая на каждый вайп (да). HW §6.1
3. Двор ивента — универсальная площадка, вид ивента по плану на цикл (да). HW §6.6
4. Места: T1 24 из лобби / 40 через ворота; T2 24; T3 20; T4 16; одна гильдия ≤ 50 %; +4 соперникам на тайле ивента (да). HW §7.4
5. Вход на T3/T4 по ставке снаряжения 300 ¢ / 600 ¢, а не по уровню базы (да). HW §7.4
6. Открытая часть мира автоматически L0–L3 по онлайну; ручная правка только Влада и публично (да). HW §4
7. Щит прибытия до первого действия, 4 с после загрузки, максимум 15 с; движение щит не снимает (да). HW §7.1
8. Новички: ворота после первой эвакуации, квест `First crossing`, первые 10 рейдов — не на тайлы с < 15 мин до вайпа (да). HW §8.5
9. Отряд может расходиться по тайлам, но всегда на одном сервере (да). HW §7.7
10. Лимит входов только для бесплатного кита с 5-го уровня: 4 за 45 мин (да). HW §8.6
11. Боссы: Warden на T2 (1/6 циклов), Foreman на T3 (1/3), Commander на T4 (1/2); на T1 боссов нет (да). HW §9.2
12. Платная эвакуация T2 — `evac_flare` 800 CR + 400 за каждую следующую в тот же день, 4 на цикл тайла (да). HW §8.1, §10.11
13. **Деньги:** VPS 8 vCPU / 32 ГБ под полный сервер (после нагрузочного теста). HW §5.6
14. **Квота iDos:** освободить ≥ 70 МБ, 3 сборки оболочки за S1. HW §15

**Ивенты и ресурсы**

15. **Решено Владом 14.10:** кап ивента — в штуках: T2 200 / T3 300 / T4 400 (нефть и вода — бочки и канистры по 1 BP);
    единица = w BP на любом тире, грейдов нет; веса w сохранены — у тяжёлых ресурсов штук `floor(cap / w)` той же
    ценности; цены уровней базы в BP прежние. **[Влад]** если 200 / 300 / 400 штук — для любого вида, золото T4 стоит
    1 600 BP и не выносится. HW §9.1, GS P-4
16. Груз = 2 × w: полная ноша ~30 BP любого ресурса на любом тире (при прежних 6 × w квоту T4 в 200 бочек выносили бы
    20 ходками), лимит 60, до −30 % скорости; насос даёт стороне cap / 25 за раунд и ≤ 2 держателю — квота за 6,25 мин на
    любом тире (да; следствие п. 15). HW §9.1, §9.5, §9.8
17. 20 % единиц ресурса бьются при смерти, как вещи (да). HW §9.8
18. Одиночки добывают и продают ресурсы, очков они никому не дают (да). HW §9.5
19. Тег держателя насоса виден всему тайлу (да). HW §9.5
20. Serum Lab — без 30 очков босса (да). HW §9.6
21. Выпуск ресурсов: старт — нефть, вода, конвой; день 15 — металлолом, электроника; день 36 — золото, сыворотка (да). HW §9.1

**Лут и экономика**

22. Raider kit: вещи bound (да) или цена ≥ 0,9 суммы частей (деньги). HW §10.14
23. Альфа-предметы — bound миграцией (да). HW §10.3
24. Legendary только на T4 и по токену; тайник T3 без legendary (да). HW §10.7
25. Ремонт за CR делает торгуемую вещь bound (да). HW §10.12
26. `backpack_4` только на T4, `armor_4` в S1 нет (да). HW §10.9
27. Косметика за CR — титулы и спреи; список — Влад (да). HW §10.11
28. Мягкий лимит 40 торгуемых находок в день, дальше bound (да). HW §10.5
29. `mint_mult` автоматический по M/D, с публичным журналом (да). HW §10.15
30. Защита курса интентов (min спот / TWAP, пауза при скачке > 15 %, срок 5 мин) (да); лимит интентов в скачок — сумма Влада. HW §10.14

**Сезон и гильдии**

31. Предсезон `s0`; S1 = 100 дней от запуска гексов; пропуск переходит в S1 (да). GS §1
32. Мест строго 20 + 4 рекрута, уровень базы мест не даёт (да). GS §5.1
33. **Решено Владом 14.10:** NFT места — каждому verified-участнику топ-3, прошедшему анти-абуз-проверку (Z-1…Z-7: пропуск,
    состав T−21, стаж ≥ 14 дней и минимум активности, нет санкций, кошелёк, один человек — один приз); SPOILS — тем же
    получателям по вкладу; порог вклада (Z-4) и лимит 20 получателей (Z-8) сняты. GS §7.1
34. Доля SPOILS — с даты пропуска; пропуск продаётся до конца сезона, поздний даёт NFT (при Z-2, Z-3, Z-5, Z-7) и долю только с
    очков после покупки; отсечки T−28 нет (да; следствие п. 33). GS Z-1
35. Деление внутри гильдии по вкладу получателей, потолок max(25 %, 1/n), остаток — в фонд S2 публичной строкой (да); вариант Б — по всем держателям права. GS §7.3
36. Очки PvP и босса — только если убийца эвакуировался (да). GS P-6, P-7
37. Эвакуация на бесплатном ките — ×0,5 очков (да). GS P-3
38. Домашний сервер гильдии: ресурсы в очки только с него, смена раз в 14 дней (да). GS §5.6
39. Излом K = 8 000, 10 лучших недель из 15, потолок аккаунта 3 000 в неделю (да; уточнит econ-sim). GS §3
40. Персонал без очков и призов, выходит из гильдий до старта (да). GS §5.8
41. Топ-5 вклада гильдии публично, весь список — участникам (да). GS §6.1
42. Territory — только престиж (да). GS §6.7
43. Скин из мастерской привязан к игроку (да). GS §4.6
44. NFT: сервер готовит транзакции пачками, Влад подписывает (да) — или отзываемое право чеканки у сервера. GS §7.5

**Целостность, админка, чат**

45. Запись в админке (void, санкции, выплаты, модерация) — только с аккаунта Влада, вопреки «только просмотр» 13.10 (да). GS §8.6
46. Хэши сети и устройства (HMAC), хранение 120 дней (да). GS §8.2
47. Доля фонда не начисляется с трат квестовыми SPOILS через iDos (да). GS §8.9
48. Реплеи — 60 дней на диске плюс закрепление улик (да). HW §13, GS §8.5
49. Свободного текста в рейде нет; Global — на сервер, гильдейский — общий; один Global без языков (да). HW §11.1
50. Писать в Global: аккаунт ≥ 24 ч и уровень ≥ 3, или пропуск (да). HW §11.4
51. Ссылки и адреса кошельков в Global запрещены (да). HW §11.3
52. Авто-реакция на жалобы — скрытие до проверки; mute только при доверенных жалобщиках (да). HW §11.5
53. Роль `mod` — во второй фазе (да). HW §11.5

**Добавлено проверкой полноты (14.10)**

54. Донат даёт 3 очка за BP (`DONATE_PTS_PER_BP`), иначе ресурсы — ~10 % очков и петля «вынес → задонатил → очки» ничего
    не решает (да). GS §2.1
55. Уровни базы 4–8 дешевле: всего 6 000 / 11 000 / 17 000 / 24 000 / 34 000 BP (L2 1 500 и L3 3 000 — числа Влада);
    калибровка по переноске, прежняя была недостижима (да). GS §4.2
56. Паёк с L1 (нужна только нефть-топливо), а не с L2 (да). GS B-4
57. После блокировки состава (T−21) уход не забирает очки из счёта гильдии, уходящий теряет только свою долю — она идёт в
    фонд S2 (да; закрывает подкуп «уйди и обрушь счёт»). GS M-4, §7.3
58. Насос и вентили останавливает только держатель уровня ≥ 5 со ставкой (`OIL.CONTEST_MIN`) (да). HW §9.5
59. Детектор договорного спора A-15 `SPARRING`; подтверждён — ×0,5 (да). GS §8.3
60. Прямо связанные аккаунты — один потолок `ACCOUNT_WEEK_MAX` и один бонус P-8 (да). GS P-11
61. W лежит на вайпе, хоп завис в `reserved` — void, а не MIA (да). HW §7.6
62. **Порядок работ:** чистка старой экономики (WP-3) раньше гексов как совместимый релиз — отступление от порядка 14.10
    «чистка в конце» (да); вариант — WP-3 в волне 5. Plan WP-3
63. **Деньги:** диск под реплеи — отдельный том по замеру WP-18 или хранение незакреплённых короче 60 дней. HW §13
64. **Юрист:** текст Official Season Rules (возраст, страны, санкционная проверка, налоги) до старта S1. GS §7.6
65. Публикация выплат — тег, ник, %, сумма; подписи транзакций — отдельным списком без привязки к нику (да). GS §7.5

**Следствия решений Влада 14.10 (по умолчанию)**

66. Числа на тайл (контейнеры, места, гарнизон, бюджеты) не урезаны под площадь гекса (65 % квадрата): плотность на
    площадь ×1,54 к прежнему квадрату (да); вариант — урезать по площади, но тогда Σ мест мира 684 → ~445 и сервер не
    вмещает 500. HW §2.2, §6.4
67. Зоны POI — по одной в углы гекса, на T1 ещё центр (L); M 2,8–3,2 блока вместо 3,0–3,6; отступы 0,6 блока от края,
    0,5 от поля двора, 1,0 между зонами; двор сдвигается от центра не больше 512 px (да; проверено скриптом). HW §6.3, §6.6
68. Спавны T1 — полоса 300–600 px от края гекса, шаг 850, ≥ 800 друг от друга: 28 мест (прежние шаг 1 100 и ≥ 1 000 дали
    бы 21 при минимуме 24) (да). HW §8.1
69. Платная эвакуация T2 — ≥ 3 500 px от ворот: на трёх T2 со всеми шестью воротами прежние 4 000 недостижимы (да). HW §8.1
70. Бюджет ивентов ×2: час `clamp(8 × H, 200, 4 000)`, сутки 40 000 BP — ивент T2 стал 200 BP, частота T2 прежняя (да).
    HW §9.2
71. Бочка с T4 стоит как с T2; глубже — больше бочек и квота, а не дороже ходка. Если econ-sim (WP-18) покажет пустые
    ивенты T3/T4 — вариант: множитель очков доната по тиру тайла (BP базы не меняется) — решение Влада. HW §9.1

**Добавлено при сборке книги правил (WP-2, 14.10)**

72. «Сейфы» в HW §6.3 — запертые комнаты (`GEN.LOCKED_ROOMS`: T1 0 / T2 1 / T3 2 / T4 2), а колонка «Сейфы» HW §6.4 —
    контейнеры `safe` (`TILE_SPOTS`: 0 / 0 / 2 / 4); это разные вещи, обе таблицы верны (да); вариант — одно число на тайл.
    HW §6.3, §6.4
73. Z-7 «один человек — один приз» сравнивает только аккаунты, которые сами держат право (Z-1…Z-5), и без транзитивности:
    при связях A–B и B–C право у A и C, если A сильнее B (да); вариант — компонент целиком, один приз на A–B–C. GS §7.1
74. Z-9 «сестринские гильдии» — по парам: гильдия снимается, если её сестра стоит выше на доске; при парах A–B и B–C
    снимаются B и C (да); вариант — компонент целиком (приз только у лучшей из A, B, C и при парах A–B, C–B). Порог
    смешанных отрядов — у любой из двух гильдий. GS §7.2
75. Флаг вида ресурсного ивента (HW §9.1) — не константа сборки, а `economy_params.released_resources` (по умолчанию —
    график `PHASE_FROM_DAY`): фазу можно задержать или открыть раньше без новой сборки оболочки, с публичной записью (да).
    HW §9.1, GS §8.7
76. Адрес выплаты к T−14 (Z-6) — условие только доли SPOILS, а не NFT: в решении 14.10 анти-абуз — это стаж, санкции и
    активность, адрес — не анти-абуз. Участник топ-3 с правом, но без кошелька и iDos-аккаунта к T−14, получает NFT
    (ждёт кошелька 30 дней, привязка после T−14 — `held` до ручной проверки) и не получает доли; в дележе его нет ни в n,
    ни в Σ P, поэтому доли остальных такие же, как раньше (да). Z-7 выбирает сильнейший связанный аккаунт с правом, даже
    если ему некуда платить. Вариант — Z-6 и для NFT (без адреса к T−14 — ни NFT, ни доли, как было в спеке до п. 76).
    GS §7.1, §7.3