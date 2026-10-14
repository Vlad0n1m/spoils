# SPOILS — operations and development

The project overview, the Solana integration and the quick start are in the [README](../README.md). This file is the operator manual: architecture details, env, deploy, admin.

Мультяшный extraction-шутер с видом сверху. Одна постоянно живая карта «The Outskirts» вайпается каждые
45 минут по часам UTC (00:00, 00:45, 01:30…, 32 карты в сутки). Игрок заходит в любой момент, пока открыт вход,
лутает, дерётся с игроками и NPC и выходит через 3 минуты после своего входа или позже. Кто остался на карте
к вайпу — MIA и теряет всё, что нёс. Каждая третья карта — событие с боссом. За действия дают опыт; есть уровни
и лидерборды.

Правила игры и экономики — `docs/GAME_DESIGN.md` (по-русски). План альфы — `docs/ALPHA_PLAN.md`.

## Устройство

pnpm-монорепо:

| Папка | Что это |
|---|---|
| `packages/shared` (`@extract/shared`) | Общий контракт: константы (`WORLD`, `MATCH`), экономика (`POOL`, `XP`, `BOSS_EVENT`), типы отчётов сервер → сайт, протокол, схема состояния Colyseus. Собирается в `dist`, его читают оба приложения и `scripts/econ` |
| `apps/game-server` | Colyseus 0.16, авторитарный сервер. `src/sim` — симуляция без Colyseus (матч, NPC, пул, уборка карты). `src/world` — `WorldDirectory`: открывает карту каждого цикла (новую — за 30 с до вайпа), вайпает, пускает игроков. `src/rooms` — комната `battle`, вход только `joinById` |
| `apps/web` | Next.js 15 + drizzle/Postgres: вход, склад, снаряжение, рынок, кошелёк, пул, расчёт выходов, опыт, лидерборды, главное меню `/play`. Клиент боя — PixiJS (`src/game`) |
| `scripts/econ` | Модель экономики на 90 дней (`econ-sim.mjs`, лут v2: бюджет комнаты, регулятор M/D, рынок P2P) |
| `scripts/gen-*.mjs` | Генерация спрайтов и арта меню (gpt-image-2) |

Поток входа: `POST /api/world/join` (сайт блокирует снаряжение и подписывает билет с `matchId` и `entryId`) →
клиент `joinById(roomId, {ticket, mapHash})` → игровой сервер проверяет билет и спрашивает сайт `POST /api/raids/enter`
→ игрок на карте. Выход — `POST /api/raids/exit`, вайп — `POST /api/raids/end`, смерть босса — `POST /api/world/event`.
Все запросы сервер → сайт подписаны HMAC (`GAME_SERVER_HMAC_SECRET`). Лобби берёт статус мира из базы сайта
(`GET /api/world/status`), с игровым сервером напрямую не говорит.

## Запуск локально

Нужны Node 20+, pnpm 10, Postgres.

```bash
pnpm install
cp .env.example .env            # заполнить DATABASE_URL, SESSION_SECRET, GAME_SERVER_HMAC_SECRET и др.
createdb extract
pnpm db:push                    # новая база: схема целиком
# существующая база до World v6: сначала миграция, потом push
#   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/002_world_v6.sql && pnpm db:push
pnpm dev                        # shared в watch, сайт на :3001, игровой сервер
```

Без `WEB_API_BASE_URL` / `GAME_SERVER_HMAC_SECRET` вне production игровой сервер пускает всех с бесплатным набором
и ничего не рассчитывает — удобно для проверки боя без сайта.

Переменные World v6 (кроме тех, что в `.env.example`):

| Переменная | Где | Зачем |
|---|---|---|
| `GAME_SERVER_ID` | игровой сервер | Обязательна в production (без неё сервер не стартует). Стабильный id деплоя: после перезапуска сайт сразу возвращает вещи из карт старого процесса |
| `WORLD_SEED_SECRET` | игровой сервер | Необязательна, 32+ байта hex. Ключ расписания боссов; без неё выводится из `GAME_SERVER_HMAC_SECRET` |
| `WORLD_DEV_CLOCK_OFFSET_MS` | оба приложения | Только вне production: сдвиг часов мира, чтобы прыгнуть к закрытию входа или вайпу |

`GAME_SERVER_URL_BY_COUNTRY` должна оставаться пустой: мир один на один игровой сервер.

## Проверки

```bash
pnpm shared:build
pnpm typecheck
# тесты — по одному файлу, например:
apps/game-server/node_modules/.bin/tsx --test packages/shared/src/world.test.ts
apps/game-server/node_modules/.bin/tsx --test apps/game-server/src/sim/world.test.ts
```

Тесты сайта с базой используют `extract_test`. Бенчмарки и soak-тест (`apps/game-server/src/sim/econ`,
`sim/soak.test.ts`) тяжёлые — запускать на настольной машине, не на ноутбуке.

## On-chain

SPOILS writes its game results to Solana through its own Anchor program, `spoils_events` (`programs/`, Anchor 0.32).

| | |
|---|---|
| Program id | `8Jc6sbbLY7PoJ2wms33k9MzYmMBdidH96vX4nLFbqf9B` — [Solana Explorer (devnet)](https://explorer.solana.com/address/8Jc6sbbLY7PoJ2wms33k9MzYmMBdidH96vX4nLFbqf9B?cluster=devnet) |
| Config PDA (seed `config`) | `4K8fSU19yNccXzNuUBPWyx6EXdnBrJgndnfjt3rfcgjY` |
| Record signer (server authority) | `AHgxhkN5Qu9T9nuV5yBaSU2oR6Xk7XA1QkrYRcUiPgNN` |
| Deploy key (payer, upgrade authority) | `CeJN65LnHmCn6wZ9xPcFsLWenLjkjpUKoZ7LTKiE8cah` |
| Status (2026-10-05) | Deployed and initialized on devnet; the live server records every settled map, boss kill and rare extract |

What is recorded. Each record is one instruction that checks the signer, bumps a counter in the Config and emits an
event into the transaction log. No account is created per event, so there is no rent, only the transaction fee:

| Instruction | When | Data on chain |
|---|---|---|
| `record_match` | a world map (one shard of a 45-minute cycle) is settled by `raids/end` | `cycle_id`, `shard`, `match_hash` = sha256 of the canonical end report (keys sorted), `humans`, `mia` |
| `record_boss_kill` | the event boss dies (`world/event`) | `cycle_id`, `boss_kind` (index in `BOSS_KINDS`), `killer_hash` |
| `record_rare_extract` | a registered raider brings out an epic or legendary unique they did not bring in, or epic+ junk (one per item type per exit) | `cycle_id`, `item_def_hash` = sha256(def id), `rarity`, `owner_hash` |

Only live world shards are recorded (no demo shards, no guests' finds). Admin instructions: `initialize` (only the
upgrade authority, so nobody can claim the Config after the deploy) and `set_authority` (the current signer or the
upgrade authority).

Why players never pay: the server authority is the only signer and the fee payer of every record. Players do not
need a wallet for it and never see a transaction. Privacy: no account ids, nicknames or emails go on chain.
`owner_hash` = sha256(`CHAIN_HASH_SALT` + `":user:"` + userId); `killer_hash` = sha256(`CHAIN_HASH_SALT` +
`":boss_kill:user:"` + userId), or `":boss_kill:guest:"` + nickname for a guest killer, and 32 zero bytes when no raider
killed the boss. The two hashes of one player differ on purpose: the lobby names every boss killer, and a shared hash
would tie that nickname to the player's rare extracts. A boss kill counts for a registered player only when the game
server reports their user id and they hold a registered entry in that very shard (a guest cannot borrow a registered
nickname). The salt stays on the server, so a hash cannot be tested against a known id.

How it flows: settlement inserts a row into `chain_events` inside its own database transaction, in a savepoint, so a
failure there never breaks a raid. The `cron` service calls `/api/cron/chain-events` every minute (Bearer `CRON_SECRET`).
Each call first checks that the program is deployed, the Config names this signer and the signer can pay a batch of
fees on top of its rent-exempt minimum (0.00089 SOL), then sends up to 10 due events signed with
`CHAIN_AUTHORITY_SECRET` and waits for confirmation. A dead RPC, a lagging node, a missing key or any of those checks
failing only leaves events queued; send errors back off from 30 s, doubling up to 30 min. If the cluster still refuses
the fee payer, the event goes back uncounted and the pass stops. Only a program rejection counts toward failing an
event: the fifth one marks it failed (/economy shows "not recorded"), and
`DATABASE_URL=… apps/game-server/node_modules/.bin/tsx programs/scripts/chain-admin.ts requeue-failed [id …]` puts failed
events back (in Docker: `update chain_events set status='queued', attempts=0, rejections=0, next_at=now() where
status='failed';` in psql). The signature is stored before sending, so a retry checks whether the earlier transaction
landed instead of recording the event twice. The signer key is read only from `CHAIN_AUTHORITY_SECRET`, in dev too:
there is no key-file fallback, so a dev machine never signs with the production key by itself. Code: `apps/web/src/lib/chain`, table `chain_events` (migration
`apps/web/migrations/004_chain_events.sql` for an existing database). Env names: `.env.example`, block "On-chain game
results".

```bash
cd programs
nice -n 10 env CARGO_BUILD_JOBS=4 anchor build   # target/deploy/spoils_events.so + target/idl (copy to programs/idl/)
cargo test -p spoils-events                       # Rust unit tests
scripts/deploy-devnet.sh                          # deploy + init + fund the signer + 3 sample events + status
cd .. && apps/game-server/node_modules/.bin/tsx programs/scripts/chain-admin.ts status
apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/chain/queue.test.ts   # one file at a time
```

Keypairs live in `programs/.keys/` (gitignored: `deploy.json`, `authority.json`, `program.json`); the build output
`programs/target/` is ignored too. Every command passes an explicit devnet URL and keypair, because the machine's
global Solana CLI config may point at mainnet.

Что сделать Владу:

1. В `.env` сервера: `CHAIN_AUTHORITY_SECRET` (содержимое `programs/.keys/authority.json`) и `CHAIN_HASH_SALT`
   (например, `openssl rand -hex 32`; не менять после запуска). На существующей базе применить `004_chain_events.sql`.
2. Сохранить `programs/.keys/` в менеджере паролей и офлайн-бэкапе: без `deploy.json` программу не обновить.

## On-chain items (сняты лутом v2)

Вывод предметов в кошелёк (Core-ассеты на devnet), рынок за SOL `spoils_market`, возврат в игру и стартовый набор за SOL
убраны в WP-3 (лут v2, `docs/HEX_WORLD.md` §10.3): страница `/onchain`, маршруты `/api/onchain/*`, `lib/onchain/*` кроме
`sol.ts`. Миграция 033 переводит оставшиеся `onchain`-вещи в `destroyed` (`v2_devnet_closed`; это devnet-ассеты без
стоимости). Программа `programs/spoils-market` и таблица `onchain_ops` остаются как история. Рынок игроков — только P2P
за SPOILS (`lib/p2p/market.ts`). Код Core-минта переехал в `apps/web/src/lib/prizes/nft.ts` (NFT призов сезона,
`GUILD_SEASON_RULES.md` §7.5); скрипт оператора теперь только для коллекции призов:

```bash
T=apps/game-server/node_modules/.bin/tsx
$T programs/scripts/onchain-admin.ts balance                                  # баланс authority (платит минты)
$T programs/scripts/onchain-admin.ts create-collection https://<домен>/<json> [имя]   # коллекция призов (devnet по умолчанию)
$T --test apps/web/src/lib/prizes/nft.test.ts
```

Переменные `ONCHAIN_*` и `MARKET_FEE_BPS` / `MARKET_VISIBLE_DELAY_MS` больше не читаются (убраны из `.env.example`).

## Deploy

### Single VPS with docker compose

`docker-compose.yml` runs everything on one host:

| Service | What it does |
|---|---|
| `postgres` | Postgres 16, data in the `extract_postgres_data` volume, not published to the host |
| `migrate` | One-shot `drizzle-kit push` of the schema, then exits |
| `web` | Next.js standalone server on `127.0.0.1:3000`. Before `server.js` it runs `deploy/web-preflight.mjs`: in production it refuses to start without `CRON_SECRET` (16+ chars), `DATABASE_URL`, `SESSION_SECRET` or `GAME_SERVER_HMAC_SECRET` |
| `game-server` | Colyseus on `127.0.0.1:2567`, one always-live world. Refuses to boot in production without `GAME_SERVER_ID`, `WEB_API_BASE_URL` or `GAME_SERVER_HMAC_SECRET` |
| `cron` | `deploy/cron/scheduler.mjs` (plain Node, no deps) calls the web cron routes with `Authorization: Bearer $CRON_SECRET`, like Vercel Cron does: `void-raids` every 5 min (and once at start), `watch-deposits` every 10 min (a no-op while deposits are disabled), `economy-daily` at 00:05 UTC, `chain-events` every minute, `replays-retention` at 03:30 UTC (unpinned admin replays older than 60 days; the oldest unpinned ones when the replay disk passes 85 % — WP-13), `integrity` at 03:00 UTC (anti-abuse detectors and the account graph, flags only; WP-13), `integrity-roots` every hour (funding roots of linked wallets; WP-13), `invariants` at 02:40 UTC (read-only nightly invariant check), `retry-grants` every 10 min (re-runs the grants of SPOILS payments that are paid but not granted; idempotent), `spoils-price` every minute (SPOILS price samples for the intent price guard; loot v2, WP-3). Schedule: `deploy/cron/schedule.json` |

```bash
cp .env.example .env        # fill it: see the list below; never commit it
docker compose config -q    # validate
docker compose up -d --build
docker compose logs -f web game-server cron
```

- TLS and the public entry: `deploy/nginx/spoils.conf` (`SPOILS_DOMAIN` → web, `game.SPOILS_DOMAIN` → game server
  WebSocket). Build the web with `NEXT_PUBLIC_GAME_SERVER_URL=wss://game.SPOILS_DOMAIN`: `NEXT_PUBLIC_*` values are baked
  in at build time, so rebuild the `web` image after changing them. Install `deploy/nginx/catch-all.conf` once per host
  (unknown Host names never reach the web) and set `SIWS_ALLOWED_HOSTS=SPOILS_DOMAIN` (wallet linking signs in to that
  domain only; unset, it works on localhost only).
- An existing database from before World v6: apply `apps/web/migrations/002_world_v6.sql` (idempotent) first, then the
  `migrate` service pushes the rest.
- An existing database outside docker (staging, production): apply every migration newer than the database, in order,
  BEFORE the new web build goes live. All are idempotent (safe to re-run):

  ```bash
  for f in 005_friends_party 006_admin_role 007_replays 008_quests 009_replay_gen_version; do
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "apps/web/migrations/$f.sql"
  done
  ```

  006 and 008 add `users` columns (`role`; `title`, `name_color`, `badge_frame`) that every query reading whole `users`
  rows selects (login, `/api/me`, stash): without them those routes answer 500. Without 007 every replay chunk from the
  game server is refused with a 500 (the game server keeps 10 minutes of chunks, then drops them); 009 adds
  `replays.gen_version`. 014 (`016_alpha_loot.sql`) adds the `alpha` item origin: without it every extract of an
  alpha-loot find fails with a 500 until the server's retries give up. `018_seeker.sql` adds the Seeker perk tables
  (`seeker_checks`, `seeker_claims`) and the `seeker` source of `pass_unlocks`: the party poll and the leaderboard
  badges read `seeker_checks`, so without it `/api/party` and `/api/quests/badges` answer 500.
- Лут v2 (WP-3) убрал слой alpha loot и переменную `ALPHA_LOOT`: торгуемое создаёт только бюджет комнаты
  (`apps/game-server/src/sim/mint.ts`), `packages/shared/src/alpha-loot.ts` — броски находок для него. Старая
  `ALPHA_LOOT` в env сервера ни на что не влияет; её можно убрать.
- Ship the web, the iDos shell (`deploy/idos-shell`, it bundles the same client) and the game server together. The
  map generator is at `MAP_GEN_VERSION` 5 (map v3, 20 blocks, mapHash `b069fc24`): while any one of them still runs
  the old map every join from it is refused with `map_mismatch`. The web goes live first or at the same
  time: the game server records replays in format 2 (Weapons v2 weapon codes), which an older web refuses, and the new
  client needs the new server for grenades (`C2S.THROW`, sound kinds 14 and 15).
- Game server env: `REPLAY_RECORD=0` turns the admin replay recording off (on by default whenever `WEB_API_BASE_URL` is
  set). The game server does not read `.env` in compose: it gets an explicit list of variables (`environment:` in
  `docker-compose.yml`, interpolated from `.env`), so a new game-server variable must be added there. It is not on the
  `db` network and never sees the wallet keys, `SESSION_SECRET`, `CRON_SECRET` or the database password.
- Secrets (docs/SECURITY_AUDIT.md, Russian): `chmod 600 .env`; set `POSTGRES_PASSWORD` (unset → `postgres`, the
  preflight warns); `SESSION_SECRET` of 32+ characters (`openssl rand -hex 32`; production refuses a shorter one);
  `NEXT_PUBLIC_WALLET_DEV_TOPUP=0` (production refuses it unless `WALLET_DEV_TOPUP_PRODUCTION=1` on a devnet demo).
  Behind a CDN, enable the `set_real_ip_from` block of the nginx sample, or every player shares one auth throttle bucket.
- Routes added since World v6 (all JSON):

  | Route | Who |
  |---|---|
  | `GET /api/friends`, `POST /api/friends/{request,accept,decline,cancel,remove}` | registered players |
  | `GET /api/party` (menu poll + presence), `POST /api/party/{invite,uninvite,accept,decline,leave,kick,disband,lead,follow}` | registered players |
  | `GET /api/quests`, `POST /api/quests/reroll`, `POST /api/quests/equip` | registered players |
  | `GET /api/quests/badges?n=…` | public, cached 30 s |
  | `POST /api/admin/replays/ingest` | the game server (HMAC) |
  | `GET /api/admin/replays`, `GET /api/admin/replays/:matchId`, `GET /api/admin/replays/:matchId/chunks?from&to`, `/api/admin/**` | admins only (404 otherwise) |
  | `GET /api/cron/replays-retention` | cron (Bearer `CRON_SECRET`), daily 03:30 UTC |
  | `GET /api/cron/invariants` | cron (Bearer `CRON_SECRET`), daily 02:40 UTC |
  | `GET /api/cron/retry-grants` | cron (Bearer `CRON_SECRET`), every 10 min |
  | `GET /api/cron/spoils-price` | cron (Bearer `CRON_SECRET`), every minute (loot v2: the intent price guard's samples) |
  | `POST /api/trader/repair`, `GET`/`POST /api/trader/cosmetic` | registered players (loot v2: repair for CR, CR cosmetics) |
  | `GET /api/cron/integrity` | cron (Bearer `CRON_SECRET`), daily 03:00 UTC, up to 120 s (WP-13) |
  | `POST /api/integrity/device`, `POST /api/account/{logout-all,reauth,payout-dest}`, `GET /api/account/payout-dest`, `GET/POST /api/account/sanctions` | registered players (WP-13) |
  | `GET /api/admin/integrity[/flags,links,dossier,sanctions,payouts]`, `POST /api/admin/integrity/{flags,sanctions,sessions,replays,run}` | admins read; writes only `INTEGRITY_WRITERS` (WP-13) |
- Order: the web first, then the game server. Restart the game server right after a wipe (a minute past 00:00,
  00:45, 01:30… UTC): a restart in the middle of a map voids it, gear goes back to its owners, and the server opens
  a fresh copy of the current map.
- Without docker: `pnpm build`, export the `.env` values, run the web with `NODE_ENV=production node deploy/web-preflight.mjs && pnpm --filter web start`,
  the game server with `pnpm --filter game-server start`, and call the cron routes from the host crontab with the same
  Bearer header (see `deploy/cron/schedule.json`). On Vercel the crons come from `apps/web/vercel.json` and Vercel sets
  `CRON_SECRET` itself.

### Единый билд (iDos Games)

С 09.10 одна сборка для spoils.gg, Android и iDos (`docs/IDOS_EDITION.md` §0). Отдельного стека
`spoils-idos` больше не нужно: оболочка iDos ходит в основной web и основной game server.

**Env основного web** (`.env` на VPS, читается в рантайме, после правки `docker compose up -d web`):

- `IDOS_TITLE_IDS=8YECHSD4 8YECHSD4-DEV` — CORS + Bearer для оболочек, `/api/idos/*`, frame-ancestors.
- `IDOS_API_BASE_URL` — только если не `https://api.idosgames.com`.
- `IDOS_FRAME_ANCESTORS` — не задавать (по умолчанию idosgames.com, www и оболочки тайтлов).

**Оболочка.** `cd deploy/idos-shell && npm ci && npm run build:zip` → `deploy/idos-shell/build.zip`
(по умолчанию `https://spoils.gg`, `wss://game.spoils.gg`). Перед заливкой: в `Blockchain.IframeConnectHosts`
тайтла добавить `spoils.gg` и `game.spoils.gg` (старые хосты оставить до конца перехода). Заливка:
`begin_build_upload` → `curl -T build.zip "<upload_url>"` → `finish_build_upload` (сначала тестовая
ссылка, потом `deploy=true`).

**Миграция 020** (связка аккаунтов): `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/020_account_link.sql`
(идемпотентна). В compose сервис `migrate` делает `db:push:ci` и сам создаст таблицу `account_link_codes`
и колонку `users.merged_into` из схемы; SQL — для ручного применения и проверки.

**Перенос эвакуации гостя (миграция 024, Влад 11.10).** Гость при регистрации получает в новый аккаунт
свою последнюю эвакуацию за 24 ч: находки, патроны и аптечки, CR за хлам и XP, как если бы он играл с аккаунта.
Только в аккаунт, зарегистрированный из этого гостя (`users.guest_origin`): один раз на гостя и один раз на аккаунт;
вход в существующий аккаунт (пароль или код связки) ничего не переносит. Смерть и MIA не переносятся; FREE-кит в
отчёт эвакуации не попадает; пушка и рюкзак первого рейда приходят привязанными. Код:
`apps/web/src/lib/inventory/raids.ts` `carryGuestExtract`, вызов только из `/api/auth/register`
(`lib/account/guest-carry.ts`, ошибка переноса только пишется в лог, регистрацию не ломает). Строка `raid_exits`
переходит к аккаунту (`carried_from` = id гостя, `carried_at`), вещи — в журнале с причиной `guest_carry`,
CR — `autosell` с ref `exit:<entryId>`; `users.guest_origin` = гость, из которого сделан аккаунт.
Применить: `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/024_guest_carry.sql` (идемпотентна;
`db:push:ci` в compose создаст колонки из схемы сам). Проверка: `select count(*) from raid_exits where carried_from is not null`.

**Переезд игроков iDos-БД → main** (≈43 аккаунта; `apps/web/scripts/migrate-idos-db.ts`):

1. Дампы обеих БД (до всего остального):
   ```bash
   docker compose exec -T postgres pg_dump -U postgres -Fc extract > ~/backup/main-$(date +%F-%H%M).dump
   docker compose -p spoils-idos exec -T postgres pg_dump -U postgres -Fc extract > ~/backup/idos-$(date +%F-%H%M).dump
   ```
2. Залить дамп iDos во временную БД рядом с main (postgres наружу не открыт, так проще):
   ```bash
   docker compose exec -T postgres createdb -U postgres idos_src
   docker compose exec -T postgres pg_restore -U postgres -d idos_src --no-owner < ~/backup/idos-<…>.dump
   ```
3. Dry-run из одноразового контейнера в сети `db` основного стека (репо смонтирован, секреты из `.env`
   не печатаются; `MASTER_SEED_HEX` — **основной**, адреса депозитов выводятся заново):
   ```bash
   docker run --rm --network extract_db --env-file .env -v "$PWD":/repo -w /repo node:22 sh -c '
     corepack enable && pnpm install --frozen-lockfile && pnpm shared:build &&
     SOURCE_DATABASE_URL=postgres://postgres:$POSTGRES_PASSWORD@postgres:5432/idos_src \
     DATABASE_URL=postgres://postgres:$POSTGRES_PASSWORD@postgres:5432/extract \
     apps/game-server/node_modules/.bin/tsx apps/web/scripts/migrate-idos-db.ts --dry-run'
   ```
   Проверить сводку: сколько игроков, переименованные ники, пропущенные (уже есть в main → слить
   вручную кодом связки), вещи из рейда, отброшенное.
4. Тот же запуск без `--dry-run`. Повторный запуск ничего не импортирует. Затем `/admin/invariants`
   (или cron `invariants`) — все проверки зелёные.
5. nginx: `deploy/nginx/spoils-idos-redirect.conf` вместо `spoils-idos.conf` — `idos.spoils.gg` страницы
   → 301 на `spoils.gg`, `/api/` → основной web (:3000), `game-idos.spoils.gg` → основной game server
   (:2567), чтобы старые сборки оболочки работали до заливки новой. `nginx -t && systemctl reload nginx`.
6. Остановить старый стек (том с БД не удалять, пока не прошла неделя):
   `docker compose -p spoils-idos --env-file .env.idos.local -f docker-compose.yml -f deploy/idos.compose.yml down`
7. `docker compose exec -T postgres dropdb -U postgres idos_src` после проверки.

Сессии iDos-стека не переносятся: игрок просто заходит заново (оболочка сама шлёт `/api/idos/session`).
`deploy/idos.compose.yml` и `deploy/nginx/spoils-idos.conf` оставлены только для отката.

### Предсезон: исправления очков сезона (WP-1, миграция 032)
Правила — `docs/GUILD_SEASON_RULES.md` (P-1, P-2, P-6, P-7, P-8, P-13, P-15, §1), код — `apps/web/src/lib/season/points.ts`,
`packages/shared/src/season.ts`. Выкатка — только web; оболочка iDos и game server не меняются.
1. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/032_preseason.sql`
   (только расширяющая и идемпотентная, `lock_timeout 2s`). Добавляет `raid_entries.guild_id` и проставляет его активным
   входам по гильдии, в которой игрок состоял уже на входе (членство началось не позже входа), — рейды на карте в момент
   выкатки не теряют очки. Заполняет только пустые снимки, записанное не меняет; очки и недели не трогает. Второй
   транзакцией — индексы `pvp_kills_victim_idx` и `season_points_verified_day_idx` (подсчёты P-7 и P-8 на выходе;
   таблицы пока маленькие, миллисекунды). Повторный запуск в любой момент ничего не портит. Затем `migrate` без
   `--force` — пустой diff по `raid_entries`, `pvp_kills`, `season_points`. Входы, которые старый web примет после 032,
   новый web на выходе отнесёт к гильдии по тегу из сохранённого ответа входа (то же правило) — их очки не ждут шага 3.
2. Деплой web сразу после 032. Cron `retry-grants` (каждые 10 мин) — в `deploy/cron/schedule.json` и
   `apps/web/vercel.json`; сервис `cron` читает расписание только при старте: `docker compose restart cron`.
3. **Перенос очков в `s0`** — не миграция, а скрипт, после деплоя:
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -v season=s1 -f apps/web/scripts/preseason-sweep.sql` (`season` =
   `SPOILS_SEASON_ID`). Он (а) ещё раз проставляет снимок гильдии входам, которые старый web принял между шагами 1 и 2
   (отдельной транзакцией, до блокировки таблиц очков: иначе выход такого входа мог взаимно заблокироваться со скриптом);
   (б) переносит в `s0` очки, записанные под id S1 до WP-1 и старым web во время деплоя, — только строки с id меньше
   самой новой строки `s0` (новый web пишет `s0` только при включённом предсезоне, а S1 — только после выключения, так что
   строка S1 всегда новее последней `s0`); (в) пересчитывает недельные строки обоих id из журнала. Ref бонуса verified не
   меняется: web сам не даёт второй бонус за день, если сегодняшний уже выдан под id S1. Пока нет ни одной строки `s0`,
   переносить нечего — запустить, когда на доске появились новые очки (минуты после деплоя), и ещё раз перед
   `SPOILS_PRESEASON=0`. Запускать можно сколько угодно раз, в том числе после запуска S1: строки S1 он не трогает.
   Сколько ещё ждёт переноса: `select count(*) from season_points where season_id = 's1' and id < (select max(id) from
   season_points where season_id = 's0')` (id из `SPOILS_SEASON_ID`) — после скрипта 0. Таблицы очков блокируются от
   записи на миллисекунды скрипта (выходы ждут); при `lock_timeout` — просто повторить.
4. Env `SPOILS_PRESEASON` (только имя, есть в `.env.example`; по умолчанию включён): плашка предсезона на `/season`, во
   вкладке Season, у покупки пропуска и в тизере на главной; очки пишутся и считаются под `season_id = 's0'`, пропуск и
   фонд — под `SPOILS_SEASON_ID`.
5. Проверка: новый вход в рейд пишет `raid_entries.guild_id`; новые строки `season_points` — с `season_id = 's0'`, строки
   PvP — по одной на убийство (`ref_id = kill:<pvp_kills.id>`, `at` — время убийства); после шага 3 доска на `/season` та
   же, что до выкатки; места уникальны при равных очках; недельного лимита 2 500 больше нет — сверх 8 000 очков в неделю
   гильдии идёт 30 % (излом P-13, решение 39 плана).
6. **День запуска мира из гексов (сброс очков, обещанный плашкой):** скрипт из п. 3 (переносит последние строки старого
   web, если были), затем `SPOILS_PRESEASON=0` в env web → рестарт web. Доска S1 начинается с нуля (очки пишутся под
   `SPOILS_SEASON_ID`), строки `s0` остаются в журнале, пропуска действуют в S1. Лучше в 00:00 UTC: бонус verified этого
   дня под `s0` не мешает бонусу под `s1`, но в один день дал бы оба. После WP-11 это делает строка `seasons` (env больше
   не нужен).
7. **Откат web на образ до WP-1 (после 032).** Миграцию не откатывать: колонка `raid_entries.guild_id` nullable, старый
   web её не читает и не пишет. Пока работает старый web: доска на `/season` и во вкладке Season показывает только очки,
   набранные после отката (он читает `s1`, а очки предсезона лежат под `s0`), новые очки он пишет под `s1` по правилам v0
   (с лимитом 2 500). Очки не теряются. При возврате на WP-1 — скрипт из п. 3 (снимки входам старого web, перенос его строк
   в `s0` после первых новых строк `s0`, пересчёт недель). Если откатывали уже после `SPOILS_PRESEASON=0`, скрипт тоже
   безопасен: строки старого web тогда новее последней `s0` и остаются в S1.

### Лут v2 на Steppe (WP-3, миграция 033)
Правила — `docs/HEX_WORLD.md` §10, книга — `packages/shared/src/tile-loot.ts` (`STEPPE_BUDGET`, `BUDGET`, `ITEM_SINKS`,
`REGULATOR`, `SHOP_GUARD`), код — `apps/game-server/src/sim/mint.ts` (бюджет комнаты), `apps/web/src/lib/inventory/raids.ts`
(находки и уничтожение), `apps/web/src/lib/economy/daily.ts` (регулятор) и `lib/economy/changes.ts` (публичный журнал
«Economy changes»), `apps/web/src/lib/spoils-pay/{price-guard,dbc-price,spot-price}.ts` (защита курса).
Выкатка — web, затем game server; оболочка iDos не меняется. Ремонт, CR-косметика (титулы, спреи, баннеры ленты) и
`backpack_4` уже в клиенте этой ветки: на spoils.gg они появятся с выкаткой web, в iDos — со сборкой №1 (что видит
старая оболочка — п. 6).
1. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/033_loot_v2.sql`. Первая
   команда — `alter type item_origin add value 'mint'` (вне транзакции); дальше три транзакции с `lock_timeout 2s`:
   колонки и таблицы (`items.found_*`, `mint_class`, `scored_at`, `clean`, `raids.legendary_token`, `users.spray`,
   `users.kill_banner`, `spoils_price_samples`, `economy_param_log`, источник `cr` у `pass_unlocks`, строки
   `mint_mult_t1..t4 = 1`), индексы,
   закрытие старой экономики: CR-лоты игроков → `cancelled`, вещь продавцу (`v2_market_closed`); лоты казны и все
   `lost_pool` / `treasury` → `destroyed` (`v2_pool_closed`); `onchain` → `destroyed` (`v2_devnet_closed`); находки
   ALPHA LOOT (`origin = 'alpha'`) и вещи Raider kit, купленные до 033 (по выдаче магазина: `item_events` 'grant' с
   ref `store:<интент>` интента `raider_kit.*`), → bound (`v2_alpha_bound` / `v2_kit_bound`; P2P-лот без оплаты
   снимается первым, лот, который держит платёж, остаётся — повторный запуск привяжет вещь потом). Счётчики — в `NOTICE`; список — журнал:
   `select reason, count(*) from item_events where ref_id = 'migration-033' or reason in ('v2_market_closed', 'p2p_cancel') group by 1;`.
   Повторный запуск ничего не двигает. Затем `migrate` без `--force` — пустой diff по `items`, `raids`, новым таблицам.
2. **Деплой web**, потом **game server через минуту после вайпа** (00:00, 00:45, 01:30… UTC). Старый game server с новым
   web совместим (вход отвечает `pool: []`, `bossFill: []`; `alphaFound` создаётся bound, `expiredToPool` уничтожается),
   новый game server со старым web — нет (старый web не создаёт находки `finds`). Откат: сначала game server, потом web;
   миграцию не откатывать (колонки nullable, закрытые состояния старый web не пишет заново).
3. **Cron `spoils-price` каждую минуту** — в `deploy/cron/schedule.json` и `apps/web/vercel.json`; сервис `cron` читает
   расписание при старте: `docker compose restart cron`. Без 20 образцов за 30 минут интенты в долларах (магазин,
   пропуск, гильдия) не создаются («Token price is moving — try again in a few minutes»): первые покупки — через полчаса
   после старта крона. Env `SPOILS_PRICE_GUARD=0` (только имя) отключает защиту — только для dev без крона.
   Источник цены (HW §10.14): `sqrtPrice` пула Meteora DBC SPOILS (`getAccountInfo` через `SOLANA_MAINNET_RPC_URL`,
   пул — `SPOILS_DBC_POOL`, по умолчанию `2cbSjd…J7J`; курс SOL/USD — Jupiter), при сбое RPC или после миграции кривой —
   Jupiter. Тот же источник у живого спота маршрутов (магазин, пропуск, гильдия). Проверка:
   `select source, count(*) from spoils_price_samples where at > now() - interval '1 hour' group by 1;` → почти всё `dbc`.
   Ответ крона: `{"ok": true, "sampled": true, "usd": …, "source": "dbc"}`.
4. Проверка: `select count(*) from items where state in ('lost_pool', 'treasury', 'onchain')` → 0; новые находки —
   `origin = 'mint'` с `found_by`, `found_tier = 2`, `found_world = 'steppe'`; легендарок (`match_results.payload->'mint'->>'legendary'`
   комнат, открытых за UTC-сутки одним сервером, `raids.server_id`) не больше 12 — токенов за сутки может быть больше:
   комната без легендарки свой возвращает (HW §10.17); `match_results.payload->'mint'` у закрытых комнат; инварианты `mint_conservation`, `closed_states`
   зелёные; `select * from economy_param_log order by at desc limit 10` после первого `economy-daily` — те же шаги
   публично на `/season` и `/economy` (блок «Economy changes») и в `GET /api/economy/changes`.
5. Удалены: торгуемый стартовый набор за SOL (`/api/stash/starter`), CR-рынок (`/api/market/*`, NPC-лоты), рынок за SOL
   (`/api/onchain/*`, `/onchain`), ящики iDos (`/api/idos/shop*`), снаряжение у торговца за CR (`/api/trader/bound`),
   засев пула (`scripts/seed-economy.ts`). Магазин SPOILS и P2P-рынок остаются.
6. **Старая оболочка iDos до сборки №1.** Она собрана со старым клиентом: вкладка Traders показывает список «Bound gear» из
   своего бандла, вкладка Market — CR-лоты, магазин — ящики. Эти пути (`/api/trader/bound`, `/api/market/*`,
   `/api/idos/shop`, `/api/idos/shop/buy`, `/api/stash/starter`, `/api/onchain/*`) оставлены заглушками: GET и POST
   отвечают `410 {"error": "gone", "message": …}`, и старый клиент показывает текст ошибки на клике (например, «Gear is
   no longer sold for CR. The trader keeps ammo and meds; gear comes from raids and the Market.») вместо пустого 404.
   Код — `apps/web/src/lib/lobby/legacy-gone.ts`. Удалить заглушки вместе со сборкой №1 (новая оболочка их не зовёт).
   Там же `LEGACY_MARKET_COMPAT`: `market.listingFeeCr` (нули) в ответе `/api/stash` — старый диалог выставления CR-лота
   читает его при отрисовке и без поля падает; убрать вместе с заглушками.
   Проверка после деплоя: `curl -si -X POST https://spoils.gg/api/trader/bound | head -1` → `HTTP/2 410`.
7. **`backpack_4` и сборка №1.** Game server создаёт `backpack_4` «Expedition pack» (20 слотов, только T4: зона Radar и
   сумка Commander) лишь при env `LOOT_SHELL_BUILD=1` (только имя; по умолчанию 0 — вместо него `backpack_3` на тех же
   бросках). Ставить 1, когда сборка №1 залита и включена: старая оболочка не знает этот предмет и слоты `b16`–`b19`.
8. **Новость о луте.** Пост `2026-10-14-loot-update` в `apps/web/src/content/news.ts` (первый в списке, от него зависит
   точка News): перед выкаткой web поменять `id` и `date` на день выкатки, если это не 14.10.
9. **Лимит открытых интентов в часы скачков (сумма Влада).** По умолчанию лимита нет. Включить:
   `insert into economy_params (key, value) values ('intent_jump_cap_cents', '<центы>') on conflict (key) do update set value = excluded.value, updated_at = now();`
   и строка в публичный журнал, как у аварийного `mint_mult` (блок «Economy changes» покажет её как «Purchase cap after
   a price jump» в долларах):
   `insert into economy_param_log (key, from_value, to_value, reason) values ('intent_jump_cap_cents', '<было>', '<центы>', 'manual');`
   Выключить — значение 0. Действует только в час после скачка цены (HW §10.14).
10. **Проверка дрейфа схемы** до выкатки: `scripts/db/schema-drift.sh --base <ветка до WP-3>` (локальная Postgres, своя
   временная база) → `OK: no drift`; печатает лишние операторы `drizzle-kit push` и выходит с 1, если SQL 033 и
   `schema.ts` расходятся.

### Целостность и анти-абуз (WP-13, миграция 039)
Правила — `docs/GUILD_SEASON_RULES.md` §8 (что сделано — §8.11), `docs/HEX_WORLD.md` §13; числа — `INTEGRITY` в
`packages/shared/src/integrity-rules.ts`; код — `apps/web/src/lib/integrity/`, game server `sim/telemetry.ts`,
`rooms/message-ring.ts`. Совместимый релиз (схема Colyseus и протокол не меняются; `PlayerExitReport.telemetry` —
необязательное поле: старый game server его не шлёт, новый web без него работает).
1. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/039_integrity.sql` — только
   расширяющая и идемпотентная (`lock_timeout 2s`): новые таблицы, колонки `raid_exits.telemetry`, `users.session_epoch`
   (default 0, без перезаписи таблицы), `users.payout_dest(_at)` (CHECK добавляется `NOT VALID` и проверяется отдельным
   `VALIDATE` — без долгой блокировки `users`), у `replay_chunks.data` снят NOT NULL. Затем `migrate` без
   `--force` — пустой diff (проверено `scripts/db/schema-drift.sh` WP-3: только шум drizzle-kit по bigint-дефолтам).
2. Деплой web, затем game server (через минуту после вайпа, как обычно): с новым сервером в выходах появляется телеметрия,
   а чанки реплеев без людей на карте больше не отправляются.
3. **Env web (только имена; значения — в `.env`, не в репозитории):**
   - `INTEGRITY_WRITERS` — id аккаунтов с правом записи в `/admin/integrity` (через запятую; GS §8.6 — аккаунт Влада).
     Без него админка целостности только читает.
   - `INTEGRITY_HASH_SECRET` (≥ 32 символов, `openssl rand -hex 32`) — включает отметки сети и устройства. **Задавать
     только после того, как задеплоена страница `/privacy` этой ветки** (GS §7.6, план §3). Без секрета отметок нет, граф
     строится на кошельках, оплатах, handoff и первом визите. Секрет не менять в сезоне: соль — id сезона, новый секрет
     обнуляет совпадения.
   - `INTEGRITY_ROOT_WHITELIST` — адреса бирж и горячих кошельков, на которых обрывается поиск корня финансирования
     (через запятую). Кандидатов показывает вкладка «Связи».
   - `REPLAY_DIR` — каталог чанков реплеев на диске; без него чанки, как раньше, в базе. В compose у сервиса `web` пока
     нет тома: перед включением добавить именованный том (напр. `replays:/data/replays`) с владельцем — пользователем
     образа web (каталог создаётся в `apps/web/Dockerfile`), иначе файлы пропадут с пересборкой контейнера (сделать с
     WP-17 или вручную; в этом пакете compose не менялся — фрагмент ниже). Старые чанки в базе читаются и дальше, удаляются ретенцией. `REPLAY_DISK_BUDGET_GB` — бюджет диска
     реплеев: тревога на 70 %, с 85 % удаляются самые старые незакреплённые (закреплённые — никогда; каждое удаление —
     строка `admin_audit` и строка алерта). **Аварийное удаление работает только с бюджетом.** Без него мерой служит
     заполненность всего тома `REPLAY_DIR` — только тревога «бюджет не задан», реплеи не удаляются (иначе рост базы на
     том же диске стёр бы все незакреплённые реплеи впустую). В проде бюджет задать обязательно. Размер тома — решение
     Влада по замеру WP-18 (HW §13).
   Том для `REPLAY_DIR` (WP-17 или вручную; пример для сервиса `web` в `docker-compose.yml`):
   ```yaml
   services:
     web:
       environment:
         REPLAY_DIR: /data/replays
         REPLAY_DISK_BUDGET_GB: ${REPLAY_DISK_BUDGET_GB:-}
       volumes:
         - replays:/data/replays
   volumes:
     replays: {}
   ```
   - `CRASH_DIR` (game server, необязательно) — куда умирающий процесс пишет отчёт о падении (A-10) для следующего
     запуска; по умолчанию временный каталог ОС внутри контейнера — переживает рестарт контейнера, но не его пересоздание.
     Хотите не терять отчёты при пересоздании — смонтируйте том и задайте путь.
4. Cron: `integrity` (03:00 UTC, 120 с; держит бюджет 100 с — шаг, который начался бы позже, пропускается и попадает в
   алерт) и `integrity-roots` (каждый час, 60 с: корни финансирования кошельков, до 4 параллельно, новые кошельки не
   начинаются после 40 с) добавлены в `deploy/cron/schedule.json` и `apps/web/vercel.json`; `replays-retention` теперь 60
   дней и закрепления. `docker compose restart cron`. Новый кошелёк к тому же читается сразу после привязки (`after()` в
   `POST /api/wallet/link`).
5. Проверка: `/admin/integrity` открывается (вкладки Флаги, Связи, Досье гильдии, Санкции и апелляции, Выплаты); кнопка
   «Прогнать детекторы» (у `INTEGRITY_WRITERS`) возвращает сводку — у каждого детектора `status`: `ok`, `waiting`
   (таблицы пакета ещё нет), `partial` (часть данных: нет истории членства WP-12 или `raid_entries.party_id` WP-8),
   `loader_missing` / `schema_mismatch` (таблица есть, загрузчика нет или колонки не по контракту — приходит алерт);
   `select count(*) from integrity_flags`; после часа — `select status, count(*) from wallet_roots group by 1` и `left` в
   ответе `integrity-roots`. В лобби у зарегистрированного игрока: меню ☰ → **Account & payouts** (адрес выплаты с датой
   T−14, санкции с Appeal, Log out everywhere); тестовая санкция показывает уведомление, смена адреса выплаты после T−14 —
   уведомление «Your payout address changed» на каждом устройстве аккаунта.
   Падение game server: в логе `[crash-ring]`, у последнего отправителя не-ввода — флаг A-10 `crash_after_msg`
   (`POST /api/integrity/crash`, подпись `GAME_SERVER_HMAC_SECRET`; отчёт умершего процесса уходит при следующем запуске).
6. **Оболочка iDos:** сервер совместим с уже выпущенной (`deploy/idos-shell`): устаревший токен после Log out
   everywhere или сброса админом, и «откройте игру из iDos» для повторного подтверждения обрабатываются ответом
   `POST /api/idos/session` с новым токеном. Окна этого пакета (Account & payouts, уведомление о санкции, «Confirm it's
   you») приходят в iDos только с новой сборкой оболочки; она же сохраняет токен из `/api/account/reauth`,
   `/api/account/logout-all`, `/api/wallet/link` и `/api/idos/session` (`src/api.ts`). Сборку и загрузку делает Влад
   (квота сборок iDos, ~250 МБ на все версии; прошлая сборка — `build.zip` ≈ 13 МБ), не этот пакет: `cd deploy/idos-shell
   && npm ci && npm run build:zip`, затем загрузка тестовой версии, проверка окон и токенов, переключение.
7. Откат web на образ до WP-13: миграцию не откатывать (всё новое nullable или с дефолтом). Старый web не пишет
   `REPLAY_DIR`-чанки и не читает их: реплеи, записанные на диск, в старой админке откроются без данных.

### База гильдии и членство (WP-12, миграция 038)
Правила — `docs/GUILD_SEASON_RULES.md` §4–§5 (что сделано — §5.9); числа — `BASE` в `packages/shared/src/guild-base.ts`;
код — `apps/web/src/lib/guild/` (`base`, `ration`, `storage`, `members`, `holders`), game server `sim/{items,death,bag,
containers}.ts` (паёк). Совместимый релиз: схема Colyseus и протокол не меняются (паёк в рейде — бит в существующих
флагах `InvItem`).
1. **До деплоя:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/038_guild_base.sql`. Первая команда —
   `alter type item_state add value 'guild_store'` (вне транзакции); дальше таблицы базы, склада, пайков, истории
   членства, отложенных действий, удержания тегов, колонка `guild_members.recruit_since`, строки `economy_params`
   `base_cost_scale = 1` и `released_resources = null` (график фаз), затем отдельной транзакцией — база L1 каждой живой
   гильдии и открытый промежуток истории каждому участнику. Повторный запуск ничего не меняет. Затем `migrate` без
   `--force` — пустой diff (`scripts/db/schema-drift.sh --base <ветка до WP-12>` → `OK: no drift`).
2. **Порядок: game server, потом web.** Новый game server знает def `ration_*` и несёт паёк базовым def с битом; старый
   game server паёк из снаряжения пропустил бы (`skipped`), а web без нового сервера его уже выдаёт. Game server — через
   минуту после вайпа, как обычно; со старым web он совместим (пайков нет). Откат: сначала web, потом game server;
   миграцию не откатывать (всё новое — таблицы, nullable-колонка, значение перечисления).
3. **Два cron** — в `deploy/cron/schedule.json` и `apps/web/vercel.json`; `docker compose restart cron`.
   - `guild-recruit-term` (00:15 UTC, 60 с): ответ `{"ok": true, "recruits": N, "pending": M}` — вышедшие по сроку рекруты
     и заодно срочные отложенные действия;
   - `guild-pending` (каждые 5 мин, 60 с): ответ `{"ok": true, "pending": M}` — срочные отложенные действия (крупный кик и
     действия топ-10 после T−21 через 24 ч, роспуск через 72 ч). Каждое исполняется на своё время `run_at` и
     перепроверяется (актор всё ещё в гильдии с нужным рангом), так что опоздавший или повторный проход ничего не портит.
     Без этой задачи действие ждёт чтения гильдии кем-то из участников или 00:15.
4. **Выпуск ресурсов и множитель цен базы (B-1, B-3)** — `/admin/params`, руками SQL не нужно. По умолчанию выпуск —
   график `RES_EVENTS.PHASE_FROM_DAY` от старта сезона (конец сезона − 100 дней; в предсезоне ничего не выпущено, шлюзы
   читаются как «любые выпущенные BP»). Задержать или открыть фазу — карточка «Выпуск ресурсов для шлюзов базы»: JSON
   `null` (график), список `["oil", …]` (эти по графику) или объект `{"oil":"2026-12-01T00:00:00Z", …}` (ровно эти, с этого
   времени); неизвестный ресурс или нечитаемое время отклоняются. Карточка «Множитель цен базы гильдии»
   (`base_cost_scale`): до старта сезона — в обе стороны, после старта — только вниз (отказ `only_down`). Каждая правка
   обоих попадает в `admin_audit` и в публичный журнал «Economy changes» (`/economy`, `/season`; для выпуска — строка на
   каждый ресурс, у которого сменилось время).
5. **Проверка:** вкладка Guild → Base открывается (уровень, склад, шлюз следующего уровня, `Asleep — donate oil` без
   нефти, паёк, склад гильдии, журнал); `/g/<TAG>` показывает уровень базы и места; `select count(*) from guild_bases` = числу живых гильдий;
   `select count(*) from guild_members m where not exists (select 1 from guild_member_history h where h.user_id = m.user_id and h.ended_at is null)` → 0;
   инвариант `guild_base` зелёный; ночной прогон целостности: `roster_churn` — `ok` (история есть), `late_spike` — `ok`
   (загрузчик зарегистрирован, строк доната до WP-10 нет). Гильдии, где офицеров уже больше лимита L1 (до WP-12 лимита не
   было), только для чтения: `select guild_id, count(*) from guild_members where role = 'officer' group by guild_id having count(*) > 3;`
   — их офицеров никто не снимает, лимит лишь не даёт назначить новых, пока их больше лимита уровня базы.
6. **Старая оболочка iDos:** вкладки Base в ней нет (придёт со сборкой оболочки), в рейде паёк — обычные патроны и бинт
   (бит флагов она игнорирует, выброс пайка сервер отклоняет кодом `bound`, старый клиент молча оставляет вещь на месте).
   Стаки `ration_*` в тайнике старая оболочка показывает по id и не кладёт в снаряжение (неизвестный def — `bad_item`);
   паёк получают и используют в новом клиенте (spoils.gg) и в оболочке после следующей сборки (её делает Влад).

### Чат и лента (WP-14, миграция 040)
Правила — `docs/HEX_WORLD.md` §11 (что сделано — §11.7); числа — `CHAT` в `packages/shared/src/chat.ts`; код —
`apps/web/src/lib/chat/`, док `components/menu/chat-dock.tsx`, админка `/admin/moderation`. Совместимый релиз: схема
Colyseus и протокол не меняются; старая оболочка iDos ходит в `/api/guild/chat` — это обёртка над новым чатом.
1. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/040_chat.sql` — расширяющая и
   идемпотентная (`lock_timeout 2s`), нужна 039. Новые таблицы `chat_*`, `user_blocks`, последовательность `chat_rev_seq`,
   колонки `user_sanctions.chat_scope` (CHECK `NOT VALID` + отдельный `VALIDATE`), `users.feed_hide_name` (default false,
   без перезаписи) и отметки переноса `guild_chat.moved_at`, `guild_chat_reports.moved_at` (nullable). Переносит
   гильдейский чат живых гильдий в `chat_messages` с теми же id, жалобы — в `chat_reports`, курсоры участников — на
   новейшую строку; каждая перенесённая строка отмечается `moved_at`. На время копирования запись в `guild_chat` ждёт
   (`lock table … share row exclusive`, миллисекунды). Затем `migrate` без `--force` — пустой diff
   (`scripts/db/schema-drift.sh --base hex-world`: OK).
2. Деплой web. **Сразу после — ещё раз `040_chat.sql`:** строки, которые старый web успел записать в `guild_chat` между
   миграцией и переключением, доедут (их id меньше новых: последовательность сдвинута на 100 000 вперёд). Повторный запуск
   безопасен в любой момент: копирует только строки без `moved_at`, не возвращает обрезанные, удалённые и строки
   распущенных гильдий, курсоры не трогает; живой web получает `spoils_chat_ctl {rings: "reset"}` и перечитывает БД.
3. **Env web (только имена; оба есть в `.env.example`):** `DATABASE_DIRECT_URL` — прямой DSN Postgres для LISTEN, если перед базой появится PgBouncer
   в transaction-режиме (сейчас его нет — без переменной LISTEN идёт по `DATABASE_URL`); `SPOILS_WORLD_ID` — id сервера
   для каналов `g:<id>` и `sys:<id>` (по умолчанию `eu1`; с WP-7 — `users.world_server`). Запись в `/admin/moderation` —
   те же `INTEGRITY_WRITERS`, что у целостности.
4. Каждый web-процесс держит одно дополнительное соединение с Postgres (LISTEN `spoils_chat`, `spoils_chat_ctl`) и до
   `CHAT.POLL.MAX_WAITERS` ждущих запросов `GET /api/chat/poll` по ≤ 25 с: nginx `proxy_read_timeout` перед web не
   ниже 30 с (по умолчанию 60 с — подходит), буферизацию ответа не трогать. Несколько процессов web работают без
   настройки: лимиты в БД, supersede и кэши — через NOTIFY.
5. Cron `chat-retention` (каждый час в :00, 60 с) добавлен в `deploy/cron/schedule.json` и `apps/web/vercel.json`:
   `docker compose restart cron`.
   **Нагрузка** (HW §11.7): через Next.js при 500 опрашивающих клиентах на два процесса и 1 строке/с в Global — 0,36–0,37
   ядра на процесс (норма плана < 0,30; доставка p95 0,92 с в норме), при 250 — 0,20. CPU растёт с числом открытых доков:
   при росте онлайна — ещё один web-процесс (работает без настройки). Повторить на стенде:
   `pnpm --filter web build && node scripts/load/chat-poll.mjs --next --db <тестовая БД>`.
6. Проверка: в лобби у зарегистрированного игрока уровня ≥ 3 и старше суток — док чата (ПК: слева внизу; телефон: пузырь
   в верхней панели), строка в Global приходит во второе окно другого аккаунта за ~1 с; у нового аккаунта — плашка
   `CHAT.LOCKED_NEW_LABEL`; `/admin/moderation` открывается (Жалобы, Апелляции, Санкции, Поиск, Каналы, Ники,
   Статистика). Гильдейский чат старой панели показывает перенесённые строки и пишет через новый код.
   `select ckind, count(*) from chat_messages group by 1`.
7. **Оболочка iDos:** док приходит в iDos только с новой сборкой оболочки (лобби собрано в неё); собирает и загружает
   Влад. До неё в iDos работает старый гильдейский чат через обёртку.
8. Откат web на образ до WP-14: миграцию не откатывать. Старый web снова пишет в `guild_chat` и не видит строк, написанных
   после переноса.

### Social tasks («Earn SPOILS»)

Вкладка **Earn** в листе Daily Tasks: разовые соцзадания, платят SPOILS через тот же конвейер, что и
задания дня (`spoils_grants` → Cloud Code `spoilsAward` → `ClaimQuestReward`, но квест **постоянный**, без
`CycleID`). Код: `apps/web/src/lib/idos/spoils-social{,-db}.ts`, `/api/social/tasks/**`,
`/api/social/telegram/webhook`. Включается тем же `SPOILS_REWARDS_ENABLED`; допуск тот же (связка iDos,
уровень, возраст аккаунта).

**Миграция 022:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/022_social_tasks.sql`
(идемпотентна; `db:push:ci` в compose тоже создаст таблицы из схемы).

**iDos (тайтл):** 7 постоянных квестов, id = метрика: `social_x_follow`, `social_tiktok_follow`,
`social_youtube_sub`, `social_idos_like`, `social_idos_follow` (50 `Main`), `social_tg_join`,
`social_x_post` (300 `Main`). В `spoilsAward` эти метрики в белом списке и вне лимита 3 в день.

**Env** (имена; значения только в `.env` на VPS):

| Env | Что |
|---|---|
| `SPOILS_SOCIAL_DAILY_GRANTS` | выдач соцзаданий на тайтл в UTC-день, по умолчанию 500 (отдельно от `SPOILS_REWARD_DAILY_GRANTS`) |
| `SOCIAL_X_URL` | профиль X (`https://x.com/<handle>`); из него берётся @handle для задания «пост в X» |
| `SOCIAL_TIKTOK_URL`, `SOCIAL_YOUTUBE_URL` | ссылки; пусто — задание скрыто |
| `SOCIAL_TG_URL` | ссылка на канал (`https://t.me/<channel>`) |
| `SOCIAL_TG_CHAT_ID` | `@channel` или числовой `-100…` |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_BOT_USERNAME` | бот (без @) |
| `TELEGRAM_WEBHOOK_SECRET` | секрет вебхука (`A-Z a-z 0-9 _ -`, до 256 символов) |

Задания iDos Games (лайк / подписка на `https://idosgames.com/app/8YECHSD4/`) видны всегда; Telegram —
только когда заданы все пять TG-переменных; «пост в X» — когда `SOCIAL_X_URL` содержит handle.

**Telegram-бот:**

1. `@BotFather` → `/newbot` → имя и username → токен в `TELEGRAM_BOT_TOKEN`, username в
   `TELEGRAM_BOT_USERNAME`.
2. Добавить бота **администратором канала** (без прав на публикацию достаточно): иначе `getChatMember`
   не отвечает по участникам канала.
3. Секрет: `openssl rand -hex 24` → `TELEGRAM_WEBHOOK_SECRET`; `docker compose up -d web`.
4. Вебхук (токен и секрет подставить из `.env` на сервере, в историю shell не писать):
   ```bash
   set -a; . ./.env; set +a
   curl -s "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
     -d "url=https://spoils.gg/api/social/telegram/webhook" \
     -d "secret_token=${TELEGRAM_WEBHOOK_SECRET}" -d 'allowed_updates=["message"]'
   curl -s "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo"
   ```
   Telegram шлёт секрет в заголовке `X-Telegram-Bot-Api-Secret-Token`; без него / с чужим — 401.
5. Проверка: в игре Earn → Telegram → Start → «Open our bot» → бот отвечает «linked» → вступить в канал →
   Verify.

Как проверяется: визиты — Verify не раньше 30 с после Open (время сервера); Telegram — `getChatMember`
(member / administrator / creator / restricted с `is_member`), один Telegram-аккаунт на один аккаунт SPOILS;
пост в X — публичный oEmbed (`publish.twitter.com/oembed`) должен содержать код игрока (`SPOILS-XXXXXX`),
id поста и автор X не могут повторяться между аккаунтами.

### Android app (TWA, WebView shell)

Two wrappers, same web game:

- **TWA (Bubblewrap), `twa/` — primary** (owner's choice). Instructions below.
- **WebView shell (`solana-mobile webshell`), `webshell/` — use when the wallet must work inside the APK.**
  Solana Mobile's docs (checked 2026-10-04) warn that Chrome's Local Network Access restrictions break Mobile Wallet
  Adapter connections in TWA wrappers such as Bubblewrap; the shell hands wallet intents to the wallet app natively
  and needs no Digital Asset Links. The web already uses `@solana-mobile/wallet-standard-mobile` 0.6.0 (≥ 0.5.1
  detects the shell). Commands: [`webshell/README.md`](../webshell/README.md) — `webshell init` with
  `webshell/web-manifest.json`, `webshell/patch-android.sh` (landscape, no pull-to-refresh, immersive), `webshell
  build`. With the same package id and upload key as the TWA it installs as an update over it.

The mobile app is the web game wrapped by [Bubblewrap](https://github.com/GoogleChromeLabs/bubblewrap) into an APK/AAB
(tested on a Solana Seeker). Config: `twa/twa-manifest.json` (package `app.spoils.twa`, landscape, fullscreen, start
URL `/play`). Everything Bubblewrap generates in `twa/` is git-ignored; only the manifest is versioned.

```bash
npm i -g @bubblewrap/cli
cd twa
# 1. Replace SPOILS_DOMAIN in twa-manifest.json and SPOILS_KEYSTORE_PATH with the keystore path.
# 2. First time only: create the upload key OUTSIDE the repo, e.g.
#    keytool -genkeypair -v -keystore ~/keys/spoils-upload.jks -alias spoils -keyalg RSA -keysize 2048 -validity 10000
bubblewrap update            # generates the Android project from twa-manifest.json
bubblewrap build             # asks for the keystore passwords → app-release-signed.apk + app-release-bundle.aab
bubblewrap fingerprint add <SHA-256>   # optional: keeps the fingerprint in twa-manifest.json
```

The keystore and its passwords never go into the repo (keep them in a password manager plus an offline backup;
losing the key means a new package on the store). Digital Asset Links: put the SHA-256 fingerprint of the signing key
(`keytool -list -v -keystore ~/keys/spoils-upload.jks -alias spoils`, or the Play App Signing key from the Play
Console) into `apps/web/public/.well-known/assetlinks.json` and deploy the web; without it the app shows a browser
address bar. The icons `/icon-512.png` and `/icon-512-maskable.png` (the character inside the central 80% on the
`#08070B` background, also listed in `manifest.webmanifest` as `purpose: maskable`) are served from `apps/web/public`.
The web manifest, the page theme colour, the TWA and the webshell all use `#08070B`.

### Android APK download (`/spoils.apk`)

The landing's "Play anywhere" block links **Download APK** to `/spoils.apk`. The file (about 29 MB) is never committed
and never enters the web image (`.gitignore`, `.dockerignore`): nginx serves it straight from the host with
`location = /spoils.apk` in `deploy/nginx/spoils.conf` (`Content-Type: application/vnd.android.package-archive`,
`Content-Disposition: attachment`). Upload a new build and apply the block (`SPOILS_HOST` = the VPS ssh alias):

```bash
scp dist-mobile/spoils-0.2.0.apk "$SPOILS_HOST":/tmp/spoils.apk
ssh "$SPOILS_HOST" 'sudo install -D -m 644 /tmp/spoils.apk /var/www/spoils/spoils.apk && rm /tmp/spoils.apk'
# Once: copy the `location = /spoils.apk { ... }` block into the live site config (443 server of SPOILS_DOMAIN,
# before `location /`), then:
ssh "$SPOILS_HOST" 'sudo nginx -t && sudo systemctl reload nginx'
curl -sI https://spoils.gg/spoils.apk   # 200, application/vnd.android.package-archive, attachment, ~29 MB
```

A later APK only needs the first two lines (same URL; `Cache-Control: max-age=300`). Without the nginx block the
request falls through to Next, which answers 404 unless a copy sits in `apps/web/public/spoils.apk` (ignored; Next then
sends the same headers, `apkDownloadHeaders` in `apps/web/src/lib/security-headers.mjs`). The iDos edition hides the
Seeker card: its host does not serve the APK.

### Что вписывает Влад

Только имена — значения в `.env` на сервере и в менеджере паролей, в репозиторий не попадают.

- Домен: `SPOILS_DOMAIN` в `deploy/nginx/spoils.conf` и `twa/twa-manifest.json`, `NEXT_PUBLIC_GAME_SERVER_URL` (`wss://game.<домен>`), `NEXT_PUBLIC_SITE_URL` (`https://<домен>`, для превью ссылок; необязательно)
- `CRON_SECRET`
- `MASTER_SEED_HEX`
- `WORLD_SEED_SECRET`
- `GAME_SERVER_ID`
- `GAME_SERVER_HMAC_SECRET`
- `SESSION_SECRET`
- `SIWS_ALLOWED_HOSTS` — публичный домен игры; без него привязка кошелька работает только на localhost (в издании iDos привязки кошелька нет, переменная не нужна)
- `DATABASE_URL` (вне docker; в docker — `POSTGRES_PASSWORD`)
- Ключи Solana: `HOT_WALLET_SECRET_B58`, `SOLANA_RPC_URL`, `SOLANA_CLUSTER`, `NEXT_PUBLIC_SOLANA_RPC_URL`, `NEXT_PUBLIC_SOLANA_CLUSTER`
- Запись результатов в Solana (раздел On-chain): `CHAIN_AUTHORITY_SECRET` (содержимое `programs/.keys/authority.json`) и `CHAIN_HASH_SALT` (например, `openssl rand -hex 32`; после запуска не менять)
- Отпечаток SHA-256 ключа подписи в `apps/web/public/.well-known/assetlinks.json` (и `package_name`, если меняется `packageId`), путь к keystore в `twa/twa-manifest.json`

Секреты в репозиторий не кладутся: `.env` заполняется вручную.

### Админка

`/admin` — метрики альфы (онлайн, входы и исходы за 7 дней, CR по причинам, вещи по состояниям, доход казны, KPI
из `docs/ALPHA_PLAN.md` §4), стоп-краны экономики с подтверждением и журналом, место под просмотр повторов. Видна
только пользователю с `users.role = 'admin'`: гостю, игроку без роли и не вошедшему `/admin` и `/api/admin/**`
отвечают 404. Роль читается из базы на каждый запрос, поэтому выдача и снятие действуют сразу. Кнопки выдачи роли в
приложении нет — только SQL.

1. На существующей базе один раз применить миграцию (новая база получает всё через `pnpm db:push` / сервис `migrate`):
   `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/006_admin_role.sql`
2. Зарегистрироваться в игре обычным способом, затем выдать себе роль по нику:

   ```sql
   update users set role = 'admin' where nickname = 'ТВОЙ_НИК' returning id, nickname, role;
   ```

   В docker: `docker compose exec postgres psql -U postgres -d extract -c "update users set role = 'admin' where nickname = 'ТВОЙ_НИК' returning nickname, role;"`.
   Других значений, кроме `'admin'` и `NULL`, база не примет (опечатка `'Admin'` даст ошибку, а не тихий отказ).
3. Снять роль: `update users set role = null where nickname = 'НИК';`. Кто админ: `select nickname from users where role = 'admin';`
4. Журнал изменений стоп-кранов (он же на странице `/admin/params`):
   `select at, admin_nickname, target, old_value, new_value, note from admin_audit order by at desc limit 20;`

Стоп-краны — ключи `economy_params`, которые читает World v6: `autosell_mult` (в полосе регулятора `AUTOSELL.MIN`–`MAX`,
с лута v2 0.25–1; крон `economy-daily` продолжает двигать его от нового значения) и `market_paused` (1 — рынок игроков
не принимает лоты и не продаёт, ответ 503, снять свой лот можно). Только для чтения: `mint_mult_t1..t4` (множители
бюджета торгуемого, лут v2; двигает только `economy-daily` по M/D, каждый шаг — в `economy_param_log`, ручной правки нет)
и ключи, которые лут v2 больше не читает (`pool_risk_k`, `pool_min_reserve`, `pool_max_per_match`, `tax_acc`,
`kit_sale_paused`, `seeded_at`). Денежные числа из админки не меняются.

Сверка инвариантов (B6): `/admin/invariants` и строка статуса наверху `/admin`. Крон `invariants` каждую ночь в
02:40 UTC в одном снимке базы (read only, repeatable read) проверяет: каждая вещь в одном месте и её колонки совпадают
с состоянием; ни одна вещь не лежит одновременно на складе и в рейде; состояние и владелец вещи совпадают с последней
записью `item_events`, а число вещей по состояниям — с журналом; `credits = 1000 + Σ credit_ledger` и
`balance_cents = Σ money_ledger` у каждого игрока; покупки, продажи, комиссии и наборы сходятся в ноль; казна (`house`)
только получает, выводов SOL нет; нет отрицательных балансов; старые выдачи пула сходятся с журналом; лут v2:
`mint_conservation` (у закрытой комнаты за 8 дней строк находок из бюджета не больше, чем `minted` в её отчёте, а он
не больше `BUDGET.HARD_CAP_PER_ROOM`; потрачено не больше бюджета; легендарок не больше одной; комната с находками без
отчёта бюджета — расхождение) и `closed_states` (нет вещей в `lost_pool` / `treasury` / `onchain` и открытых CR-лотов —
после миграции 033). Результат с числом
расхождений и до 10 примеров id пишется в `invariant_runs` (миграция `012_invariants.sql`), при расхождении — строка
`[invariants] FAILED …` в логах и POST на `ALERT_WEBHOOK_URL` (Slack или Discord, необязательно). Кнопка «Проверить
сейчас» запускает то же вручную. На существующей базе:
`psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/012_invariants.sql`.

Повторы: `/admin/replays` — список шард-циклов, открыть карту. Пробел — пуск/пауза, ←/→ — 5 с (Shift — 30 с), 1/2/3 —
скорость, F — следовать, 0 — вся карта, +/− — масштаб, Esc — снова все. Клик по точке — следовать за ней, клик по
событию — прыжок за 2 с до него. Если повтор записан на другом генераторе карты, сверху предупреждение (карта рисуется
текущим генератором). Повторы хранят userId и ник игроков с их перемещениями 60 дней (`REPLAY.RETENTION_DAYS`; было 90 с
11.10, WP-13 — 60 и закрепление улик, HW §13) и видны только админам; закреплённые (флаг, лучшие сессии топ-10 недели,
вручную) живут дольше. Каждое открытие реплея и досье гильдии в открытом сезоне — строка `admin_audit`.
