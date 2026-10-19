# Game server (Colyseus 0.16) — `apps/game-server`

Авторитетная симуляция, 20 Hz. **В БД не ходит** — всё через подписанные вызовы в [[Web (Next.js)]].

- Порт :2567 (`game.spoils.gg`), :2667 (`game-idos.spoils.gg`)
- **Прод с 19.10.2026 20:18 UTC:** работают 4 хоста blue `eu1-h1…h4` (образ `spoils-game:blue`, heap 1 ГБ через
  `GAME_NODE_OPTIONS`). Steppe `world-1` остановлен, его образ сохранён как `spoils-game:steppe` и `spoils-rollback:game-0a63b18`
  для `rollback-steppe`. Журнал деплоя: `docs/deploys/2026-10-19-hex-world.md`.
- Одна комната `ROOMS.BATTLE` = шард мира. Клиенту разрешён только `joinById`. Матчмейкинга нет.
- `world/directory.ts` (шарды), `world/clock.ts`, `world/boss-schedule.ts` (`WORLD_SEED_SECRET`), `world/replay-upload.ts`
- `sim/*`: бой, NPC, боссы, лут пула, экстракт, гранаты, vision/AOI, пати, XP, события, реплеи
- Лаг-компенсация (12.10, `sim/lag-comp.ts`): клиент шлёт в каждом инпуте `vt` — часы матча того мира, что он рисует; пули человека бьют NPC там, где их видел стрелок (откат ≤ 400 мс). Игроков (PvP) не откатываем.
- **Мир из гексов (ветка hex-world, WP-17):** на сервер 4 хоста `game-h1…h4` (blue) и на время релиза `game-h1b…h4b`
  (green), `127.0.0.1:2571–2574` / `2581–2584`, путь `/hN/` на `game.spoils.gg`; `GAME_SERVER_ID` = `<WORLD_SERVER_ID>-hN`
  (уникален, дубль — отказ), `GAME_HOST_PATH`. Запуск, blue/green и рестарт одного хоста — только
  `deploy/scripts/bluegreen.sh`; никогда не все хосты разом (`docs/OPERATIONS.md` «Хосты, миграции, blue/green…»).
  Дубль id ловится по меткам и окружению контейнеров, по `/proc` и по свежему heartbeat в базе. Ломающий релиз
  выкатывается на другой цвет; прошлый образ хранится в `spoils-game:previous`. Старый Steppe-сервер (`game-server`,
  профиль `steppe`) гасит `maintenance.sh stop-hosts`, а `bluegreen.sh rollback-steppe` возвращает его до переключения
  оболочки. Env `GAME_HOST_PATH`, колонки heartbeat и фазы окна — как у WP-7 (план §5 п. 111–116, по умолчанию). Финал
  WP-17 (18.10): `check-hosts.mjs` держит blue ровно `h1…hN` под раскладку тайлов web (`WORLD_HOSTS_PER_SERVER`, иначе
  `SERVER.HOSTS`) и `WORLD_SERVER_ID` у каждого хоста; `bluegreen.sh status` показывает тайлы по хостам; локальный стенд
  `pnpm stand:hosts` (настоящие web и два хоста): `kill -9` хоста — void и пустые reopen только его тайлов за 5–16 с (по всем прогонам);
  доделка WP-17 (18.10) добавила хопы через ворота между хостами и blue → green с рестартом web между reserve, commit и
  arrive — каждый хоп прибывает один раз, uid сохранены. Ворота окна обслуживания — только кольцом ниже и T1↔T1
  (`drainGateOpen`, план §5 п. 900).
  Colyseus 0.16 с путём в endpoint проверен e2e через nginx. Хосты ходят в web по имени `web` (оба
  web-контейнера, e2e: доходит, пока один не слушает или остановлен). Отчёты о падении (A-10) — общий том `crash`
  (`CRASH_DIR=/data/crash`) у всех хостов: переживают пересоздание контейнера.
- **Хост гексов (WP-7, ветка `wp-7-tile-rooms`, влито в `hex-world` 15.10, не выкачено):** при `WORLD_SERVER_ID` процесс поднимает `world/tile-directory.ts`
  вместо директории Steppe: комнаты тайлов по ассайнменту W (`GET /api/world/assignment`, HMAC), heartbeat
  (`POST /api/world/heartbeat`), допуск по хэшу карты тайла; в production нужны `WORLD_SERVER_ID`, `GAME_SERVER_ID` =
  `<world>-h<N>[b]` и `GAME_HOST_PATH` = `/h<N>[b]`. Без `WEB_API_BASE_URL` (dev) — мир одного уровня (`WORLD_DEV_LEVEL`,
  по умолчанию L0) на одном хосте без расчётов. Рантаймы тайлов первого назначения строятся до `listen`
  (`world/assignment.ts`); спящая комната тикает с `SERVER.SLEEP_TICK_HZ` и ничего не пишет и не шлёт, а отказанный
  тикет её не будит. Комната тайла берёт числа книги правил (`NPC_TILE`, `EVAC`, `ENTRY`, `TILE.CYCLE_MS`), небо —
  мировое (shared `environment.ts`). Локальный прогон с живым web — `scripts/load/hex-live.mts` (`docs/OPERATIONS.md`,
  раздел «Мир из гексов»). Steppe-директория (`world/directory.ts`) живёт до WP-19 только для локальной разработки.
- **Лента в рейде (WP-14 client, ветка `wp-14-chat-client`, не влито):** `world/feed-relay.ts` берёт строки ленты из каждого
  `assignment`, отбрасывает старше 10 с по часам W и кладёт в `TickerOutbox` каждой живой комнаты (`BattleRoom.ticker`);
  они едут на ближайшем батче `ev` (`EventsMsg.ticker`) с id строки W — склеенный повтор «×2» заменяет свою строку.
  Строки самого тайла: `Supply drop incoming` — из объявления сброса в тике; `Oil pump starts in 1:00` / `Boss is awake` —
  `scheduleEventTicker(room, plan)` / `cancelEventTicker`, которые зовёт исполнитель ивентов WP-10 (контракт закреплён
  тестом «WP-10 × WP-14»), строка плана уходит один раз. Каждая строка едет со своим возрастом `a` (от события), клиент
  выбрасывает её через 10 с после события — правило HW §11.1 держится от события до экрана.
- Общий контракт: `packages/shared` (`@extract/shared`) — константы, экономика, схема, предметы, генератор карты.
- Целостность (WP-13, ветка `wp-13-integrity`, влито в `hex-world`): `sim/telemetry.ts` — счётчики выхода для A-11 (σ нажатий по `seq` клиента); `rooms/message-ring.ts` — кольцо последних кадров, при падении отчёт `CrashReport` → web `POST /api/integrity/crash` (умерший процесс оставляет файл в `CRASH_DIR`, следующий запуск отправляет).

Связи: [[Геймплей]], [[Потоки данных]]
