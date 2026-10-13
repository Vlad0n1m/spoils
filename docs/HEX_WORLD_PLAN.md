# План реализации: мир из гексов, база гильдии, сезон S1

> Статус: план (14.10.2026), код не менялся. Спецификации: `docs/HEX_WORLD.md` (мир, ворота, ивенты, лут, чат, карта) и
> `docs/GUILD_SEASON_RULES.md` (очки, база, лидерборды, анти-абуз, призы). Ссылки вида «HW §7.6» — на `HEX_WORLD.md`,
> «GS P-4» — на `GUILD_SEASON_RULES.md`.
> Работа в тихом режиме: коммиты локально, **ничего не пушим**; каждый пакет — своя ветка и worktree
> (`.claude/worktrees/wp-<N>-<slug>`).

## 0. Как устроен план

### 0.1 Две ветки
- **`main`** — совместимые релизы, которые можно выкатить на текущую Steppe без новой сборки оболочки iDos (схема
  Colyseus, хэш карты и `protocolV` не меняются): WP-1, WP-2, WP-3, WP-13 и web-части WP-11, WP-12, WP-14.
- **`hex-world`** — интеграционная ветка ломающего релиза (новая карта, схема, протокол). Ответвляется от `main` после WP-2,
  раз в неделю вливает `main`. Пакеты WP-4…WP-10, WP-14 (клиент), WP-15…WP-19 ветвятся от неё и вливаются в неё.
- Совместимые пакеты не трогают `packages/shared/src/schema.ts`, `protocol.ts` и генератор карты Steppe — иначе их нельзя
  выкатить до гексов.

### 0.2 Миграции
Номера закреплены заранее, чтобы параллельные ветки не спорили. Каждая миграция — SQL-файл в `apps/web/migrations/`
(идемпотентный, только расширяющий, `SET lock_timeout = '2s'`) плюс блок в `apps/web/src/db/schema.ts`, чтобы `db:push`
не показывал разницы. Между пакетами нет FK — связи по id проверяют код и ночные инварианты, поэтому порядок применения
не важен, кроме явно указанных зависимостей.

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

| Файл | Кто трогает | Правило |
|---|---|---|
| `apps/web/src/db/schema.ts` | все с миграциями | каждый пакет дописывает свой блок `// --- WP-N ---` в конец; конфликты только текстовые |
| `packages/shared/src/{types,schema,protocol}.ts` | WP-7 → WP-8 → WP-10 | строго по очереди; WP-9 работает на типах из WP-7/WP-8 |
| `apps/web/src/lib/inventory/raids.ts` | WP-1 → WP-3 → WP-8 → WP-10 | по очереди; WP-11 меняет только одну строку вызова `awardSessionPoints` |
| `apps/game-server/src/sim/match.ts` | WP-3 → WP-7 → WP-8 → WP-10 | по очереди |
| `packages/shared/src/item-defs.ts` | WP-3, WP-5, WP-10 | только дописывание своих def |
| `components/menu/panels/guild-panel.tsx` | WP-1, WP-12, WP-15 | новые вкладки — отдельными файлами, в панели только регистрация |
| `lib/account/merge.ts` | WP-12, WP-13 | WP-12 — путь выхода из гильдии, WP-13 — флаги и `account_links` |
| `deploy/cron/schedule.json` | многие | одна строка на задачу; итоговую сверку делает WP-17 |
| `components/hud.tsx` | WP-9, WP-10, WP-14 | новые элементы — отдельными компонентами (`feed-ticker`, пилюли ивента), в `hud.tsx` только монтирование |

### 0.4 Общие требования к каждому пакету
- Тесты на всю логику, которую пакет меняет; `pnpm -r test` и `pnpm -r typecheck` зелёные; для сервера — `soak.test.ts`
  и `perf.bench.ts` без регресса бюджета (`PERF_BUDGET`).
- Числа — только из модулей WP-2; UI-строки на английском без цифр-литералов (`ui-numbers.test.ts`).
- Никаких `<form>` в клиенте; новые поля схемы — только корневые.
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

**Файлы:** `apps/web/src/lib/inventory/{raids,world}.ts`, `apps/web/src/lib/season/{points,verified,season}.ts`,
`packages/shared/src/season.ts`, `apps/web/src/app/season/page.tsx`, вкладка Season в
`components/menu/panels/guild-panel.tsx`, новый `app/api/cron/retry-grants/route.ts`, `deploy/cron/schedule.json`.
**Миграция 032:** `raid_entries.guild_id uuid null` (снимок при `enterRaid`).
**Тесты:** снимок гильдии (вступил/вышел посреди рейда), обмен снаряжением между гильдийцами = 0 очков лута, короткий рейд
не даёт verified, лимиты PvP, уникальность мест при равных очках, `retryGrants` идемпотентен.
**Готово, когда:** пробелы 1–5, 8, 10 из карты кода «guild-season» закрыты тестами; выкатка — только web.
**Зависит от:** —. **Параллельно с:** WP-2.

### WP-2. Книга правил (main, только новые файлы)
**Цель.** Все константы и чистые функции обеих спецификаций в shared-модулях; это контракт для всех остальных пакетов.
**Файлы (новые):** `packages/shared/src/{world-rules,resource-events,tile-loot,season-rules,guild-base,chat}.ts` и тесты;
экспорт в `packages/shared/src/index.ts`; `scripts/rules-digest.mjs` (sha256 канонического JSON, `WORLD_RULES_V`,
`SEASON_RULES_V`); каркас `ui-numbers.test.ts` с allowlist.
**Функции:** `stakeCentsOf`, `slotPrice`, `tileBudget`, `extractPoints`, `unitPoints`, `pvpCounts`, `guildWeek`,
`seasonScore`, `compareGuilds`, `prizeEligible`, `prizeSplit`, `zeroReasonLabel`, `kothRound` (чистое ядро раунда насоса),
`parseGates`/`encodeGates`, `loadSpeedMult`.
**Тесты:** формулы и свойства — инвариант бюджета `PER_ARRIVAL · RV.AVG_MINT ≤ 0,55 · STAKE.FULL`; кап = 100 / w и груз
= 6 × w (BP полной ноши в пределах 1,5×); излом и 10 лучших недель; `compareGuilds` — строгий полный порядок;
`prizeSplit` — потолок max(25 %, 1/n), сумма ≤ `S_g`, остаток явный; `kothRound` — квота стороны, порядок выдачи,
гистерезис; `parseGates` — протухание.
**Готово, когда:** модули покрывают все таблицы констант HW §2–§12 и GS §1–§7; тесты зелёные; дайджест правил печатается.
**Зависит от:** —. **Параллельно с:** WP-1.

### WP-3. Лут v2 на Steppe — совместимый релиз L1 (main)
**Цель.** HW §10 на текущей карте: убрать пул потерянного и старую экономику; бюджет торгуемого на шард-цикл (Steppe:
BASE 4, PER_ARRIVAL 0,6, CAP 24, ставка против `STAKE.FULL[T2]`); D21 и `mintClass`, «Worn»; ремонт с привязкой, износ
оружия, `LIST_MIN_DUR`; регулятор M/D; защита курса интентов; `BOUND_OFFERS` прочь; альфа-предметы bound;
`lib/onchain/core.ts` → `lib/prizes/nft.ts`; запись `found_*` и `scored_at`.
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
не уменьшает сумму интента; инвариант `mint_conservation`.
**Готово, когда:** econ-bench на Steppe показывает M/D 0,8–0,95; выкатка web → game server (через минуту после вайпа),
оболочка не меняется; UI ремонта придёт со сборкой №1.
**Зависит от:** WP-1 (`raids.ts`), WP-2. **Параллельно с:** WP-4, WP-5, WP-13.
**Решения Влада:** Raider kit, альфа-предметы bound, лимит 40 находок, косметика за CR.

### WP-4. Гекс-математика, раскладка, расписание (hex-world)
**Цель.** HW §2–§4 как чистые функции: координаты, раскладка `s1a`, фазы и `tileCycleAt`, секторы, уровни открытости,
`openTiles(server, at)`.
**Файлы (новые):** `packages/shared/src/map/hex/{coords,layout,schedule,open-level}.ts` + тесты.
**Тесты (`hex-layout.test.ts`):** все свойства HW §2.3; соседние фазы ∈ {2..7}; открыто ≥ 4 T1 в любой момент; у сектора A
всегда T1 с ≥ 20 мин; уровни L0–L3 связны и у каждого тайла есть открытый сосед ближе к T1; ≤ 4 тайла в фазе.
**Зависит от:** WP-2. **Параллельно с:** WP-3, WP-13. Небольшой.

### WP-5. Генератор тайла (hex-world)
**Цель.** HW §6: `generateTile`, размер параметром, архетипы по `ZoneKind`, биомы, зоны, дороги, река, ворота, коридоры и
точки прибытия, двор с наборами всех видов и `convoyPath`, эвакуации, спавны T1, `TILE_SPOTS`, `validateTile`, покрытие
хэша, `world-s1a.json`.
**Файлы:** `packages/shared/src/map/{types,generate,context,pois,spots,terrain,query,locks}.ts`, новые
`map/hex/{recipe,biomes,plan,gates,site,tile}.ts`, `map/hex/world-s1a.json`, `scripts/gen-world-meta.mjs`,
`map/determinism.test.ts`; `item-defs.ts` (`key_t2..t4`).
**Тесты:** `validateTile` на 300 сидах × все тиры × все наборы двора; детерминизм (grep-тест на `map/hex/*`); золотой хэш
Steppe `b069fc24` не меняется; `world-s1a.json` совпадает со свежей генерацией; p95 генерации < 250 мс в Node.
**Зависит от:** WP-4. **Параллельно с:** WP-3, WP-13, WP-14 (web).

### WP-6. Замеры до фиксации чисел (spike, hex-world, не выкатывается)
**Цель.** Проверить три предположения, на которых держится дизайн: генерация тайла на телефоне ≤ 400 мс (Seeker, средний
Android в TWA, iPhone в iframe iDos); память сервера на 27 статических рантаймов; хоп на Seeker ≤ 1,5 с и стабильность
переиспользования WebGL-контекста в iOS iframe (`switchRoom` против dispose + start).
**Файлы:** `scripts/bench/{tile-gen-phone.html,runtime-mem.mts,hop-proto/*}`, dev-страница `app/dev/hex-bench` (только dev).
**Выход:** цифры в `docs/SCALING.md` и `knowledge/`; решение о плане Б (`/api/world/tile/<mapId>.bin` с CDN) и о числах
`GATE.CHANNEL_MS`/`SHIELD_*`.
**Зависит от:** WP-5 (генератор); прототип хопа — без зависимостей. **Параллельно с:** WP-7.

### WP-7. Комнаты тайлов, хосты, API мира (hex-world)
**Цель.** HW §3–§5, §7.4, §8, §12.1, §12.5: `TileDirectory` вместо `WorldDirectory`; комната на (мир, тайл, цикл) с картой,
хэшем и `siteKind`; сон, `reopen_empty`; free-list индексов NPC и паркованные индексы людей; бюджеты `NPC_TILE`; патчи
ходьбы двора; `assignment` и heartbeat; места (`tileSeats`, `seat_claims`, квота стороны), лимит входов; вход по тайлу и
`Auto`; DTO карты мира и серверов; уровни открытости в `economy-daily`; void по heartbeat.
**Файлы:** game-server `src/world/{tile-directory,assignment,heartbeat,clock}.ts` (замена `directory.ts`),
`rooms/{battle-room,define,room-auth}.ts`, `sim/{match,nav,vision,regions,spawn,npc,environment}.ts`, `net/web-api.ts`,
`index.ts`, `env.ts`; shared `constants.ts` (`WORLD` → `TILE`), `schema.ts` (`BattleState.tile`, `siteKind`, `evacLeft`),
`types.ts` (DTO, хвостовые поля тикета); web `lib/world/{seats,hex,servers,open-level,status}.ts`, `lib/lobby/join.ts`,
`lib/inventory/{world,raids}.ts` (open/enter/void), `lib/inventory/report-schemas.ts` (`mapId`), маршруты
`app/api/world/{hex,hex/me,servers,servers/me,server,assignment,heartbeat,join}`, `app/api/raids/open`.
**Миграция 034:** `world_servers`, `world_tiles`, `world_tile_open`, unlogged `room_heartbeats`, `seat_claims`,
`tile_evac_uses`; `raids` + `world_id, tile_key, tile_cycle, layout_id, map_hash, host_path, reopen, reopen_empty,
protocol_v, site_kind` и `raids_tile_cycle`; `raid_entries` + `world_id, tile_key, leg_no, party_id, free_kit`;
`users.world_server`; `guilds.home_server_id, home_set_at`.
**Тесты:** директория с внедрённым временем — открытие на `startsAt − PREWARM` по фазам, вайп вразнобой, сон и
пробуждение без новых бросков, `reopen_empty` даёт 0 созданных предметов; параллельные `enter` под блокировкой не
превышают `SEAT.CAP` и квоту стороны; лимит входов; контракт `assignment`; связность патчей ходьбы.
**Готово, когда:** локально мир L1 (9 тайлов) на одном хосте: вход на T1 по тайлу, вайпы вразнобой, void-orphans по хосту,
карта мира отдаёт DTO.
**Зависит от:** WP-4, WP-5. **Параллельно с:** WP-6, WP-11, WP-12, WP-14.

### WP-8. Ворота и протокол хопа (hex-world)
**Цель.** HW §7.1–§7.3, §7.5–§7.8: ворота в симуляции (зона, канал, щит, точки прибытия, Gate watch, строка `gates`,
личные флаги), сессия/ноги/хопы, `TransitSnapshot`, reserve/commit/abort/arrive, состояние `transit`, код 4106, rejoin по
состоянию хопа, `applyExit` по сумме ног, `applyEnd` с `inflight`, правки void, разрешение `transferred` в леджере, жетоны
по userId, `raid_kills`, расширение `pvp_kills`.
**Файлы:** game-server новые `sim/gates.ts`, `world/{hop,arrivals}.ts`, правки `sim/{match,items,death,spawn,extraction,xp}.ts`,
`rooms/battle-room.ts`; shared `types.ts` (`TransitSnapshot`), `protocol.ts` (`C2S.GATE`, `C2S.READY`, `S2C.TRANSIT`,
`CLOSE_CODES.TRANSIT`), `schema.ts` (`BattleState.gates`, `SelfState.gateFlags/gateReadyAt/shieldUntil`); web новый
`lib/inventory/hop.ts`, правки `lib/inventory/{raids,loadout,world,report-schemas}.ts`, `lib/lobby/join.ts`,
`app/api/raids/hop/{reserve,commit,abort,arrive}`, `lib/admin/invariants.ts` (`loadout_match`, `transit_conservation`).
**Миграция 035:** `raid_legs`, `raid_kills`, `raid_hops` (+ `raid_hops_one_open`, индексы from/to), `pvp_kills` +
`killer_guild_id, victim_guild_id, victim_stake_cents, victim_dmg, tile_key, tier`.
**Тесты:** интеграция «две комнаты в одном процессе» с инъекцией сбоя на каждом шаге протокола: двойной arrive (клиент и
сервер) в одном тике; rejoin мёртвого по транзит-тикету; переподключение на каждом тике заморозки; W недоступен 8 с;
конец комнаты A с `reserved` и `committed`; сессия из 4 ног с одним боссом даёт 1 босса; находка на T3 → 2 хопа →
эвакуация даёт очки один раз; `lock_raids` −1 за сессию; ни один uid не дублируется и не теряется (soak со случайными
хопами).
**Готово, когда:** все тесты зелёные; ручной прогон T1 → T2 → T3 → T2 → T1 → эвакуация на локальном мире.
**Зависит от:** WP-7. **Параллельно с:** WP-9, WP-15.

### WP-9. Клиент мира (hex-world)
**Цель.** HW §6.9, §12: панель карты мира, выбор сервера, `Auto`, часы лобби по `serverTime`, `MapWorker` + LRU, заготовка
карты соседа, `GameRenderer.switchRoom` с `WEBGL_lose_context`, экран `Crossing…`, системы `gates` и `wipeEscape`,
предупреждения о вайпе, вкладка World в оверлее `M`, `Update required`, квест `First crossing`, напарники на карте.
**Файлы:** `apps/web/src/components/menu/{world-panel,server-picker,hex-map,world-card,play-controller}.tsx`,
`lib/lobby/{panels,use-world,play-state}.ts`, `components/battle-screen.tsx`, `components/hud.tsx`,
`game/{renderer,fullmap,intro,map-art,terrain-tiles,hud,world-events}.ts`, новые
`game/{map-worker,map-cache,gates-system,wipe-escape}.ts`, `game/systems-registry.ts`, `lib/colyseus.ts` (Map url →
Client), `lib/game-server-url.ts`, `packages/shared/src/quests.ts` (`First crossing`).
**Тесты:** выбор цели стрелки (ворота, эвакуация по `closeAt`, новичок); протухание `gates`; `skew`; LRU не вытесняет
текущую карту; сброс синглтонов при `switchRoom`; E2E лобби без `<form>` (headless Playwright).
**Зависит от:** WP-7 (DTO), WP-8 (протокол). Можно начать на моках после WP-4. **Параллельно с:** WP-8, WP-10.

### WP-10. Ивенты и ресурсы (hex-world)
**Цель.** HW §9: планировщик на web, исполнитель на хосте, `EventLedger`, нефть / вода / конвой (металлолом, электроника,
банк, лаборатория — под флагами фаз), ресурс как предмет с грузом, книга `resource_units` и все переходы (выдача, хоп,
выход, конец комнаты, void), итог ивента, признак «оспорено» и флаги A-3…A-5 на `DONE`, лента, HUD и декали.
**Файлы:** shared `resource-events.ts` (реализация), `item-defs.ts` (`cat: resource`, `grade`), `movement.ts` (груз),
`world-events.ts` (обход двора, радиусы от размера карты), `schema.ts` (`WorldEvent`), `economy.ts` (без автопродажи
ресурсов); game-server `world/event-runner.ts`, `sim/{resource-events,inventory,death,items,npc,boss-fight,match}.ts`;
web `lib/world/{event-planner,resource-events}.ts`, `app/api/world/{resource-mint,event-summary,event,events/[id]}`,
`lib/inventory/{raids,hop,report-schemas}.ts`, `lib/p2p/market.ts` (лоты ресурсов), cron `world-event-plan`; клиент
`game/{world-events,world-events-marks,fullmap,hud,map-art}.ts`, `components/hud.tsx`.
**Миграция 036:** `world_events`, `resource_units` (+ индексы), `world_event_participants`.
**Тесты:** `kothRound` (стороны, квота, порядок, гистерезис); детерминизм и бюджеты планировщика (`MAX_LIVE`, час, сутки,
гарантия нефти); commit/reveal сида; property-тест уравнения ивента со случайными хопами, смертями, вайпами и падениями;
худший случай NPC ≤ 448; совпадение предсказания скорости с грузом на клиенте и сервере.
**Готово, когда:** на локальном мире нефть T3 проходит полный цикл: план → анонс → спор → вынос через ворота → донат
(с WP-12) → очки (с WP-11).
**Зависит от:** WP-5, WP-7, WP-8. **Параллельно с:** WP-9, WP-16.

### WP-11. Движок очков сезона v1 (web; можно выкатить в предсезон на Steppe)
**Цель.** GS §1–§3, §6.8, §8.7: таблица `seasons` и архив `s0`; P-1…P-15 (на Steppe — одна нога); счёт аккаунта, излом,
10 лучших недель, поправки PvP на закрытии недели, метки и компенсирующие строки, дайджесты, держатели права и
блокировка состава, `prizeEligible`, `zero_reason`; задача `resource-score` (после WP-10); домашний сервер (P-9).
**Файлы:** web `lib/season/{points,award,session-summary,board,claims,digest,week-close,verified,config}.ts`,
`app/api/season/{board,board/me,rules,digests}`, cron `season-week-close`, `resource-score`; `packages/shared/src/season.ts`
(убрать `WEEKLY_GUILD_CAP`); одна строка вызова в `lib/inventory/raids.ts`.
**Миграция 037:** `seasons`, `season_rules_changelog`, `season_week_digests`, `season_user_weeks`, `season_claims`,
`season_rosters`, `season_results`, `season_board_daily`, `season_point_marks`; `season_points` + `tier, leg_no,
zero_reason, voids_id, rule, orig_user_id, victim_guild_id`, nullable `guild_id`, CHECK источников + `donate`, `trophy`,
CHECK знака для компенсаций; отзыв `UPDATE`/`DELETE` на `season_points` у роли приложения;
`economy_params.season_points_paused`; `season_guild_weeks` + `raw, w, closed, reached_at, digest`.
**Тесты:** пересчёт доски из журнала совпадает с кэшем; деление аккаунта на N не поднимает очки (свойство); излом и лучшие
недели; поправки PvP; уникальность мест; уход пересчитывает счёт, кик — нет; блокировка состава; стабильный хэш дайджеста.
**Зависит от:** WP-1, WP-2; сводка ног — от WP-8 (до него — адаптер одной ноги). **Параллельно с:** WP-7, WP-12, WP-13.

### WP-12. База гильдии и членство (web; можно выкатить до гексов без доната)
**Цель.** GS §4–§5: уровни, апгрейд, склад базы, паёк и топливо, общий склад, слоты косметики и мастерская, рекруты, кик и
роспуск с задержками и вето, резерв тегов, история членства, выбор домашнего сервера; вкладка `Base`. Донат — после WP-10.
**Файлы:** shared `guild-base.ts` (реализация), `guild.ts`; web `lib/guild/{base,donate,ration,storage,members,guild,rules}.ts`,
`app/api/guild/{base/donate,base/upgrade,base/ration,storage/deposit,storage/withdraw,kick,kick-cancel,disband,disband-cancel,home-server}`,
новый `components/menu/panels/guild-base-tab.tsx` (+ регистрация в `guild-panel.tsx`), `lib/account/merge.ts` (путь выхода),
cron `guild-recruit-term`.
**Миграция 038:** `guild_bases`, `guild_base_store`, `guild_donations`, `guild_base_log`, `guild_rations`, `guild_storage`,
`guild_member_history`, `guild_pending_actions`, `guild_tag_holds`; `economy_params.base_cost_scale, released_resources`.
**Тесты:** шлюзы с заменой по `released_resources`; топливо и сон базы; условия пайка и его привязка; лимиты склада и
`clean = false`; кик крупного вкладчика через 24 ч с вето; роспуск 72 ч и запрет после блокировки; срок рекрута.
**Зависит от:** WP-2; донат — WP-10. **Параллельно с:** WP-7, WP-11, WP-13.

### WP-13. Целостность и анти-абуз (main)
**Цель.** GS §8: граф аккаунтов (`account_links`, корни кошельков через `spoils-pay/rpc.ts`, `session_marks` — после
решения Влада о хэшах), детекторы A-1…A-13, флаги и очередь, `/admin/integrity` (Flags, Links, Guild dossier,
Sanctions/Appeals, Payouts), `user_sanctions` и проверка в `caller()`, `session_epoch`, повторное подтверждение, адрес
выплаты, телеметрия в `raid_exits`, кольцевой буфер сообщений для крашей, реплеи на диске и закрепление, учёт квестовых
SPOILS (если Влад согласен).
**Файлы:** web `lib/integrity/{signals,roots,graph,flags}.ts`, `lib/integrity/detectors/*`, `app/admin/integrity/*`,
`app/api/admin/integrity/*`, `lib/lobby/route-helpers.ts`, `lib/session.ts`, `lib/account/merge.ts`,
`lib/spoils-pay/{grants,ledger}.ts`, `lib/admin/{invariants,guard}.ts`, хранение реплеев; game-server
`sim/telemetry.ts`, `rooms/battle-room.ts` (буфер), `world/replay-upload.ts`; cron `integrity`, `replays-retention`.
**Миграция 039:** `session_marks`, `wallet_roots`, `account_links`, `integrity_flags`, `user_sanctions`, `sanction_appeals`,
`replay_pins`, `spoils_faucet`; `raid_exits.telemetry`; `users.session_epoch, payout_dest, payout_dest_at`.
**Тесты:** связь только по прямым рёбрам (нет транзитивности); каждый детектор на синтетике; флаги идемпотентны; санкция
блокирует в `caller()` в пределах 30 с; запись в админке только из allowlist.
**Зависит от:** WP-2. **Параллельно с:** WP-3, WP-4, WP-5, WP-11, WP-12.

### WP-14. Чат, лента, модерация (web — main; клиент — hex-world)
**Цель.** HW §11: `chat_messages` и каналы, long-poll + LISTEN/NOTIFY, фильтр, лимиты в БД, slow mode, блоки, жалобы с
защитой от групповой травли, санкции, апелляции, `/admin/moderation`, перенос гильдейского чата, фильтр ников, лента
`sys:<world>` (вместо `lib/world/events.ts`), док чата в лобби, бегущая строка в рейде.
**Файлы:** shared `chat.ts`; web `lib/chat/{bus,ring,poll,send,filter,limits,sanctions,moderation,channels,appeals}.ts`,
`app/api/chat/*`, `lib/guild/chat.ts` (обёртка), `app/api/guild/chat/route.ts`, фильтр в регистрации/гостях/iDos,
`lib/world/events.ts`, `components/menu/chat-dock.tsx`, `components/admin/moderation-*`, `app/admin/moderation`; клиент
`game/feed-ticker.ts`; cron `chat-retention`.
**Миграция 040:** `chat_messages`, `chat_cursors`, `user_blocks`, `chat_reports`, `chat_channel_settings`; перенос
`guild_chat` и `guild_chat_reports`. Нужна 039.
**Тесты:** фильтр (zero-width, bidi, конфьюзаблы, ссылки, адреса, caps, повторы, зарезервированные ники); лимиты; slow mode с
гистерезисом; supersede между двумя процессами через NOTIFY; кольцо (`gap`, дочитка после обрыва LISTEN); авто-действие
(безгильдийцы — одна группа, кластер — один жалобщик, скрытие против mute); эскалация; апелляции; нагрузка
`scripts/load/chat-poll` на двух web-процессах, 500 клиентов: p95 доставки < 1,5 с, CPU < 30 % ядра.
**Зависит от:** WP-13 (миграция 039); лента в рейде — WP-7. **Параллельно с:** WP-5, WP-7, WP-11.

### WP-15. Лидерборды и сезонный UI (hex-world)
**Цель.** GS §6: доска гильдий (`Season | This week | Last week`, колонка `Prize`, раскрытие `bySource`/`Not counted`),
личные доски с периодом `day`, вкладка `Contribution` и чек-лист `You`, состояния сезона, `/season/rules`, дайджесты,
снимки по дням, почёт недели, Territory под флагом.
**Файлы:** `components/menu/panels/{leaderboards-panel,guild-contribution-tab}.tsx` (+ регистрация в `guild-panel.tsx`),
`app/season/{page,rules/page}.tsx`, `lib/world/leaderboards.ts` (`map` → `day`), снимки `season_board_daily` в
`economy-daily`.
**Тесты:** `ui-numbers.test.ts` по этим компонентам; DTO с открытыми картами; `period=map` принимается как `day`.
**Зависит от:** WP-11. **Параллельно с:** WP-8, WP-9.

### WP-16. Конец сезона, выплаты, NFT (hex-world; готов до T−14)
**Цель.** GS §7: проверка (чек-лист в админке), `Provisional`/апелляции/`Final`, манифест (дважды, одинаковый хэш),
неподписанные транзакции SPOILS и чеканки NFT пачками для подписи Влада, статусы выплат, косметика 4–10, прогон на devnet.
**Файлы:** web `lib/season/{final,payout,review}.ts`, `lib/prizes/nft.ts`, `app/admin/season/*`, `app/api/admin/season/*`,
cron `season-final`.
**Миграция 041:** `season_payouts`, `season_nft_mints`.
**Тесты:** манифест детерминирован; сумма ≤ фонда; потолок и остатки отдельной строкой; уникальность выплат; повтор не
платит дважды.
**Зависит от:** WP-11, WP-13. **Параллельно с:** WP-10, WP-17.

### WP-17. Инфраструктура и деплой (hex-world)
**Цель.** HW §5.4, §15: 4 хоста на сервер в compose (уникальные `GAME_SERVER_ID`, отказ при дубле), nginx
`location /hN/` и upstream на 2 web-контейнера, `DATABASE_DIRECT_URL` для LISTEN, реплеи на томе диска, все задачи cron,
шаг миграций через psql до деплоя и `migrate` без `--force`, скрипты blue/green и окна обслуживания, путь хоста в
`VITE_SPOILS_GAME_SERVER_URL` оболочки.
**Файлы:** `docker-compose.yml`, `deploy/nginx/spoils.conf`, `deploy/cron/schedule.json`, `apps/web/Dockerfile` (`migrate`),
новые `deploy/scripts/{migrate,bluegreen,maintenance}.sh`, `deploy/idos-shell/vite.config.ts`, `docs/OPERATIONS.md`,
`docs/SCALING.md`.
**Тесты:** прогон на стенде (копия прода): падение одного хоста — `reopen_empty` только его тайлов; рестарт одного
web-контейнера во время хопа — хоп завершается; `migrate` отказывается от разрушающего diff.
**Зависит от:** WP-7. **Параллельно с:** WP-8…WP-16.

### WP-18. Калибровка и заморозка правил (hex-world)
**Цель.** Подтвердить числа до Rules v1.0. econ-sim (`scripts/econ/econ-sim.mjs`): сценарии `base500`, `lowpop60`,
`altfarm`, `nostake_squad`, `gatepingpong`, `washtrade`, `pump`, `repairarb`, `kitarb`, `crash`, `soloserver`, `alliance`,
`feeder`, `parking`; выход — M/D по тирам, медиана кита и CR, время собрать кит, нетто-зарплата, BP в сутки, распределение
недельных S (для K и `ACCOUNT_WEEK_MAX`). Нагрузка: один хост, 7 тайлов, 125 клиентов, гарнизон T4 и ивент — тик p99
≤ 10 мс, RSS за полный цикл. Повтор замеров на телефонах (WP-6) на финальном клиенте.
**Файлы:** `scripts/econ/*`, `apps/game-server/src/sim/econ/*`, `scripts/load/*`, `docs/SCALING.md`; правки чисел — только в
модулях WP-2.
**Готово, когда:** коридоры HW §10.13 и калибровка GS §4.2 сходятся в допуске; `rules-digest` зафиксирован, sha опубликован
в `/season/rules`.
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
| WP-7 | WP-4, WP-5 | hex-world |
| WP-8 | WP-7 | hex-world |
| WP-9 | WP-7, WP-8 (моки — с WP-4) | hex-world |
| WP-10 | WP-5, WP-7, WP-8 | hex-world |
| WP-11 | WP-1, WP-2 (ноги — WP-8) | main → hex-world |
| WP-12 | WP-2 (донат — WP-10) | main → hex-world |
| WP-13 | WP-2 | main |
| WP-14 | WP-13 (039); лента в рейде — WP-7 | main (web) + hex-world (клиент) |
| WP-15 | WP-11 | hex-world |
| WP-16 | WP-11, WP-13 | hex-world |
| WP-17 | WP-7 | hex-world |
| WP-18 | WP-3, WP-7, WP-8, WP-10, WP-11 | hex-world |
| WP-19 | все | — |

**Волны (в одной волне пакеты не пересекаются по файлам и идут в отдельных worktree):**

| Волна | Пакеты | Замечание |
|---|---|---|
| 0 | WP-1 ∥ WP-2 | WP-1 трогает `season.ts`, WP-2 — только новые файлы |
| 1 | WP-3 ∥ WP-4 ∥ WP-13 | WP-3 после WP-1 (`raids.ts`); WP-4 и WP-13 в разных деревьях |
| 2 | WP-5 ∥ WP-11 ∥ WP-12 ∥ WP-14 (web) | `item-defs.ts` у WP-5 — только дописывание; WP-11/12 — `lib/season`, `lib/guild`; `guild-panel.tsx` — только регистрация вкладок |
| 3 | WP-6 ∥ WP-7 ∥ WP-17 (подготовка) | WP-7 владеет `match.ts`, `types.ts`, `schema.ts` в этой волне |
| 4 | WP-8 ∥ WP-9 (на моках) ∥ WP-15 | WP-8 владеет `match.ts`, `protocol.ts`, `raids.ts`; WP-9 — только `apps/web/src/game/*` и `components/menu/*` |
| 5 | WP-10 ∥ WP-16 ∥ WP-14 (клиент) ∥ WP-17 | WP-10 владеет `match.ts`, `schema.ts`, `raids.ts` |
| 6 | WP-18 → WP-19 | последовательно |

Тяжёлых задач одновременно — не больше двух (правило ночного плана 05.10; рендер-воркеров Chromium ≤ 4 на Mac 18 ГБ).

## 3. Последовательность выкатки (web + game server + оболочка iDos)

### Фаза A — совместимые релизы на Steppe (до гексов)
1. **WP-1:** psql `032` → деплой web. Оболочка не меняется.
2. **WP-3:** psql `033` → деплой web → game server **через минуту после вайпа** (правило `OPERATIONS.md`). Оболочка не
   меняется; подпись `Worn` и ремонт в UI придут со сборкой №1.
3. **WP-13, WP-11, WP-12 (web-части):** psql `037`–`039` → деплой web. Доска v1 работает в предсезон на реальных данных.
4. **WP-14 (web):** psql `040` → деплой web; старая оболочка продолжает ходить в `/api/guild/chat` (обёртка).

### Фаза B — ломающий релиз «мир из гексов»
0. **Предусловия:** Влад освободил квоту iDos ≥ 70 МБ; WP-18 пройден, Rules v1.0 заморожены; репетиция на стенде с копией
   прода (миграции, деплой, хоп, падение хоста, откат) прошла; VPS готов **[Влад, деньги]**.
1. **T−24 ч:** баннер на `/play` и в ленте; оболочка №1 загружена в iDos с `deploy=false`.
2. **Миграции `034`–`036`, `041`** через `deploy/scripts/migrate.sh` (psql, `lock_timeout 2s`), до деплоя; затем `migrate`
   без `--force` показывает пустой diff.
3. **T−55 мин:** вход из лобби на Steppe закрыт; после последнего вайпа Steppe мир пуст.
4. **Web** (флаг `hex` выключен) → проверка `/api/world/*` → **хосты h1…h4** (`worldDigest` совпадает с JSON веба) →
   строка `seasons` S1 (`starts_at` = 00:00 UTC дня запуска), архив `s0` → флаг `hex` включён, открыт уровень по онлайну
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
| Юридический риск платного пропуска с призом | неизвестна | открытый вопрос в `knowledge/Бизнес/Открытые вопросы.md` |
| Приватность хэшей сети и устройства | низкая | только HMAC, 120 дней, решение Влада |
| Сроки: S1 = 100 дней от запуска гексов | — | предсезон продолжается на Steppe; пропуск переносится |

## 5. Решения для Влада (по умолчанию — вариант в скобках; строим по нему, пока нет ответа)

**Мир**
1. Форма тайла — квадрат с 6 воротами, гексы только на карте мира (да). HW §2.2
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

15. «Нефть 300» — это ценность: на T4 100 бочек грейда III = 300 BP, а не 300 штук (да). HW §9.1
16. Груз = 6 × w (электроника и сыворотка тяжёлые), лимит 60, до −30 % скорости (да). HW §9.8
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
33. Список права на приз Z-1…Z-9 — сужает «каждому verified» (да). GS §7.1
34. Доля в призе — с даты пропуска; пропуск продаётся до конца сезона (да). GS Z-1
35. Деление внутри гильдии по вкладу получателей, потолок max(25 %, 1/n), остаток — в фонд S2 публичной строкой (да); вариант Б — по всем держателям права. GS §7.3
36. Очки PvP и босса — только если убийца эвакуировался (да). GS P-6, P-7
37. Эвакуация на бесплатном ките — ×0,5 очков (да). GS P-3
38. Домашний сервер гильдии: ресурсы в очки только с него, смена раз в 14 дней (да). GS §5.6
39. Излом K = 12 000, 10 лучших недель из 15, потолок аккаунта 3 000 в неделю (да; уточнит econ-sim). GS §3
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
