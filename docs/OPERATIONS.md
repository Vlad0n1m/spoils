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
| `WORLD_PLAN_SECRET` | сайт | Необязательна. Ключ честной случайности планов ивентов мира из гексов (WP-10, HW §9.2): r = HMAC-SHA256(ключ, `сервер:тайл:цикл`), с планом публикуется sha256(r), r — после DONE. Без неё выводится из `GAME_SERVER_HMAC_SECRET`; в production без обеих планировщик не работает (ивентов нет). Смена ключа меняет r ещё не раскрытых планов — менять между циклами, не во время |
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

Тесты сайта с базой используют `extract_test`. Инфраструктура (WP-17): `pnpm test:infra` (нужен локальный Postgres:
временные базы `schema_drift_test_*`, `DRIFT_DB_PREFIX` меняет префикс), `pnpm db:drift`, весь CI — `pnpm check:ci`.
Бенчмарки и soak-тест (`apps/game-server/src/sim/econ`,
`sim/soak.test.ts`) тяжёлые — запускать на настольной машине, не на ноутбуке. Бюджет шага в `gates-perf.test.ts`
проверяется по CPU основного потока, поэтому полный `pnpm test` game server не падает от соседней нагрузки; бюджет по
стене — `pnpm --filter game-server test:perf` (файлы perf по одному, `PERF_WALL=1`), на свободной машине.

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

`docker-compose.yml` runs everything on one host (hex world, WP-17: HW §5.4, §15):

| Service | What it does |
|---|---|
| `postgres` | Postgres 16, data in the `extract_postgres_data` volume, not published to the host |
| `migrate` | One-shot safe schema push (`apps/web/scripts/db-migrate.ts`), then exits. Never `--force`: `MIGRATE_MODE=additive` (default) applies only additive statements in one transaction with `lock_timeout 2s` and stops on any destructive diff (exit 2, nothing applied, the web does not start); `MIGRATE_MODE=check` applies nothing and fails on any diff |
| `web`, `web2` | Two Next.js standalone containers on `127.0.0.1:3000` and `:3001` (same image `spoils-web`, built by `web`), behind the nginx upstream `spoils_web`; inside compose the name `web` resolves to both. Before `server.js` each runs `deploy/web-preflight.mjs`: in production it refuses to start without `CRON_SECRET` (16+ chars), `DATABASE_URL`, `SESSION_SECRET` or `GAME_SERVER_HMAC_SECRET`. In production it also refuses `REPLAY_DIR` without a positive `REPLAY_DISK_BUDGET_GB` or a `REPLAY_DIR` it cannot write, a missing or malformed `DATABASE_DIRECT_URL` (the chat's LISTEN, WP-14 `lib/chat/bus.ts`), and a game server base URL (`NEXT_PUBLIC_GAME_SERVER_URL`, the values of `GAME_SERVER_URL_BY_WORLD` / `_BY_COUNTRY`) that is not a bare `ws(s)://` origin: the client adds the host path `/h1`…`/h4b` itself. `DATABASE_DIRECT_URL` is set by compose; replays go to the shared volume (`REPLAY_DIR=/data/replays`) only when `.env` sets `REPLAY_DISK_BUDGET_GB`, otherwise they stay in the database |
| `game-h1`…`game-h4` (blue), `game-h1b`…`game-h4b` (green) | Colyseus game hosts of one world server, profiles `blue` / `green`: `127.0.0.1:2571–2574` and `2581–2584`, ids `<WORLD_SERVER_ID>-h1…` (default `eu1`), public paths `/h1/`…`/h4b/`. Only `deploy/scripts/bluegreen.sh` starts, releases and stops them (below). Each refuses to boot in production without `WEB_API_BASE_URL`, `GAME_SERVER_HMAC_SECRET` and a consistent `WORLD_SERVER_ID` / `GAME_SERVER_ID` / `GAME_HOST_PATH` (WP-7, `apps/game-server/src/env.ts`). All of them share the `crash` volume (`CRASH_DIR=/data/crash`: A-10 crash reports of WP-13 outlive a recreated container) |
| `game-server` (profile `steppe`) | The single-world Steppe game server (`127.0.0.1:2567`, id `world-1`), kept only for the rollback of the first cut-over: `maintenance.sh stop-hosts` stops it (image kept as `spoils-game:steppe`), `bluegreen.sh rollback-steppe` starts it again. Never built here; removed after the iDos shell switch (WP-19) |
| `cron` | `deploy/cron/scheduler.mjs` (plain Node, no deps) calls the web cron routes with `Authorization: Bearer $CRON_SECRET`, like Vercel Cron does (`void-raids` also once at start). The 17 jobs, their times and timeouts: `deploy/cron/schedule.json` (its `$comment` says what each does) and the table in `knowledge/Сервисы/Cron.md`. One registry with `apps/web/vercel.json` and the routes `apps/web/src/app/api/cron/*`, checked by `scripts/ci/cron-registry.mjs` (CI step «cron registry», below). After a change of `schedule.json`: `docker compose up -d --no-deps --force-recreate cron` |

```bash
cp .env.example .env        # fill it: see the list below; never commit it
docker compose config -q    # validate
docker compose up -d --build                 # postgres, migrate, web, web2, cron (a new machine only;
                                             # an existing one: bluegreen.sh web, see the section below)
deploy/scripts/bluegreen.sh up blue          # the four game hosts, one by one
docker compose logs -f web web2 cron
```

- TLS and the public entry: `deploy/nginx/spoils.conf` (`SPOILS_DOMAIN` → upstream `spoils_web` of both web containers,
  `game.SPOILS_DOMAIN/hN/` → game host N: nginx strips `/hN` and passes `/matchmake/…` and `/<processId>/<roomId>`; a
  request without a host path goes to the Steppe server of the rollback, upstream `game_steppe`, 502 once it is down).
  `spoils_web` moves a request to the other web container only when the connection fails or times out
  (`proxy_next_upstream error timeout`): an HTTP 502/503 of the web reaches the client as it is. The web answers some GETs
  with 503 on purpose (`/api/economy/{changes,stats}`, `GET /api/idos/balance` `idos_unavailable`); counted as failures
  with `max_fails=1` they took both containers out and the whole site answered 502 «no live upstreams» for 5 s. The
  public world map `GET /api/world/hex` comes from the nginx cache `world_hex` (`proxy_cache_path
  /var/cache/nginx/spoils_world_hex`, 5 s, HW §12.1): its key and the upstream request carry no cookie or
  `Authorization`, a `Set-Cookie` is neither cached nor passed on, the `X-Cache` header says `HIT`/`MISS`. Build the web with `NEXT_PUBLIC_GAME_SERVER_URL=wss://game.SPOILS_DOMAIN`:
  `NEXT_PUBLIC_*` values are baked in at build time, so rebuild the `web` image after changing them. Install `deploy/nginx/catch-all.conf` once per host
  (unknown Host names never reach the web) and set `SIWS_ALLOWED_HOSTS=SPOILS_DOMAIN` (wallet linking and the wallet
  sign-in sign in to that domain only; unset, they work on localhost only).
- An existing database from before World v6: apply `apps/web/migrations/002_world_v6.sql` (idempotent) first, then the
  `migrate` service pushes the rest.
- An existing database (staging, production): apply every migration newer than the database, in order, BEFORE the new
  web build goes live, with `deploy/scripts/migrate.sh` (psql, `lock_timeout 2s`, then the empty-diff check; section
  «Миграции» below). All are idempotent (safe to re-run):

  ```bash
  deploy/scripts/migrate.sh 005 006 007 008 009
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
  set). The game hosts do not read `.env` in compose: they get an explicit list of variables (the `x-game-env` block of
  `docker-compose.yml`, interpolated from `.env`), so a new game-server variable must be added there. They are not on
  the `db` network and never see the wallet keys, `SESSION_SECRET`, `CRON_SECRET` or the database password.
- Secrets (docs/SECURITY_AUDIT.md, Russian): `chmod 600 .env`; set `POSTGRES_PASSWORD` (unset → `postgres`, the
  preflight warns); `SESSION_SECRET` of 32+ characters (`openssl rand -hex 32`; production refuses a shorter one);
  `NEXT_PUBLIC_WALLET_DEV_TOPUP=0` (production refuses it unless `WALLET_DEV_TOPUP_PRODUCTION=1` on a devnet demo).
  Behind a CDN, enable the `set_real_ip_from` block of the nginx sample, or every player shares one auth throttle bucket.
- Routes added since World v6 (all JSON):

  | Route | Who |
  |---|---|
  | `GET /api/friends`, `POST /api/friends/{request,accept,decline,cancel,remove}` | registered players |
  | `GET /api/party` (menu poll + presence), `POST /api/party/{invite,uninvite,accept,decline,leave,kick,disband,lead,follow,ask,admit,deny,tile}` | registered players (`tile`: the leader's T1 pick for the party's drops, HW §8.3, WP-7) |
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
  | `POST /api/auth/wallet/nonce`, `POST /api/auth/wallet` | anyone not signed in to a registered account (wallet sign-in / sign-up, SIWS; per-IP limits; migration 043) |
  | `POST /api/auth/wallet/nickname` | registered players, once, within 24 h of a wallet sign-up |
  | `POST /api/integrity/device`, `POST /api/account/{logout-all,reauth,payout-dest}`, `GET /api/account/payout-dest`, `GET/POST /api/account/sanctions` | registered players (WP-13) |
  | `GET /api/admin/integrity[/flags,links,dossier,sanctions,payouts]`, `POST /api/admin/integrity/{flags,sanctions,sessions,replays,run}` | admins read; writes only `INTEGRITY_WRITERS` (WP-13) |
  | `GET /api/world/assignment`, `POST /api/world/{heartbeat,evac}` | hex world hosts (HMAC; the GET signs its query string) (WP-7) |
  | `GET /api/world/hex?server=`, `GET /api/world/servers`, `GET /api/world/levels?server=`, `GET /api/client-config` | public, cached (WP-7; `/api/world/hex` also through the nginx `proxy_cache world_hex`) |
  | `GET /api/world/hex/me`, `GET /api/world/servers/me`, `POST /api/world/server`, `GET /api/party/where` | players (WP-7) |
  | `POST /api/guild/home-server`, `GET`/`POST /api/trader/flare` | registered players (WP-7) |
  | `GET /api/cron/world-event-plan` | cron (Bearer `CRON_SECRET`), every minute (WP-7; the event planner — WP-10) |
  | `POST /api/world/{resource-mint,event-summary}`, `POST /api/world/event` (`res_state`) | hex world hosts (HMAC; resource units and an event's summary, WP-10) |
  | `GET /api/world/events/:id` | public (an event's plan, its result and, after DONE or VOID, the seed r; WP-10) |
  | `GET`/`POST /api/guild/base/donate` | guild members: the Donate window's state / a donation (`requestId`, resource, units; WP-10) |
  | `GET /api/cron/resource-score` | cron (Bearer `CRON_SECRET`), every 5 min (WP-10: resource donation points, stuck events → VOID, the empty plan queue alert) |
  | `GET /api/p2p/res/listings`, `POST /api/p2p/res/{list,cancel,buy,release}` | the market's resource lots (5–100 units of one resource, the same SPOILS rails, reason `p2p_res`; WP-10) |
  | `GET`/`POST /api/admin/world/level` | admins read; writes only `WORLD_LEVEL_WRITERS` (the open level by hand, HW §4.2: Vlad's account; WP-7) |
- Order: migrations (`deploy/scripts/migrate.sh`), then the web (`deploy/scripts/bluegreen.sh web`: `web`, then `web2`),
  then the game hosts (`bluegreen.sh release <colour>` or, for a breaking release, the maintenance window). **Never
  restart every game host at once**: a host restart voids its rooms (gear back to the stash) and reopens its tiles empty
  (HW §5.5); `bluegreen.sh restart-host game-hN` restarts one host while the others are healthy.
- Without docker: `pnpm build`, export the `.env` values, run the web with `NODE_ENV=production node deploy/web-preflight.mjs && pnpm --filter web start`,
  the game server with `pnpm --filter game-server start`, and call the cron routes from the host crontab with the same
  Bearer header (see `deploy/cron/schedule.json`). On Vercel the crons come from `apps/web/vercel.json` and Vercel sets
  `CRON_SECRET` itself.

### Хосты, миграции, blue/green и окно обслуживания (мир из гексов, WP-17)

Спека — `docs/HEX_WORLD.md` §5.4, §5.5, §13, §15; план — `docs/HEX_WORLD_PLAN.md` §0.2, §3. Подготовка WP-17 (14.10)
и финал (18.10, после WP-7): хосты читают `WORLD_SERVER_ID` / `GAME_SERVER_ID` / `GAME_HOST_PATH` (WP-7), web
раскладывает тайлы по хостам в `world_tiles` (034) и переносит их на другой цвет на вайпе (`next_host_id`), дубль id
ловится по свежему heartbeat (`room_heartbeats.server_id` / `.at`), читатель окна обслуживания — в web (ниже). Решения
плана §5 п. 111–116 приняты по умолчанию. Запасные пути (база до 034, без читателя) остались и указаны ниже.

**Хосты.** Один мировой сервер — 4 процесса Colyseus на цвет (HW §5.1 `SERVER.HOSTS`):

| Цвет | Сервисы | `GAME_SERVER_ID` | Порт на хосте | Путь на `game.<домен>` |
|---|---|---|---|---|
| blue | `game-h1`…`game-h4` | `eu1-h1`…`eu1-h4` | `127.0.0.1:2571–2574` | `/h1/`…`/h4/` |
| green | `game-h1b`…`game-h4b` | `eu1-h1b`…`eu1-h4b` | `127.0.0.1:2581–2584` | `/h1b/`…`/h4b/` |
| steppe (только откат) | `game-server` | `world-1` (`GAME_SERVER_ID` из `.env`, как в старом compose) | `127.0.0.1:2567` | `/` (без пути) |

`eu1` — `WORLD_SERVER_ID` из `.env`. У каждого хоста в compose есть:
- `WORLD_SERVER_ID`, `GAME_SERVER_ID` и `GAME_HOST_PATH` — их читает хост гексов (WP-7, план §5 п. 113, 201): с
  `WORLD_SERVER_ID` процесс — хост мира `TileDirectory` (без неё — прежний Steppe), `GAME_SERVER_ID` = `<мир>-h<N>[b]`
  — его id в `world_tiles` и `room_heartbeats`, `GAME_HOST_PATH` = `/h<N>[b]` — путь комнаты в `raids.host_path`
  (клиент подключается к `wss://game.<домен><путь>`). В production хост не стартует, если три значения не согласованы
  (`apps/game-server/src/env.ts`);
- метка `spoils.game-server-id`;
- `NODE_OPTIONS=--max-old-space-size=3072` (`GAME_NODE_OPTIONS`).

Хосты стоят за профилями `blue` и `green`, а Steppe-сервер — за профилем `steppe`, поэтому обычный `docker compose up`
их не трогает.

`deploy/scripts/check-hosts.mjs` сверяет карту «хост ↔ порт ↔ путь» в compose и в nginx; `bluegreen.sh` запускает эту
проверку перед каждой командой. Проверка требует:
- уникальные id, порты и пути;
- id вида `<сервер>-<сегмент пути>`, один мировой сервер на файл;
- у каждого blue-хоста есть green-двойник;
- upstream nginx совпадают с портами compose; `spoils_web` — оба web-контейнера, `game_steppe` — порт Steppe-сервера.

Финал WP-17 добавил к ней «4 хоста на сервер по тайлам»:
- blue-хосты — ровно `h1`…`hN`, где N — `WORLD_HOSTS_PER_SERVER` web-контейнеров (без него `SERVER.HOSTS` = 4;
  `SERVER_HOSTS` в `check-hosts.mjs` повторяет число книги правил, тест держит их равными). Web раскладывает тайлы
  нового сервера по `<сервер>-h1…h<N>` (`defaultTileHosts`): тайл хоста, которого нет в compose, не открылся бы никогда;
- у каждого хоста `WORLD_SERVER_ID` = сервер из его id: без переменной процесс — Steppe-сервер, а не хост гексов;
- `SPOILS_WORLD_ID` web (сервер чата WP-14: Global `g:<id>`, лента `sys:<id>`) — тот же сервер. Compose задаёт его из
  `WORLD_SERVER_ID`, если `.env` не назвал свой.

Отдельно ту же проверку делает `deploy/scripts/host-map.sh` — шаг CI «host map». Вместо `.env` машины он берёт
`.env.example` — шаблон, из которого делают `.env` на VPS: `docker compose config` вливает `env_file` в модель, и ключ
шаблона, попавший не в тот сервис, ловится в CI, а не на VPS (так было с `GAME_SERVER_ID=` у web). Профили —
**все** профили файла (`docker compose config --profiles`; `bluegreen.sh` и `maintenance.sh` берут тот же набор).
Список профилей нигде не написан руками, поэтому CI и скрипты не разойдутся, когда профиль добавят или уберут (WP-19
уберёт `steppe`).

Путь хоста проверен вживую тестом `deploy/scripts/nginx-colyseus.e2e.test.mjs` (входит в `pnpm test:infra`; нужен
docker, в CI обязателен). Тест поднимает `spoils.conf` в `nginx:1.27-alpine` по TLS, рядом — хосты на Colyseus 0.16
сервера, клиент — `colyseus.js` 0.16 веба. Сценарий для `/h1`, `/h4b` и пути без префикса (Steppe): `joinById`, обрыв
связи, `reconnect` по токену. Хост видит `/matchmake/…` и `/<processId>/<roomId>?sessionId&reconnectionToken` без
сегмента `/hN`. Кроме того: `/hN/healthz` доходит до хоста, хост без процесса даёт 502, нарочные 503 веба на GET
(экономика, `idos_unavailable`) доходят до клиента как есть и не выводят web-контейнеры из upstream (после них страницы
отвечают 200 с обоих, в логе nginx нет «no live upstreams»), а падение одного web-контейнера незаметно. Карта мира
`/api/world/hex` отдаётся из кэша `world_hex`: игроки с разными cookie и `Authorization` получают одну копию, наверх уходит
один запрос на сервер за 5 с без cookie и `Authorization`, `Set-Cookie` до игрока не доходит, 404 неизвестного id тоже
кэшируется. Сам Colyseus 0.16 стерпел бы префикс: matchmake ищет `/matchmake` в любом месте URL, сокет читает два
последних сегмента. Срезать префикс всё равно нужно для express-маршрутов хоста (`/healthz`).

Путь «хост → web» внутри compose проверяет `deploy/scripts/web-alias.e2e.test.mjs` (тоже docker). Хосты и cron ходят
на `http://web:3000`; имя `web` в сети `app` — оба web-контейнера (у `web2` алиас `web`). Сети, алиасы и
`WEB_API_BASE_URL` тест берёт из настоящего `docker-compose.yml`, контейнеры — `node:20-bookworm-slim`, как образ
хоста. Клиент шлёт `fetch` одной попыткой, как одна попытка `postSigned`. Ответы приходят все, пока один web-контейнер
поднят, но ещё не слушает порт (Node перебирает адреса имени — `autoSelectFamily`), и пока он остановлен (его адрес
уходит из DNS). Без алиаса у `web2` тест падает.

Steppe-сервер `game-server` (образ `spoils-game:steppe`) в compose нужен только для отката первого окна (ниже). Имя
сервиса — то же, что в старом compose, поэтому его работающий контейнер не считается сиротой. По той же причине nginx
шлёт `game.<домен>/` без пути и `game-idos.<домен>` в upstream `game_steppe`; после переключения там ничего не
слушает, и запрос получает 502. Сервис и upstream убираются после переключения оболочки (WP-19).

**Правила.**
- Никогда не перезапускать все хосты разом. Падение или рестарт одного хоста задевает только его: web void-ит комнаты его
  `server_id` (снаряжение входа возвращается), хост открывает свои тайлы как `reopen_empty` (HW §5.5).
- Два живых процесса с одним `GAME_SERVER_ID` недопустимы: новый процесс void-ит комнаты старого. `bluegreen.sh up`
  отказывается (exit 2) в любом из случаев:
  1. id есть у работающего контейнера на этой машине — в метке или в окружении, в любом compose-проекте (стенд, старый
     compose без меток, `docker run`);
  2. id есть в окружении процесса на этой машине (`/proc`, например `pnpm start` вне docker);
  3. web видит id живым: свежий heartbeat комнаты, моложе 30 с (`room_heartbeats.server_id` / `.at`, миграция 034
     WP-7, план §5 п. 114). Так ловится процесс на другой машине или стенд, подключённый к той же базе.

  Колонки есть с миграции 034 (WP-7). Без свежего heartbeat (база до 034, unlogged-таблица пуста после падения
  Postgres) вместо него отказывают `running`-комнаты этого id.
  `--takeover` снимает этот отказ, если вы проверили, что процесса нигде нет; boot void-ит такие комнаты. Слепое пятно
  до колонок: процесс с тем же id на другой машине, у которого ещё нет `running`-комнат, не ловится — перед `up` на новой
  машине или стенде с той же базой проверяйте `WORLD_SERVER_ID` руками.
- `up` отказывается и тогда, когда работает Steppe-сервер этого проекта: он ходит в тот же web.
- `up <цвет>` отказывает (exit 3), если число хостов цвета не равно `world_servers.hosts` его мирового сервера: web
  разложил тайлы по `<сервер>-h1…h<N>` один раз, на первом опросе хоста, и тайлы недостающего хоста не открылись бы.
  До первого опроса (строки нет) и до 034 проверять нечего.
- Web-контейнеры — не игровые серверы. Compose обнуляет им `GAME_SERVER_ID` (`env_file` отдал бы им `.env` целиком, а в
  `.env` эпохи Steppe там `world-1`). Контейнер этого проекта из сервиса без игрового сервера (`web`, `web2`, `cron`…)
  скрипты не считают игровым и по переменной: так старый Steppe-web не блокирует `up` и `stop-legacy` первого окна.
- База не ответила — скрипт останавливается, а не считает «0 игроков» или «0 комнат»: `stop-legacy`, `down --last`,
  `stop-hosts`, `wait-empty`, `rollback-steppe` и `up` отказывают с exit 1 и ничего не гасят.
- Порядок выкатки: миграции → web → хосты.

**Образы.**

| Тег | Что это |
|---|---|
| `spoils-web:candidate`, `spoils-migrate:candidate` | сборка `bluegreen.sh web` и проверка `migrate.sh`; ещё не выкачена |
| `spoils-web:current`, `spoils-migrate:current` | то, что запускает compose (`WEB_TAG`, по умолчанию `current`) |
| `spoils-web:previous`, `spoils-migrate:previous` | прошлый полностью выкаченный web (откат) |
| `spoils-web:steppe`, `spoils-game:steppe` | Steppe-сборки первого окна; ставятся один раз и не перезаписываются |
| `spoils-game:blue`, `spoils-game:green` | образ цвета (собирает `up <цвет>`) |
| `spoils-game:previous` | образ цвета, который был живым до окна обслуживания (`down --last`) |

`bluegreen.sh web` работает так:
1. собирает образы `:candidate`;
2. проверяет их `migrate --check`: база уже должна совпадать с новой `schema.ts`. Если не совпадает — ничего не
   перезапускается и `:current` не меняется, так что обычный `docker compose up` по-прежнему поднимает старый web;
3. переводит `:candidate` в `:current`. Старый `:current` становится `:previous`, только если на нём работали оба
   контейнера. Если прошлый деплой остановился на полпути, `:previous` не трогается;
4. перезапускает `web`, ждёт healthy, затем `web2`. Всё это время nginx шлёт запросы в живой контейнер, а хосты и `cron`
   ходят по имени `web`, которое ведёт в оба контейнера.

**Команды** (`deploy/scripts/`, bash). На VPS без node на хосте скрипты запускают его в образе `node:20-bookworm-slim`.
База — `psql` внутри контейнера `postgres` или `DATABASE_URL` для стенда.

```bash
deploy/scripts/bluegreen.sh status                   # хосты, health, образы, контейнеры машины, комнаты, тайлы по хостам
deploy/scripts/bluegreen.sh up blue                  # первый запуск: образ blue из checkout, h1..h4 по одному
deploy/scripts/bluegreen.sh web                      # candidate → migrate --check → current, web, затем web2
deploy/scripts/bluegreen.sh release green            # совместимый релиз на green (ниже)
deploy/scripts/bluegreen.sh restart-host game-h2     # один хост, только пока остальные его цвета healthy
deploy/scripts/bluegreen.sh web --rollback           # web обратно на :previous (сначала проверка схемы)
deploy/scripts/bluegreen.sh release blue --no-build  # откат совместимого релиза: тайлы обратно на прошлый образ
deploy/scripts/bluegreen.sh up green --previous      # откат ломающего релиза: образ, живой до окна
deploy/scripts/bluegreen.sh rollback-steppe          # откат первого окна (Steppe → гексы), до переключения оболочки
```

`status` после комнат печатает тайлы этого мирового сервера по хостам (`world_tiles.host_id`, стрелка — переезд
`next_host_id`, назначенный `move`), громко предупреждает о тайлах на хостах вне карты (они не откроются) и показывает
хосты, от которых web слышал heartbeat за 30 с (комнаты и люди).

**Совместимый релиз — blue/green по тайлам.** Так выкатывается всё, что не меняет хэш карты, схему Colyseus и
`protocolV` (HW §15). `bluegreen.sh release green` выполняет по порядку:
1. `up green` — собирает образ green из текущего checkout и поднимает хосты по одному; каждый должен стать healthy;
2. `move blue green` — пишет двойника в `world_tiles.next_host_id`; каждый тайл переезжает на своём вайпе, ворота между
   цветами работают. Если в `world_tiles` есть id, которых нет в карте хостов, `move` отказывается (exit 3);
3. `wait-drained blue` — ждёт до 50 мин, пока на blue не останется ни одной комнаты `raids.status = 'running'` и ни одной
   строки `world_tiles` на blue без переезда (`next_host_id` пуст или тоже на blue: тайл, который WP-7 назначил на blue
   уже после `move`). Про такие тайлы он пишет: повторить `move blue green`;
4. `down blue` — отказывает (exit 2), пока такие тайлы есть: после него у них не было бы хоста.

Следующий релиз идёт обратно на blue. Откат — `release blue --no-build`: прошлый образ живёт в образе другого цвета.
`down` отказывается, пока цвет держит комнаты или тайлы или пока другой цвет поднят не целиком. Последний живой цвет
гасит только `--last` при пустом мире и только в окне после `lobbyCloseAt` (фаза `closing` или `deploying`: лобби закрыто,
никто не войдёт между проверкой и остановкой). До WP-7 (нет `world_tiles`) `move` и `release` отказываются с exit 4, ничего
не запустив.

**Миграции — до деплоя, через psql** (план §0.2, §3; HW §15). Только расширяющие и идемпотентные,
`SET lock_timeout = '2s'`:

```bash
deploy/scripts/migrate.sh --backup ~/backup 034 035 036 041   # дамп, psql по порядку, затем пустой diff
deploy/scripts/migrate.sh --dry-run 034                        # список и проверка файлов, ничего не применяет
deploy/scripts/migrate.sh --check-only                         # только сверка базы со schema.ts этого checkout
```

- Каждый файл применяется через `psql -v ON_ERROR_STOP=1` с `lock_timeout=2s` на каждый оператор, если файл не задаёт
  свой. Если файл упал, следующие не применяются; повтор безопасен.
- До применения скрипт ищет в файлах разрушающее: `DROP TABLE/COLUMN`, `TRUNCATE`, `DELETE FROM`, `RENAME`, смену типа
  колонки. Проверка идёт по операторам, а не по строкам (оператор может занимать несколько строк), и знает написания
  без необязательного `COLUMN`: `ALTER TABLE t DROP c`, `RENAME c TO d`, `ALTER c TYPE …`. `DROP CONSTRAINT`,
  `DROP DEFAULT` / `NOT NULL`, `ADD VALUE` и `UPDATE` разрешены — ими старые миграции переписывают CHECK и заполняют
  данные. Найдёт — отказывается (exit 2) и ничего не применяет. Проверенную разрушающую миграцию пропускает строка
  `-- migrate: destructive-ok <причина>` в файле или флаг `--allow-destructive`.
- Затем идёт `migrate` в режиме `check`: образ `spoils-migrate:candidate` этого checkout (`:current` не трогается) или
  `tsx` при `DATABASE_URL`. База должна совпасть со `schema.ts` новой сборки — пустой diff. Если diff не пустой
  (exit 2) — **web не выкатывать**: не хватает миграции или `schema.ts` не знает объекта из SQL.
- Сервис `migrate` в compose больше не делает `drizzle-kit push --force`. Режимы `MIGRATE_MODE`:
  - `additive` применяет только расширяющие операторы; так же строится и новая база с нуля. Разрушающий diff или
    таблица/колонка/enum, которых нет в `schema.ts`, останавливают деплой (exit 2) и не трогают базу. Не расширяющие
    и `ADD COLUMN … NOT NULL` без `DEFAULT` (работающая сборка не знает колонки, её INSERT упадут; identity, generated
    и serial заполняются сами), и строка с несколькими операторами (список разрешённого проверил бы только первый);
  - `check` ничего не применяет и падает на любом diff;
  - `rollback` ничего не применяет и проходит, если в базе есть всё, что читает эта (старая) сборка, и в её таблицах
    нет новых колонок `NOT NULL` без `DEFAULT` (её INSERT их не называют и упали бы); более новые объекты остаются.

  Режима force нет. Локально: `pnpm --filter web db:migrate` и `db:check` (`DATABASE_URL=…`).

**Проверка дрейфа схемы** (`scripts/db/schema-drift.sh`, `pnpm db:drift`; в CI — на каждый PR). Работает на локальном
Postgres, на двух временных базах:
- **A:** `schema.ts` + все SQL-миграции (кроме `001`, она старше базовой линии) → diff должен быть пустым. Так ловится
  объект, который есть только в SQL (индекс, CHECK, частичный уникальный индекс): иначе следующий push удалил бы его.
  Такие объекты зеркалятся в `schema.ts` через `uniqueIndex(...).where(...)` и `check(...)`;
- **B:** `schema.ts` базовой ревизии (`--base`, по умолчанию merge-base с `main`) + миграции, добавленные или
  изменённые с тех пор (и ещё не закоммиченные), каждая **дважды** → diff с текущей `schema.ts` должен быть пустым. Так
  ловится изменение схемы без SQL-миграции и неидемпотентная миграция (`migrate.sh` может прогнать файл повторно).

Один скрипт и для проверки пакета перед вливанием (первую версию написал WP-3), и для CI. Итог — `OK: no drift` или
лишние операторы и выход 1.

Переменные: `DRIFT_PG_URL` (по умолчанию `postgresql://$PGHOST:$PGPORT`, то есть `localhost:5432`) и `DRIFT_DB_PREFIX` —
префикс имён временных баз.

**Окно обслуживания — ломающий релиз** (карта, схема Colyseus, `protocolV`, раскладка; HW §15, `MAINTENANCE`). Порядок —
план §3 фаза B: миграции идут **до** закрытия лобби, чтобы их ошибка всплыла до начала окна.

```bash
# 1. За ≥ 24 ч: окно (баннер с T−24 ч, вход из лобби закрыт с T−55 мин)
deploy/scripts/maintenance.sh plan 2026-11-02T03:00:00Z
deploy/scripts/maintenance.sh schedule 2026-11-02T03:00:00Z --note "S1"   # иначе --short-notice
# 2. Миграции релиза — до T−55 мин, пока старый мир работает (они расширяющие); затем пустой diff
deploy/scripts/migrate.sh --backup ~/backup 034 035 036 041
# 3. С T−55 мин лобби закрыто; ждём пустой мир (игроки, хопы, комнаты хостов)
deploy/scripts/maintenance.sh status
deploy/scripts/maintenance.sh wait-empty
# 4. Все хосты вниз: живой цвет (его образ → spoils-game:previous) и Steppe-сервер (образ → spoils-game:steppe)
deploy/scripts/maintenance.sh stop-hosts                        # печатает цвет для новой сборки
deploy/scripts/migrate.sh --check-only                          # если после шага 2 что-то менялось
# 5. Web, затем хосты новой сборки — на ДРУГОМ цвете (прошлый релиз остаётся в своём образе)
deploy/scripts/bluegreen.sh web
deploy/scripts/bluegreen.sh up green                            # цвет из вывода stop-hosts; worldDigest = JSON веба
docker compose up -d --no-deps --force-recreate cron            # cron перечитывает deploy/cron/schedule.json
# 6. Смоук под админом (лобби для остальных закрыто), переключение оболочки iDos (deploy=true), затем:
deploy/scripts/maintenance.sh cancel
```

- **Где хранится окно.** `economy_params` под ключом `maintenance`: `{"at", "bannerFrom", "lobbyCloseAt", "note"}` (ISO
  UTC). Каждая запись и отмена — строка `admin_audit` (`maintenance.schedule` / `maintenance.cancel`,
  `admin_nickname = 'ops'`).
- **Кто читает ключ.** Web (план §5 п. 111, по умолчанию): `lib/maintenance/window.ts` (разбор и фазы, кэш 5 с),
  `GET /api/maintenance`, баннер `components/maintenance-banner.tsx` на `/play` и в оболочке iDos, закрытие лобби в
  `POST /api/world/join`. Код — ветка `wp-17-maintenance-web` от `main`; финал WP-17 влил её в `hex-world` самой веткой
  (тот же коммит, поэтому слияние `main` позже не конфликтует). В `main` она ещё не влита: для первого окна на Steppe
  её нужно влить в `main` и выкатить до первого `schedule` (шаг Влада). Мир гексов читает тот же разбор:
  `lib/world/flags.ts` (назначение тайлов, список серверов, `hexJoin`) зовёт `parseMaintenanceWindow` и
  `maintenancePhase` без кэша. В маршруте входа гекс-путь закрывает лобби сам (`hexJoin`: 503 `maintenance` с
  `lobbyCloseAt`, rejoin и админы проходят), Steppe-путь — через `worldJoinUnlessMaintenance`.
- **`schedule` без читателя отказывает.** Перед записью он спрашивает работающий web (`MAINTENANCE_READER_URL`, по
  умолчанию `http://127.0.0.1:3000/api/maintenance`). На 404 или без ответа — exit 2, в базу ничего не пишется.
  `--without-reader` записывает окно всё равно — как объявление: баннера и закрытия лобби не будет, лобби закрывают
  иначе. `MAINTENANCE_READER_URL=-` не спрашивает web: оператор сам ручается, что читатель есть. `status` печатает фазу
  записанного окна по эталонному разбору (`maintenance-plan.mjs --phase`, тот же разбор, что у читателя), громко
  предупреждает о битом значении (web прочтёт его как «окна нет») и о читателе, который отдаёт другую фазу. Тест
  `deploy-db.test.mjs` сверяет записанное окно с эталоном и с обоими читателями этого checkout
  (`lib/maintenance/window.ts` и `lib/world/flags.ts`), в CI тоже. Фазы читателя:

  | Фаза | Когда | Что происходит |
  |---|---|---|
  | `announced` | с `bannerFrom` | баннер на `/play` и в оболочке iDos (`components/maintenance-banner.tsx`, `GET /api/maintenance`); минута мира W (cron `world-event-plan`) пишет в ленту и Global всех серверов `Update on Oct 20 at 06:00 UTC: new drops close at 05:05 UTC` — раз на окно в каждом канале (`lib/maintenance/feed.ts`, план §5 п. 901: канал без строки — копию выбросила очередь Global, сервер открылся внутри окна — получает её следующей минутой) |
  | `closing` | с `lobbyCloseAt` | `POST /api/world/join` пускает только rejoin активного входа и админов (`lib/maintenance/admin.ts`: роль `admin`, без бана, сессия не старше `users.session_epoch`); остальным — 503 `maintenance` с фразой для игрока и `maintenanceAt` (старые клиенты показывают фразу как есть; тело одно на Steppe и в гексах) |
  | `deploying` | с `at` до `cancel` | лобби закрыто так же, админы делают смоук |

  Гекс-мир в `closing` по HW §15 (кто и как это читает — план §5 п. 115, по умолчанию):
  - тайлы после своего вайпа не открываются (WP-7);
  - ворота открыты только в тайл кольцом ниже и T1↔T1 (`drainGateOpen`; остальные — `GATE_STATE.DRAIN`, reserve W
    отказывает; с кольца 3 путь к T1 — через кольцо 2; план §5 п. 900);
  - в рейде показывается `Maintenance in 45:00 — leave through T1` (WP-9);
  - строка ленты `maintenance` (с `bannerFrom`, см. таблицу) доходит и в рейд бегущей строкой, если её застали хосты;
  - сервер в `/api/world/servers` — `maintenance` (WP-7).

  В `deploying` тайлы новой сборки открываются как обычно. Лобби до `cancel` закрыто для всех, кроме админов (смоук) —
  план §5 п. 112.
- **Числа окна** — `MAINTENANCE` в `packages/shared/src/world-rules.ts`. `deploy/scripts/maintenance-plan.mjs` повторяет
  их для хоста без сборки shared; тест держит их равными.
- **`wait-empty`** ждёт, пока в рейде не останется игроков, в полёте — хопов (`raid_hops`), а на blue/green-хостах —
  комнат. Пустые шарды, которые Steppe-сервер открывает каждый цикл, только показываются: войти в них нельзя.
- **`stop-hosts`** требует окно в фазе `closing` или `deploying` (после `lobbyCloseAt`: лобби закрыто) и пустой мир. В
  фазе `announced` и с битым окном (web читает его как «окна нет») он отказывается, как и `down --last` и
  `rollback-steppe`. Если подняты оба цвета (blue/green-релиз не доведён), он тоже отказывается.
- **`schedule` поверх окна.** Окно в фазе `closing` или `deploying` — это идущий деплой: новое время вернуло бы фазу в
  `announced` и открыло лобби. Без `--replace` `schedule` отказывает (exit 2) и ничего не пишет. Перенос окна в фазе
  `announced` проходит с предупреждением.

**Первое окно: Steppe → гексы.**
- **Читатель окна на Steppe.** Steppe-web должен уметь читать окно до `schedule`. Читатель — ветка
  `wp-17-maintenance-web` от `main` (в `hex-world` уже влита, в `main` — ещё нет): новые файлы `lib/maintenance/*`,
  `app/api/maintenance` и `components/maintenance-banner.tsx`, а также по одной строке в `app/api/world/join/route.ts`,
  `app/play/page.tsx` и `deploy/idos-shell/src/app.tsx`. Её вливают в `main` и выкатывают на Steppe совместимым релизом
  web (план §3 фаза A, п. 5). Старая оболочка iDos баннер не показывает: новой сборки оболочки не будет. Но закрытое
  лобби она видит — как отказ с фразой. Без читателя на web `maintenance.sh schedule` откажет (выше).
- **Checkout на VPS.** Checkout гекс-релиза на VPS нужен уже на шаге 2: в нём скрипты и миграции. После `git pull` и до
  шага 5 нельзя запускать обычный `docker compose up`: новый compose собрал бы и поднял гекс-web раньше времени. Только
  скрипты. Альтернатива — отдельный каталог для гекс-checkout; имя проекта `extract` то же.
- **Остановка Steppe-сервера.** Старый `game-server` (`extract-game-server-1`, id `world-1`, `:2567`) гасит
  `maintenance.sh stop-hosts` (через `bluegreen.sh stop-legacy`), а его образ сохраняется как `spoils-game:steppe`. Без
  этого шага он остался бы работать и ходить в новый web. `docker compose up -d --remove-orphans` его не уберёт: это
  сервис `game-server` профиля `steppe`, а не сирота.
- **Сохранение Steppe-web.** Первый `bluegreen.sh web` сохраняет работающий Steppe-web как `spoils-web:previous` и
  `spoils-web:steppe`.
- **Откат первого окна** (план §3 фаза B п. 6) — только до переключения оболочки iDos:
  1. `bluegreen.sh rollback-steppe`. Команда требует окно и пустой мир. Она гасит хосты гексов (пустые комнаты смоука
     бросаются), возвращает `spoils-web:steppe` в `:current` и перезапускает `web` и `web2`, затем поднимает Steppe-сервер
     из `spoils-game:steppe`;
  2. `maintenance.sh cancel`.

  Миграции не откатываются: они расширяющие, Steppe-web работает на расширенной базе. `spoils-migrate:current` остаётся
  гексовым (он совпадает с базой). Старый `migrate` Steppe (`drizzle-kit push --force`) **никогда не запускать**: он
  удалил бы новые таблицы. Поэтому старый compose-файл для отката не нужен. `cron` из нового checkout будет звать и
  гекс-маршруты — на Steppe-web они дают 404, это безвредно. Не делать `docker image prune -a`, пока откат возможен.
- **После переключения оболочки** — только вперёд (резервная сборка №2).

**Откат ломающего релиза гексов** (следующие окна, до переключения оболочки):
1. `bluegreen.sh down <новый цвет> --last --abandon-empty-rooms`: тайлы новой сборки уже открылись на смоуке, но игроков
   в них нет — мир пуст, окно не отменено;
2. `bluegreen.sh up <старый цвет> --no-build` — прошлый образ лежит в образе того цвета. Если цвет пересобрали —
   `up <цвет> --previous`;
3. `bluegreen.sh web --rollback`. Перед перезапуском он проверяет `MIGRATE_MODE=rollback` образом
   `spoils-migrate:previous`: в базе должно быть всё, что читает прошлый web. Затем `:current` = прошлый web. Сразу
   после первого окна `:previous` — Steppe-web (`spoils-web:steppe`): тогда `web --rollback` отказывает (exit 2), это
   откат первого окна — `rollback-steppe` (хосты, web и Steppe-сервер вместе).

**Chat LISTEN.** `DATABASE_DIRECT_URL` — прямой DSN Postgres для `LISTEN spoils_chat` (HW §11.2): через PgBouncer в
transaction-режиме LISTEN не работает. В compose он указывает на `postgres:5432`, как и `DATABASE_URL`. Если
`DATABASE_URL` когда-нибудь пойдёт через пулер, прямой DSN останется. Читает его шина чата WP-14 (`lib/chat/bus.ts`;
без него — `DATABASE_URL`). Preflight в production требует его (финал WP-17): деплой без compose не уйдёт молча в
LISTEN через пулер. Long-poll длится 25 с — меньше `proxy_read_timeout 60s` nginx.

**Адрес игрового сервера и путь хоста** (HW §5.4). Клиент подключается к `${база}${hostPath}` (`lib/colyseus.ts`
`hostUrl`): путь `/h1`…`/h4b` — из ответа входа (`raids.host_path`), база — из `GET /api/game-server`
(`NEXT_PUBLIC_GAME_SERVER_URL` или `GAME_SERVER_URL_BY_WORLD`). Поэтому база — голый `wss://game.<домен>`: путь в ней
удвоился бы (`/h1/h2`) и не дошёл бы ни до одного хоста. В production preflight web отказывает базе с путём, query или
не `ws(s)://`; `ws://` на публичный хост — предупреждение. Сборка оболочки iDos (`deploy/idos-shell/vite.config.ts`,
`game-server-url.ts`) так же отказывает `VITE_SPOILS_GAME_SERVER_URL` с путём, не `ws(s)` и `ws://` на публичный хост.
Хостов и цветов у сервера мира сколько угодно, а имя одно — `IframeConnectHosts` тайтла не меняется; второй сервер
мира — своё имя и ещё одна запись (ниже, «Второй сервер мира»).

**Реплеи на диске** (HW §13, код записи и аварийной очистки — WP-13). Оба web-контейнера монтируют один том в
`/data/replays`:
- по умолчанию это именованный том `extract_replays`;
- отдельный диск — `REPLAY_VOLUME=/mnt/replays` в `.env` и `chown -R 1001:1001 /mnt/replays` (web работает под uid 1001).

**Диск включает бюджет.** Compose задаёт `REPLAY_DIR=/data/replays` только вместе с `REPLAY_DISK_BUDGET_GB` из `.env`
(`${REPLAY_DISK_BUDGET_GB:+/data/replays}`) и передаёт бюджет web явно. Без бюджета `REPLAY_DIR` пуст, и чанки, как
раньше, лежат в базе: аварийная очистка WP-13 (с 85 % бюджета удаляются старые незакреплённые реплеи) работает только
от бюджета, а диск без неё только заполнялся бы. `REPLAY_DIR` из `.env` compose перекрывает своим значением. Без compose
`deploy/web-preflight.mjs` в production не пускает web с `REPLAY_DIR` без положительного бюджета и с каталогом, куда
web не может писать; без `REPLAY_DIR` — предупреждение «реплеи в базе».

Объём по оценке — 1,6–4,5 ГБ в сутки на полный сервер, хранение — 60 дней. Бюджет и размер тома решает Влад по замеру
WP-18 (`docs/SCALING.md` §11); до его решения реплеи остаются в базе.

**Отчёты о падении хостов** (A-10, WP-13). У всех хостов обоих цветов `CRASH_DIR=/data/crash` на одном томе `crash`
(`extract_crash`; путь на хосте — `CRASH_VOLUME`, `chown -R 1000:1000`: игровой сервер работает под uid 1000).
Умирающий процесс пишет туда отчёт, следующий запуск любого хоста отправляет его в web. Отчёт несёт id умершего хоста,
флаг в web идемпотентен. Том переживает пересоздание контейнера (`bluegreen.sh up`, `restart-host`, `release`).
Образ хоста создаёт `/data/crash` с владельцем `node`, поэтому новый именованный том доступен на запись. Без этого
каталога том создаётся от root, и запись отчёта молча не проходит.

**CI.** `scripts/ci.sh` (`pnpm check:ci`; `.github/workflows/ci.yml` на PR и на пуши в `main`/`hex-world`) выполняет
шаги по порядку; `scripts/ci.sh --only "<шаг>"` запускает один шаг:
- `shared build`, `typecheck`;
- `package tests` — пакеты по одному, `game-server` последним и с одним объявленным повтором. Его проверки по
  стенным часам (`map-boot.test.ts` «room creation on a warm map is cheap» < 100 мс, `planner.test.ts` «p95 < 1 ms»)
  иногда падают на занятой машине и проходят отдельно; настоящая регрессия падает оба раза;
- `infra tests` (`pnpm test:infra`) — скрипты деплоя на поддельных docker/psql, safe push и дрейф на базе,
  preflight web (`web-preflight.test.mjs`), адрес игрового сервера оболочки (`idos-shell-url.test.mjs`), e2e nginx +
  Colyseus на `nginx:1.28-alpine`, `nginx -t` всех файлов nginx на версии VPS (`nginx-conf.e2e.test.mjs`: `nginx:1.28`
  — на VPS nginx 1.28, `docs/IDOS_EDITION.md` §9.0.1; без единого `[warn]`) и e2e «хост → web по алиасу `web`»
  (docker). Ветка e2e для Linux (`host-gateway`, хосты слушают `0.0.0.0`) впервые пойдёт в CI GitHub: локально (macOS,
  OrbStack) работает ветка `host.docker.internal`;
- `cron registry` (`scripts/ci/cron-registry.mjs`): `schedule.json` = `vercel.json`, у каждой задачи есть маршрут;
  намеренная разница — `watch-deposits`. Итоговая сверка (финал WP-17): каждый маршрут `app/api/cron/*` — задача
  обоих файлов (маршрут без задачи никогда не запустится), отвечает на GET за `isCronAuthorized` (без него — публичная
  ручка, которая пишет), `timeoutMs` не короче `maxDuration` маршрута (иначе планировщик VPS оборвёт прогон, который
  Vercel доводит), и каждая задача — строка таблицы `knowledge/Сервисы/Cron.md`. `everyMinutes` переводится так же, как его исполняет `scheduler.mjs` (минута
  суток UTC делится на n): делители 60 — `*/n`, 60 — `0 * * * *`, целые часы, делящие сутки, — `0 */h * * *`; интервал,
  которого нет в cron (7, 45, 90 мин), — ошибка шага;
- `host map` — `deploy/scripts/host-map.sh` (все профили compose, без `.env`); тест запускает именно
  `scripts/ci.sh --only "host map"`;
- `schema drift` — дрейф схемы против базы PR;
- `idos shell` (`scripts/ci/idos-shell.mjs`) — оболочка iDos вне pnpm-workspace, поэтому `typecheck` и тесты пакетов
  её не видят. Шаг ставит её зависимости по её lockfile (`npm ci`, если `node_modules` нет), проверяет типы оболочки
  вместе с кодом web, который она собирает (`deploy/idos-shell/tsconfig.check.json`: `@/` → `apps/web/src`, React из
  web), проверяет отказ сборки адресу игрового сервера с путём хоста, `https://` и `ws://` на публичный хост, затем
  собирает её как для iDos (значения по умолчанию `vite.config.ts`). В бандле должны быть баннер окна обслуживания и
  его опрос `/api/maintenance`, база `wss://game.spoils.gg` без `/hN`, без файлов только для сайта (`landing/`,
  `og.jpg`). Прогон 18.10: OK, `dist` 17 МБ, ~20 с.

**Стенд хостов (локально, финал и доделка WP-17).** `pnpm stand:hosts` (`deploy/scripts/stand/host-crash.mjs`) поднимает
настоящий web (`next dev`, `SPOILS_HEX=1`) на своей базе (`STAND_DATABASE_URL`, по умолчанию `extract_test_stand_hosts`,
схема с нуля каждый прогон), два настоящих blue-хоста мира `eu1` (`eu1-h1`, `eu1-h2`, `WORLD_HOSTS_PER_SERVER=2`) и
green-двойник хоста одного тайла (`eu1-h1b`, `/h1b`). Часы мира сдвинуты так, чтобы лобби T1 было открыто весь прогон, а
выбранный T2 рядом с T1 вайпнулся через 8–14 минут: на него заранее пишется переезд, как его пишет `bluegreen.sh move`
(`world_tiles.next_host_id`), и на своём вайпе тайл открывается на green. Хосты стенда запущены с `GAME_TEST_HOOKS=1`:
рейдер встаёт в полукруг ворот хуком `dev_hook tp`, а не идёт к ним (план §5 п. 903). Проверки:
1. рестарт web при живых комнатах: ни одна комната не void, гость в рейде, heartbeat обоих хостов вернулся;
2. хопы зарегистрированного ветерана со снаряжением через настоящие ворота по WebSocket (`C2S.GATE`, `TRANSIT` + 4106,
   транзит-тикет в B):
   - a. T1 → T2 между хостами, web убит между reserve и commit и сразу поднят — хоп разрешается ровно один раз и
     прибывает;
   - b. T2 → T1 обратно, web убит сразу после commit (A прислал `TRANSIT`) — B без `arrive` W рейдера не ставит;
     после рестарта rejoin (`rejoinOnly`) ведёт в B, хоп `arrived` (B забирает его сам по `HOP.ARRIVE_GRACE_MS` или клиент);
   - c. T1 → T2, web убит между reserve и commit и лежит дольше `HOP.ABORT_AFTER_MS`: A бросает commit и шлёт abort, W
     после подъёма берёт abort (`aborted`) — рейдер разморожен у ворот в A со всем снаряжением, ворота пускают снова,
     второй хоп `arrived`;
   - d. обратно без сбоя; e. T1 → тайл на green: транзит-тикет с путём `/h1b`, комната B на `eu1-h1b`, хоп `arrived`;
   после каждого хопа вход рейдера активен на своей ноге, его 3 уникальных предмета `in_raid` в комнате входа, в журнале
   по 3 строки `hop` на прибывший хоп, `hop_dropped` нет; после всех — ни одной void-комнаты и void-входа;
3. `kill -9` blue-хоста без гостя и его запуск с тем же id: void только его комнаты, только его тайлы открылись на
   текущем цикле как `reopen_empty` (на нём же), комнаты и гость другого хоста не тронуты, на карте `Restarted · looted`
   только на его тайлах;
4. то же для хоста с гостем: вход гостя void (снаряжение в схроне), `me/world` — `restarted`, rejoin слышит
   `Server restarted — your gear is back in your stash`; рейдер на green обоими падениями не тронут.
Комнаты, чей цикл вайпается внутри проверки, в неё не входят (вайп — не крах).

Рестарт web на стенде жёстче, чем на VPS: web один, и W пропадает целиком; на VPS при рестарте одного контейнера хосты
ходят во второй (`web-alias.e2e.test.mjs`). Прогоны 18.10 (доделка): все 73 проверки OK за ~10 минут (из них ~6 —
ожидание вайпа тайла green); хоп a — commit после подъёма web, b — B забрал хоп сам (`arrived_by = server`), c — `aborted`,
затем второй проход; от `kill -9` хоста до пустых reopen — 5–7 с (повтор 19.10 на `48d39667` — 73/73 OK, тоже
5–7 с; в прогонах финала 18.10 — 7–16 с, так что по всем прогонам — 5–16 с: это число цитируют HW §5.5, `SCALING.md` и
база знаний); web после `kill -9` отвечает через 3 с (кэш `next dev`). Секреты и пароль рейдера генерируются на прогон
и не печатаются, всё на 127.0.0.1. Стенд на копии прода и `nginx -t` на самом VPS — репетиция WP-19 (Влад).

Тесты с базой работают на своей базе пакета, а не на общей `extract_test` (`apps/web/scripts/infra-test-db.ts`):
`DATABASE_URL` пакета, если это локальная тестовая база, иначе `extract_test_infra`. В CI
(`CI=true` / `INFRA_PG_REQUIRED=1`) без Postgres они падают, а не пропускаются.

### Мир из гексов: включение, серверы, уровни, метрики (WP-7, миграция 034)

Спека — `docs/HEX_WORLD.md` §4, §5, §7.4, §8; код — `apps/game-server/src/world/*` (хост), `apps/web/src/lib/world/*` (W).

- **Включение.** Лобби идёт в мир гексов, когда `economy_params.world_hex` = 1 (`POST /api/world/join` → `hexJoin`,
  `/api/client-config` говорит `features.hex`, `/api/world/status` описывает серверы мира). Флаг ставят руками в окне
  переключения, когда хосты уже подняты. Вне production то же делает env web `SPOILS_HEX=1`.
- **Серверы.** Мировой сервер создаётся первым опросом его хоста (`world_servers.status = 'starting'`, уровень L0
  `init`) и становится `open` с первым heartbeat комнаты; тогда же в ленту всех серверов уходит `Server EU-2 is open`
  (`server_opened`). Число хостов нового сервера — env web `WORLD_HOSTS_PER_SERVER` (по умолчанию `SERVER.HOSTS` = 4;
  локально 1), от него раскладка тайлов по хостам (`world_tiles.host_id`). Новый сервер (`eu2`) cron
  `world-event-plan` заводит сам, когда у всех открытых серверов `active_fill` ≥ 90 % 10 минут (уровень открытости не
  условие, план §5 п. 242; `draining` не считается) — строкой `starting` и
  предупреждением в логе web `new server eu2 (start its hosts)`. **Хосты нового сервера поднимает оператор, и одной командой
  это пока не делается** — что для этого нужно, сказано в «Второй сервер мира» ниже; до того `eu2` остаётся строкой
  `starting`, и лобби его не предлагает. Сервер (кроме первого) с
  `active_fill` < 10 % 6 часов уходит в `draining` сам; назад в `open` — только руками (`update world_servers set
  status = 'open' …`).
- **Второй сервер мира (`eu2`): что нужно, пока не сделано.** Решение о том, где он живёт, — за Владом (HW §5.4, SCALING
  §11). Ограничения, которые есть в коде сейчас:
  - путь хоста — суффикс его id (`GAME_SERVER_ID` = `<сервер>-h<N>[b]`, `GAME_HOST_PATH` = `/h<N>[b]`). Тайлы `eu2`
    раскладываются по `eu2-h1…h4`, а у них те же пути `/h1…/h4b`, что у `eu1`. Два сервера на одном
    `game.<домен>` не разойдутся. База адреса — голый origin: preflight web и сборка оболочки отказывают пути, так что
    `wss://game.<домен>/eu2` невозможен;
  - значит, у сервера мира своё имя: `wss://game-eu2.<домен>`. Нужны свой `server` в nginx с `location /hN/` на порты
    его хостов (копия блока `game.<домен>` из `spoils.conf`) и свой сертификат (`certbot … -d game-eu2.<домен>`). Web
    отдаёт этот адрес клиентам `eu2` через `GAME_SERVER_URL_BY_WORLD={"eu2":"wss://game-eu2.<домен>"}`
    (`GET /api/game-server?world=eu2`, `lib/game-server-pick.ts`). `eu1` остаётся на `NEXT_PUBLIC_GAME_SERVER_URL`,
    и preflight так же требует голый origin. Правило HW §5.4 «один hostname» действует внутри сервера мира: все его
    хосты и оба цвета — за одним именем;
  - iDos: новое имя — ещё одна запись в `IframeConnectHosts` тайтла (`save_blockchain`, шаг Влада). Оболочку
    пересобирать не нужно: адрес она берёт из `/api/game-server`, а `VITE_SPOILS_GAME_SERVER_URL` — запасной адрес
    `eu1`;
  - где запускать хосты. Один compose-файл держит один сервер мира (`check-hosts.mjs`), а порты хостов (`2571…2584`) и
    `WEB_API_BASE_URL=http://web:3000` записаны в `docker-compose.yml`. Для второго compose-проекта на том же VPS нужны
    другие порты, этой правки нет. На другом VPS хостам нужен доступ к web первого, а web и Postgres сейчас наружу не
    опубликованы;
  - чат нескольких серверов (`chatWorld` по `users.world_server` вместо env `SPOILS_WORLD_ID`) — отдельный шаг WP-7 ×
    WP-14 (`HEX_WORLD_PLAN.md`, WP-7 «Осталось»).
- **Уровень открытости** (L0–L3, HW §4) пересчитывается в `economy-daily` (00:05 UTC) и аварийно в минуту мира;
  смена действует с prewarm следующего цикла каждого тайла, так что тайлы открываются и запечатываются по одному на
  своих вайпах. Понижение пишет в ленту `Sector C closes — low population` (`sector_closes`). Ручная правка — каждая
  строка `world_tile_open` (публичный changelog, `source = 'override'`), запрещена в последние 14 дней сезона. Пишет
  **только аккаунт Влада** (HW §4.2): env web `WORLD_LEVEL_WRITERS` — id аккаунтов через запятую, как
  `INTEGRITY_WRITERS`; пусто — правка закрыта всем. Остальные админы видят уровни, `POST` им отвечает 403 `not_writer`.
  - админка: `GET`/`POST /api/admin/world/level` `{ serverId, level, reason }` (строка `admin_audit`; `GET` говорит
    `writer`);
  - shell: `DATABASE_URL=… WORLD_LEVEL_WRITERS=<id> apps/game-server/node_modules/.bin/tsx apps/web/scripts/world-level.ts
    eu1 1 "причина" --as <id>` — `--as` обязателен и должен быть в списке, он же пишется в `world_tile_open.by` (без
    аргументов — уровни и последние смены).
  - публичный журнал для `/season`: `GET /api/world/levels?server=eu1` (время, было → стало, источник, причина ручной
    правки; без `by`).
- **Heartbeat и void.** Хост шлёт `POST /api/world/heartbeat` раз в 5 с (unlogged `room_heartbeats`). Комната без
  heartbeat 15 минут (`SERVER.STALE_VOID_MS`) void-ится cron `void-raids` (снаряжение входа возвращается); без строки
  heartbeat — только по `ends_at` + грация. Падение хоста: его следующий старт void-ит комнаты своего `GAME_SERVER_ID`
  (`raids/void-orphans`) и открывает текущие циклы своих тайлов пустыми (`reopen_empty`, на карте `Restarted · looted`).
- **Окно обслуживания в мире гексов.** В `closing` и `deploying` (`economy_params.maintenance`) список серверов
  показывает `maintenance`, PLAY отвечает 503 всем, кроме админов (смоук после выкатки идёт под админом); цикл, чей
  prewarm в `closing`, хост не открывает — за ≤ 45 минут мир пустеет; в `deploying` тайлы снова открываются.
- **Платный выход T2.** `POST /api/world/evac` считает каналы в `tile_evac_uses` (не больше `EVAC.PAID_PER_CYCLE` на
  тайл и цикл); `use_id` канала уникален, повтор хоста засчитывается один раз (тот же вход и игрок).
- **Отряд.** Тайл дропа выбирает лидер (`POST /api/party/tile`, `parties.drop_tile`; смена лидера — снова Auto): кто бы
  из отряда ни нажал PLAY первым, дроп идёт на выбор лидера.
- **Крах хоста для игрока.** Сессия, чей вход void вместе с комнатой тайла, в лобби получает `restarted` в
  `/api/me/world` и при rejoin — `Server restarted — your gear is back in your stash`; тайл на карте — `Restarted · looted`.
- **Небо.** Погода и час тайлов — общие для мира (shared `environment.ts`, от `startedAt` комнаты): у соседей одно небо;
  час идёт по кругу в дневном окне (ночи нет).
- **Метрики** — таблица `world_metrics` (час, имя, метки → n) и строка лога `[metric] …` web:
  `tile_full_denied{tile, side, reason}` (отказ в месте: `side` — гильдия или `solo`, `reason` — `tile_full` /
  `side_full`) и `entry_limit_hit{level}` (лимит бесплатного кита). Запрос: `select name, labels, sum(n) from
  world_metrics where hour > now() - interval '1 day' group by 1, 2 order by 3 desc;`.
- **Хост без web (разработка).** Без `WEB_API_BASE_URL` хост открывает тайлы одного уровня сам, ничего не
  регистрируя: `WORLD_DEV_LEVEL` (0–3, по умолчанию 0; в production не читается).
- **Локальный мир L1 на одном хосте с живым web** (проверка WP-7, 14.10): своя база, `next dev --port 3101` с
  `SPOILS_HEX=1 WORLD_HOSTS_PER_SERVER=1 GUEST_PLAY_ENABLED=true`, хост `WORLD_SERVER_ID=eu1 GAME_SERVER_ID=eu1-h1
  GAME_HOST_PATH= GAME_SERVER_PORT=2701 WEB_API_BASE_URL=http://127.0.0.1:3101 GAME_TEST_HOOKS=1`, общие секреты
  `GAME_SERVER_HMAC_SECRET`, `SESSION_SECRET`, `CRON_SECRET` и одинаковый `WORLD_DEV_CLOCK_OFFSET_MS` у обоих. Первый
  опрос хоста заводит `eu1` на L0; `world-level.ts eu1 1 … --as <id тестового аккаунта>` (тот же id — в
  `WORLD_LEVEL_WRITERS`) поднимает до L1; новые тайлы откроются на своих prewarm
  (до 45 минут), поэтому web и хост перезапускают со сдвигом часов `scripts/load/hex-live.mts pick-offset <время
  смены>`. Затем `hex-live.mts phase-a` (входы по тайлу, выход, смерть, DTO карты, минута мира), `kill -9` хоста и его
  рестарт, `after-crash` (void-orphans, PLAY в пустой reopen), `phase-b` (платный выход на T2; приход на T2 —
  имитация до ворот WP-8).
- **Нефть T3 на живом мире (WP-10, «Готово, когда»):** свежая база (`createdb`, `db:push --force`, `036_world_events.sql`
  — представление `resource_stash_v` есть только в SQL), `scripts/load/oil-live.mts oil-plan` даёт сдвиг часов (до цикла
  T3 `3,-1` — 8 мин, тайлы маршрута `1,-1` → `2,-1` открыты) и `WORLD_PLAN_SECRET`, при котором планировщик ставит туда
  нефть; `next dev` с этими переменными, затем `oil-live.mts phase-oil` (хост в процессе, `LIVE_DB` = база web, ~35 мин):
  план кроном, строка ленты, `ANNOUNCED` и строка тайла, четверо через ворота в T3, `GUARDED` → гарнизон снят → `RUNNING`,
  спор с `[DUST]` (`CONTESTED`, spotlight, урон в обе стороны), вынос бочек T3 → T2 → T1 и эвакуация, донат до `DONE`,
  `EXPIRED` → `DONE` (оспорено обеими), очки одной строкой, r раскрыт, инварианты чистые. Регистрации идут с
  `x-real-ip` 10.10.x.y (лимит регистраций по адресу). Ход, гарнизон и удары — функциями симуляции (тест не ходит и не
  целится), как в `phase-hop`. От `oil-plan` до запуска планировщика в `phase-oil` — не больше ~3 мин (окно
  `RES_PLAN.LATE_MS` … 8 мин; больше 8 мин не выйдет — фазы тайлов `2,-1` и `3,-1`, `OIL_LEAD_MS` можно только уменьшить):
  поэтому маршруты web компилируют заранее отдельным `next dev` (запрос к каждому — и стоп), а `next dev` с планом и
  `phase-oil` запускают сразу после `oil-plan`. На машине в свопе хост в процессе замирает на десятки секунд: ворота
  отвечают `busy` / `failed` (комната не тикает, резерв истекает по `HOP.RESERVE_TTL_MS`) — скрипт жмёт ворота снова,
  но прогон надёжен только без своппинга (19.10 прошла шестая попытка из шести: первую уронил сброс keep-alive соединения
  — скрипт теперь повторяет запрос, остальные сорвали компиляция маршрутов во время окна и замирания хоста при свопе
  11,6 из 13,3 ГБ).
- **Фазы 2–3 на живом мире (WP-10, 19.10):** та же база и `next dev` с `SPOILS_HEX=1 WORLD_HOSTS_PER_SERVER=1`,
  `CRON_SECRET`, `WORLD_PLAN_SECRET` и `WORLD_DEV_CLOCK_OFFSET_MS` из `scripts/load/kinds-live.mts kinds-offset` (за 5 мин
  до цикла тайлов фазы 0); затем `kinds-live.mts phase-kinds` (хост в процессе: `WORLD_SERVER_ID=eu1 GAME_SERVER_ID=eu1-h1
  GAME_HOST_PATH= GAME_SERVER_PORT=<порт> WEB_API_BASE_URL=<web> GAME_TEST_HOOKS=1`, `LIVE_DB` = база web, ~40 мин):
  уровень 2, все семь ресурсов выпущены, четыре плана прямо в `world_events` (лаборатория T4 `-2,-1`, хранилище `3,-3`,
  металлолом `1,-2`, крушение `3,-1`), набор двора и план в комнате, рейдеры [IW] / [DUST] приходят как через ворота
  (`arriveHuman`), разбор остовов, взлом терминалов, бур и ящик хранилища, Chemist — функциями симуляции; выдачи на W
  (книга и журнал), `EXPIRED` → `DONE`, стороны, r, инварианты ресурсов.
- **UI ивентов и ресурсов глазами (WP-10):** dev-страницы `/dev/hex-events?scene=oil|oil-soon|oil-contested|water|convoy|
  scrap|crash|crash-far|vault|lab` (`?z=` — зум, `?dx=&dy=` — камера; тайл, система ивентов клиента, PlayerView, миникарта,
  HUD с пилюлями — без сервера) и `/dev/hex-resources` (тайник, окно доната, лоты рынка, строка итога — на ответах реальных
  чтений). Снимки и находки — `docs/screens/wp-10-ui/`.
- **Живой маршрут через ворота (WP-8, 15.10):** свежая база, `next dev` с `WORLD_DEV_CLOCK_OFFSET_MS` из
  `hex-live.mts hop-offset` (у всех тайлов маршрута ≥ 12 мин до вайпа), затем `hex-live.mts phase-hop` (хост в процессе,
  `LIVE_DB` = база web): PLAY на T1, ворота T1 → T2 → T3 → T2 → T1, эвакуация; проверяет `raid_hops`, `raid_legs`,
  один выход сессии, тайник и журнал переноса. PLAY ждёт, пока `eu1` станет `open` (первый heartbeat хоста).
  С `LIVE_BROWSER=1` (WP-8-finish, 19.10) затем тот же маршрут в настоящем клиенте в headless-браузере: игрок со
  снаряжением T3 (сохранённый черновик лоадаута) PLAY из лобби, от своего T1 — T1 → T2 → T3 → T2 → T1; на каждом хопе
  хост ставит его в полукруг ворот, браузер ждёт подсказку HUD `F cross to …` и жмёт F — канал, `Crossing…`, вход в B
  (`switchRoom`), `READY`; эвакуация; в конце — кроны `invariants` и `integrity` этой базы (A-13
  `transit_conservation` должен быть `ok`). Канал, сдавшийся без ответа W (`next dev` под нагрузкой) или на устаревших
  данных соседей, скрипт проверяет («снаряжение и сессия остались в A») и повторяет один раз. Env:
  `PLAYWRIGHT_CORE` (каталог с `node_modules/playwright-core`), `CHROMIUM` (бинарник браузера), `LIVE_SHOTS` (скриншоты),
  у web — `NEXT_PUBLIC_GAME_SERVER_URL=ws://127.0.0.1:<LIVE_HOST_PORT>`. `phase-browser` — только браузерная часть
  (новый хост в процессе на той же базе, комнаты открываются пустыми reopen). `next dev` компилирует маршрут при первом
  вызове и выгружает его через минуту без вызовов: reserve, ждущий компиляции, не дождётся ответа (канал сдастся —
  так и должно быть без W), поэтому скрипт дёргает без подписи все маршруты хоста (и `admin/replays/ingest`: пока он
  компилируется, `next dev` не отвечает и остальным) перед каждыми воротами. Время сессии на
  стенде со сдвигом часов считается по сумме ног (вход и выход — часы web, границы хопов — часы мира).

### Ворота и хопы (WP-8, миграция 035)

Спека — `docs/HEX_WORLD.md` §7 (§7.9 — как сделано); код — хост `apps/game-server/src/sim/gates.ts`,
`src/world/{hop,arrivals}.ts`, W `apps/web/src/lib/inventory/{hop,legs,hop-corrupt}.ts`, маршруты
`/api/raids/hop/{reserve,commit,abort,arrive,corrupt}` (HMAC, как `raids/exit`). Новых env нет: ворота включаются вместе с
миром гексов.

- **Что двигает предметы.** Только `POST /api/raids/hop/commit` (транзакция: строки `raids` A и B → хоп → запись → лоадаут
  → предметы). Ключ любого вызова — `hop_id`: повтор commit, abort после commit и rejoin отдают тот же хоп с новой подписью
  тикета. Хост без ответа держит игрока замороженным в A (скрыт, неуязвим) и повторяет commit, после
  `HOP.ABORT_AFTER_MS` — abort до однозначного ответа; таймаут игрока не размораживает никогда.
- **Логи.** `[hop] hop …: dropped N uid(s)` + алерт — commit выкинул uid, который не сошёлся (не в рейде этой комнаты, нет
  строки у не-находки; журнал `item_events.reason = 'hop_dropped'`). `[hop] hop …: snapshot from <матч A> lists uid …
  twice — refused (bad_snapshot)` + алерт — хост A прислал снимок с одним uid дважды: хоп закрыт, ничего не двинулось,
  игрок размораживается в A; признак сломанного хоста — смотреть его версию и логи. `[integrity] severity 3: hop … the snapshot does not
  add up` — B получил снимок с чужим `itemsHash` (или id) и не поставил игрока; он сообщает W (`POST /api/raids/hop/corrupt`),
  W сразу делает void сессии в B (вещи в схрон), закрывает хоп (`arrived`, `reason = corrupt`), поднимает флаг A-13
  `transit_conservation` с severity 3 и шлёт алерт `severity 3: hop … flag #…` — флаг разбирает человек (`/admin`, флаги
  целостности). `[raids/end] … arrived by hop … but the room never placed it: void` — ответ arrive потерялся, и B
  вайпнулся раньше, чем переспросил: сессия void (снаряжение в схрон), не MIA.
  `[raids/end] … hop … never reached W (… ms): session … voided` — конец A при хопе, до которого W не доходил ≥
  `HOP.ABORT_AFTER_MS`. `[raids/end] … committed here … but never arrived: MIA` — конец B. `[tiles] …: hop … claimed by the
  room` — B забрал хоп сам через `HOP.ARRIVE_GRACE_MS` (клиент не пришёл). `[gates …] hop …: W closed it before room B
  placed the session — settled there, no ticket` — W закоммитил хоп, ответ до A не дошёл, а B успела закончиться, упасть
  или отвергнуть снимок; commit или abort ответил `settled`, A отпустил игрока без перехода, клиент видит «The crossing
  closed» (план §5 п. 570). Это штатная развязка, не ошибка: итог сессии дала комната B.
- **Ночные проверки.** Инварианты `transit_conservation` (по каждому хопу за 8 дней множество uid до = после) и
  `loadout_match` (`loadouts.match_id = raid_entries.match_id` у активных сессий); детектор A-13 читает тот же расчёт
  (`detectors/loaders/transit.ts`) — в сводке он `ok`, а не `waiting` / `loader_missing`.
- **Зависшие хопы.** Reserve старше `HOP.RESERVE_TTL_MS` закрывает минута мира (`expireStaleHops`) и любой следующий вызов
  по этой сессии; посмотреть открытые: `select hop_id, entry_id, state, reserved_at, committed_at from raid_hops where state
  in ('reserved','committed') order by reserved_at;`. Хоп `committed` без `arrived` живёт до прибытия или до конца
  комнаты B: там сессия MIA, а хоп закрывается как `arrived` без `arrived_at` (`reason` `mia_unarrived` / `room_end`, при
  void комнаты B — `room_void`); такие видно запросом `select hop_id, reason, closed_at from raid_hops where state =
  'arrived' and arrived_at is null;`. Руками ничего не править: конец комнаты и void разрешают всё сами. Конец и void
  комнаты первым делом берут все её открытые хопы одним запросом в порядке `hop_id` (план §5 п. 571): `deadlock detected`
  в логе `raids/end` при встречных хопах двух комнат — признак старой сборки web.
- **Сессия.** `raid_legs` — ноги сессии (часы W), `raid_kills` — убийства всех ног; `applyExit` идёт один раз — на
  финальном выходе. `users.first_crossing_at` — квест `First crossing` сдан (стек `evac_flare` выдан).
- **`in_transit` при входе по старому тикету.** Комната отвечает `409 in_transit` на лобби- или rejoin-тикет сессии, которая
  уже ушла из неё через ворота (вернуться туда можно только по транзит-тикету хопа); клиент сам переспрашивает
  `/api/world/join {rejoinOnly}` и получает нужный тикет. W так же не повторяет ответ `raids/enter` записи после хопа
  (`already_active`, на хосте — `in_raid`). Это защита от второго рантайма с исходным лоадаутом (план §5 п. 576), не сбой.
- **Индексы рантаймов.** Комната паркует индекс ушедшей через ворота сессии, а у лимита (448) отдаёт самый старый
  паркованный новому входу (план §5 п. 579): `runtimes_left` в heartbeat у людной T1 не должен падать к нулю от одних
  уходов через ворота.

### Единый билд (iDos Games)

С 09.10 одна сборка для spoils.gg, Android и iDos (`docs/IDOS_EDITION.md` §0). Отдельного стека
`spoils-idos` больше не нужно: оболочка iDos ходит в основной web и основной game server.

**Env основного web** (`.env` на VPS, читается в рантайме, после правки `docker compose up -d web`):

- `IDOS_TITLE_IDS=8YECHSD4 8YECHSD4-DEV` — CORS + Bearer для оболочек, `/api/idos/*`, frame-ancestors.
- `IDOS_API_BASE_URL` — только если не `https://api.idosgames.com`.
- `IDOS_FRAME_ANCESTORS` — не задавать (по умолчанию idosgames.com, www и оболочки тайтлов).

**Оболочка.** `cd deploy/idos-shell && npm ci && npm run build:zip` → `deploy/idos-shell/build.zip`
(по умолчанию `https://spoils.gg`, `wss://game.spoils.gg`; адрес игрового сервера — голый `wss://`-origin без пути
хоста, сборка отказывает иначе: путь `/hN` клиент берёт из ответа входа, раздел «Адрес игрового сервера и путь хоста»). Перед заливкой: в `Blockchain.IframeConnectHosts`
тайтла добавить `spoils.gg` и `game.spoils.gg` (старые хосты оставить до конца перехода). Заливка:
`begin_build_upload` → `curl -T build.zip "<upload_url>"` → `finish_build_upload` (сначала тестовая
ссылка, потом `deploy=true`).

**Миграция 020** (связка аккаунтов): `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/020_account_link.sql`
(идемпотентна). В compose сервис `migrate` (safe push, только расширяющее) сам создаст таблицу `account_link_codes`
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
сервис `migrate` в compose создаст колонки из схемы сам). Проверка: `select count(*) from raid_exits where carried_from is not null`.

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
   дня под `s0` не мешает бонусу под `s1`, но в один день дал бы оба. **С WP-11 это делает строка `seasons`
   (`apps/web/scripts/season-start.ts`, раздел «Сезон v1» ниже), env больше не нужен.**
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
   - `REPLAY_DIR` — каталог чанков реплеев на диске; без него чанки, как раньше, в базе. Старые чанки в базе читаются
     и дальше, удаляются ретенцией. `REPLAY_DISK_BUDGET_GB` — бюджет диска реплеев: тревога на 70 %, с 85 % удаляются
     самые старые незакреплённые (закреплённые — никогда; каждое удаление — строка `admin_audit` и строка алерта).
     **Аварийное удаление работает только с бюджетом.** Без него мерой служит заполненность всего тома `REPLAY_DIR` —
     только тревога «бюджет не задан», реплеи не удаляются (иначе рост базы на том же диске стёр бы все незакреплённые
     реплеи впустую). В проде бюджет задать обязательно. Размер тома — решение Влада по замеру WP-18 (HW §13).
     **В compose (WP-17)** том уже есть у обоих web-контейнеров (`replays` → `/data/replays`, отдельный диск —
     `REPLAY_VOLUME`), а `REPLAY_DIR` compose задаёт сам и **только вместе с `REPLAY_DISK_BUDGET_GB`** из `.env`:
     без бюджета чанки остаются в базе, `REPLAY_DIR` из `.env` перекрывается. Включение дисковых реплеев — одна строка
     `REPLAY_DISK_BUDGET_GB=<ГБ>` в `.env` и `bluegreen.sh web`. Без compose preflight web в production не пускает
     `REPLAY_DIR` без бюджета (раздел «Реплеи на диске» выше).
   - `CRASH_DIR` (game server) — куда умирающий процесс пишет отчёт о падении (A-10) для следующего запуска; без него —
     временный каталог ОС внутри контейнера: переживает рестарт контейнера, но не его пересоздание. **В compose (WP-17)**
     у всех хостов `CRASH_DIR=/data/crash` на общем томе `crash` (раздел «Отчёты о падении хостов» выше).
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

### Сезон v1: движок очков (WP-11, миграция 037)
Правила — `docs/GUILD_SEASON_RULES.md` §1–§3, §5.5, §6.8, §8.6–§8.7 (что сделано — §3.1); числа — `SEASON_RULES` в
`packages/shared/src/season-rules.ts`; код — `apps/web/src/lib/season/` (`award.ts` — строки сессии, `board.ts` — доска из
журнала, `week-close.ts`, `roster-lock.ts`, `marks.ts`, `claims.ts`, `start.ts`). Совместимый релиз: схема Colyseus,
протокол и game server не меняются (адаптер одной ноги Steppe — `session-summary.ts`).
1. **До 037 — последний прогон `preseason-sweep.sql`, если ему ещё есть что переносить** (`select count(*) …` из
   раздела «Предсезон», п. 3): после 037 журнал `season_points` только дописывается — триггер отказывает любому
   `UPDATE` (кроме перепривязки `user_id` слиянием аккаунтов, `orig_user_id` и после T−21 сезона строки `lock_user_id`
   он заполняет сам) и `DELETE`.
2. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/037_season_v1.sql` — только
   расширяющая и идемпотентная (`lock_timeout 2s`): новые таблицы сезона, строка `s0` в `seasons` (предсезон с
   понедельника 12.10, без конца), колонки `season_points` (nullable), снят NOT NULL с `season_points.guild_id`, CHECK
   источников и знака компенсаций, колонки кэша `season_guild_weeks`, `economy_params.season_points_paused = 0`, триггер
   «только дописывать», отзыв `UPDATE` / `DELETE` на `season_points` у владельца таблицы (роль, которой подключается web;
   `UPDATE` колонки `user_id` возвращён — перепривязка при слиянии; у суперпользователя права не проверяются, там держит
   триггер) и одна публичная строка `season_rules_changelog` `engine` v0 → v1 для `s0` (неделя после деплоя: см. п. 4).
   Проверка отзыва: `select has_table_privilege(current_user, 'season_points', 'UPDATE'),
   has_column_privilege(current_user, 'season_points', 'user_id', 'UPDATE')` под ролью web → `f`, `t`. Затем `migrate` без `--force` — пустой diff (проверено `scripts/db/schema-drift.sh --base
   hex-world`: A и B ok). Порядок фазы A плана: `039` → `038` → `037` → деплой web.
3. Деплой web. С ним: каждая строка очков пишется, даже с 0 (`zero_reason`); недельный потолок аккаунта 3 000
   (`season_user_weeks`); доска на `/season` и во вкладке Season считается из журнала по держателям счёта (уход до T−21
   уносит очки ушедшего из счёта гильдии); эвакуация на бесплатном ките — ×0,5; PvP — только жертва легитимной гильдии
   (≥ 1 000 очков не из PvP за 7 дней) со ставкой (не бесплатный кит), в сессии ≥ 3 мин; участники ниже 5-го уровня — только
   в личный зачёт. Env `SPOILS_PRESEASON` / `SPOILS_SEASON_END` / `SPOILS_SEASON_NAME` больше не читаются (только база
   без строк `seasons`, например голая тестовая): продажа пропуска, блокировка слияний T−21, счётчики verified, `/season`
   и админка читают таблицу `seasons` (`seasonNow`), в том числе на холодном процессе; `SPOILS_SEASON_ID` остаётся id
   пропуска и фонда.
4. **Cron** (`deploy/cron/schedule.json`, `apps/web/vercel.json`; `docker compose restart cron`):
   - `season-week-close` — 00:10 UTC ежедневно, 60 с: закрывает недели, у которых прошло 24 ч 10 мин после конца
     (P-11 для прямо связанных аккаунтов, P-12 поправки PvP компенсирующими строками, кэш `season_guild_weeks`,
     дайджест `season_week_digests`), и пишет снимок доски дня `season_board_daily` (место и счёт сезона, место на доске
     недели — тренд вкладки This week и `Daily standings`). **Первый прогон после деплоя**
     закроет все прошедшие недели `s0` с 12.10: недели до строки `engine` (п. 2) — только кэш и дайджест, без
     компенсирующих строк P-11 / P-12 (их строки писал движок WP-1, GS §0.3 — правила не меняются задним числом); с недели
     после деплоя — по v1. В первый прогон дня (снимок новый) — строки ленты `season_top3` гильдий, поднявшихся на место
     1–3 (не в предсезоне): в ленту и Global через `postFeed` WP-14 (сервер — `chatWorld`, `SPOILS_WORLD_ID`; нужна 040),
     ответ cron перечисляет их в `top3`;
   - `season-roster-lock` — каждый час, 60 с: с `roster_lock_at` (T−21) один раз пишет `season_rosters` и
     `season_claims`.
5. **День запуска мира из гексов (сброс очков):** вместо `SPOILS_PRESEASON=0` —
   `DATABASE_URL=… apps/game-server/node_modules/.bin/tsx apps/web/scripts/season-start.ts --id s1 --name "Season 1 — Founders" --starts <YYYY-MM-DD> --freeze`
   (сначала `--dry-run`: печатает старт, T−21 и конец). Пишет строку changelog и конец `s0`, затем строку `seasons` S1
   (конец — старт + 100 дней, T−21, версия правил и, с `--freeze`, sha256 книги правил этого кода). Повторный запуск
   ничего не пишет. Доска S1 начинается с нуля с 00:00 UTC дня старта (процесс web видит новую строку за ≤ 30 с), `s0`
   остаётся в журнале, пропуска действуют. `SPOILS_SEASON_ID` должен совпасть с `--id` (`s1`): пропуск и фонд S1.
   Env `SPOILS_PRESEASON` менять не нужно: никто, кроме базы без строк `seasons`, его не читает (заголовок `/season` —
   тоже из таблицы).
6. **Пауза очков (GS §8.7):** `/admin/integrity` → «Пауза очков» (только `INTEGRITY_WRITERS`, причина публична —
   строка `season_rules_changelog`): новые строки пишутся с меткой `hold` и никуда не идут до Release. Снять паузу —
   «Снять паузу» (новые строки снова идут), затем «Вернуть удержанное паузой» (`release_paused`): строки, удержанные
   паузой, возвращаются в счёт все сразу, публичной строкой changelog `season_points_paused_release`; строку, которую
   за время паузы удержали по флагу, это не трогает. Пока пауза включена, возврат отказывается (`still_paused`). Hold / Release /
   Void строк гильдии или аккаунта — у флага (кнопки в строке флага и в досье гильдии; гильдия — только с флагом этой
   гильдии, аккаунт — с флагом про него), каждое действие — строка `admin_audit`. API: `POST /api/admin/season/marks`.
   Что разрешает флаг: отклонённый (`dismissed`) — только Release; Void — только по подтверждённому (`confirmed`);
   флаг стороны жертвы (A-2) берёт только строки PvP своей гильдии-убийцы от своих жертв, что бы ни выбрали; Void всей
   гильдии — санкция против неё и требует A-14 (лидер или офицер либо ≥ 3 участника с подтверждёнными флагами и улика с
   её стороны — галочка «маршруты в реплее» означает, что проверяющий видел договорённые маршруты); без A-14 — её PvP от
   одной гильдии жертв (поле «PvP от гильдии (id)», `victimGuildId`) или строки аккаунтов по их флагам. Отказ называет,
   чего не хватает.
7. Проверка: `GET /api/season/board?scope=season|week&week=current|prev` (места уникальны, `bySource` / `notCounted`,
   живой фонд `pool` в шапке, публичный топ-5 вклада `topContributors` строки), `GET /api/season/board/daily?day=YYYY-MM-DD`
   (снимок дня; без `day` — последний), `GET /api/season/board/me` (у игрока: `Weekly account limit …`, чек-лист права на
   приз, строки журнала с причинами; строка гильдии и доля — из памяти процесса на 30 с, свои строки — свежие),
   `GET /api/season/rules` (версия, sha256 кода и замороженный), `GET /api/season/digests`. Ночные инварианты
   (`/admin` → инварианты): `season_user_weeks`, `season_compensations`, `season_claims_roster`,
   `season_guild_weeks_closed`, `season_scored_items`, `season_roster_score`, `staff_points` — 0.
8. Откат web на образ до WP-11: миграцию не откатывать. Старый web пишет строки без `zero_reason` и лимита аккаунта
   под env (`SPOILS_PRESEASON`) — оставить включённым до возврата; его `UPDATE season_guild_weeks` триггер не трогает,
   но слияние аккаунтов и `preseason-sweep.sql` после 037 работают только как описано в п. 1.

### База гильдии и членство (WP-12, миграция 038)
Правила — `docs/GUILD_SEASON_RULES.md` §4–§5 (что сделано — §5.9); числа — `BASE` в `packages/shared/src/guild-base.ts`;
код — `apps/web/src/lib/guild/` (`base`, `ration`, `storage`, `members`, `holders`, `cosmetics`), доска по держателям —
`lib/season/points.ts`, game server `sim/{items,death,bag,containers}.ts` (паёк). Совместимый релиз: схема Colyseus и
протокол не меняются (паёк в рейде — бит в существующих флагах `InvItem`; скины мастерской — новые коды существующего
поля `Player.skin`, старый клиент рисует обычный вид).
1. **До деплоя:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/038_guild_base.sql`. Первая команда —
   `alter type item_state add value 'guild_store'` (вне транзакции); дальше таблицы базы, склада, пайков, истории
   членства, отложенных действий, удержания тегов, дизайнов и слотов гильдии, заказов дизайнов и печати, отметок топ-10,
   колонка `guild_members.recruit_since`, проверка `pass_unlocks_source` + `workshop` (пересоздаётся, как в 018/031/033),
   строки `economy_params` `base_cost_scale = 1` и `released_resources = null` (график фаз), затем отдельной транзакцией —
   база L1 каждой живой гильдии и открытый промежуток истории каждому участнику. Повторный запуск ничего не меняет.
   Затем `migrate` без `--force` — пустой diff (`scripts/db/schema-drift.sh --base <ветка до WP-12>` → `OK: no drift`).
   Тестовой базе после `db:push` нужен и прогон 038: `drizzle-kit push` не меняет изменённые CHECK (`guild_base_log_kind`,
   `pass_unlocks_source`).
2. **Порядок: game server, потом web.** Новый game server знает def `ration_*` и несёт паёк базовым def с битом; старый
   game server паёк из снаряжения пропустил бы (`skipped`), а web без нового сервера его уже выдаёт. Game server — через
   минуту после вайпа, как обычно; со старым web он совместим (пайков нет). Откат: сначала web, потом game server;
   миграцию не откатывать (всё новое — таблицы, nullable-колонка, значение перечисления).
3. **Два cron** — в `deploy/cron/schedule.json` и `apps/web/vercel.json`; `docker compose restart cron`.
   - `guild-recruit-term` (00:15 UTC, 60 с): ответ `{"ok": true, "recruits": N, "pending": M}` — вышедшие по сроку рекруты
     и заодно срочные отложенные действия;
   - `guild-pending` (каждые 5 мин, 60 с): ответ `{"ok": true, "pending": M, "top10": T, "officers": O, "orders": R}`:
     - `pending` — срочные отложенные действия (крупный кик и действия топ-10 после T−21 через 24 ч, роспуск через 72 ч);
       каждое исполняется на своё время `run_at` и перепроверяется (актор всё ещё в гильдии с нужным рангом), так что
       опоздавший или повторный проход ничего не портит; без задачи действие ждёт чтения гильдии или 00:15;
     - `top10` — сколько мест топ-10 отмечено в `guild_top10_marks` (M-6 «хоть раз в топ-10»; в предсезоне и после конца
       сезона 0);
     - `officers` — сколько офицеров сверх лимита уровня базы понижено (старые гильдии, см. п. 5);
     - `orders` — сколько заказов дизайнов и печати с умершим неоплаченным интентом закрыто (BP печати — назад на склад).
4. **Выпуск ресурсов и множитель цен базы (B-1, B-3)** — `/admin/params`, руками SQL не нужно. По умолчанию выпуск —
   график `RES_EVENTS.PHASE_FROM_DAY` от старта сезона (конец сезона − 100 дней; в предсезоне ничего не выпущено, шлюзы
   читаются как «любые выпущенные BP»). Задержать или открыть фазу — карточка «Выпуск ресурсов для шлюзов базы»: JSON
   `null` (график), список `["oil", …]` (эти по графику) или объект `{"oil":"2026-12-01T00:00:00Z", …}` (ровно эти, с этого
   времени); неизвестный ресурс или нечитаемое время отклоняются. Карточка «Множитель цен базы гильдии»
   (`base_cost_scale`): до старта сезона — в обе стороны, после старта — только вниз (отказ `only_down`). Каждая правка
   обоих попадает в `admin_audit` и в публичный журнал «Economy changes» (`/economy`, `/season`; для выпуска — строка на
   каждый ресурс, у которого сменилось время).
5. **Проверка:** вкладка Guild → Base открывается (уровень, склад, шлюз следующего уровня, `Asleep — donate oil` без
   нефти, паёк, склад гильдии, журнал) и раз в 15 с опрашивает `GET /api/guild/base?poll=1` (лёгкий, без косметики и
   списка вкладов; каждый 4-й опрос — полный); `/g/<TAG>` показывает уровень базы и места; `select count(*) from guild_bases` = числу живых гильдий;
   `select count(*) from guild_members m where not exists (select 1 from guild_member_history h where h.user_id = m.user_id and h.ended_at is null)` → 0;
   инвариант `guild_base` зелёный; ночной прогон целостности: `roster_churn` — `ok` (история есть), `late_spike` — `ok`
   (загрузчик зарегистрирован, строк доната до WP-10 нет). Гильдии, где офицеров больше лимита L1 (до WP-12 лимита не
   было): `select guild_id, count(*) from guild_members where role = 'officer' group by guild_id having count(*) > 3;` —
   первый проход `guild-pending` после деплоя понижает лишних (остаются старшие по вступлению, у каждого строка в чате
   гильдии `X is now Member (the base has no officer seat free)`); через 5 минут запрос пуст. Счёт доски после деплоя
   может снизиться: очки ушедших по своей воле после 038 больше не считаются (M-4); ушедших до 038 это не касается.
6. **Цены B-7 и мастерской — Влада:** дизайны (`usdCents` в `packages/shared/src/guild-designs.ts`) и плата за печать
   (`GUILD_PRINT_FEE_USD_CENTS` там же) не заданы — дизайны видны с `Price not set yet`, печать закрыта; цена — правка
   файла и деплой web. Виды базы ждут арт (`art/prompts-pending.md`), до него `Coming soon`.
7. **Удаление аккаунта (GS §5.2), шаг гильдии.** До обезличивания данных: `POST /api/admin/players/<id>/guild-exit` с телом
   `{"confirmNickname": "<ник>"}` от аккаунта из `INTEGRITY_WRITERS` (сессия админа). Ответ `{"ok": true, "guildId": …,
   "disbanded": …}`: аккаунт вышел из гильдии как ушедший сам (`guild_member_history.reason = 'account_deleted'`, без паузы,
   приглашения и заявки удалены; лидерство передано; последний участник — гильдия распущена, тег держится по M-7);
   строка `admin_audit` `account_guild_exit`. Потом — остальное удаление по запросу игрока (политика `/privacy`, раздел 7):
   обезличивание пока вручную; код и маршрут для него — доработка WP-13 до S1 (`HEX_WORLD_PLAN.md`, раздел WP-13), шаг
   гильдии остаётся первым.
8. **Старая оболочка iDos:** вкладки Base в ней нет (придёт со сборкой оболочки), в рейде паёк — обычные патроны и бинт
   (бит флагов она игнорирует, выброс пайка сервер отклоняет кодом `bound`, старый клиент молча оставляет вещь на месте:
   неизвестный код он не показывает — проверка `m.code in INV_ERR_TEXT` в `game/inventory-client.ts` есть с 03.10
   (`917f41b3`), а оболочка старше не знает схему v2 и с этим сервером не работает; пустого тоста нет). Её локальный
   `canMerge` не знает бита RATION: подсказка слияния пайка с обычными патронами может мигнуть, сервер не сливает, и
   следующий патч состояния показывает как есть.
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
   **Нагрузка** (HW §11.7): через Next.js на два процесса, 1 строка/с в Global, 500 игроков на ПК по модели HW §11.2 (250
   развёрнутых доков, 250 свёрнутых: свёрнутый опрашивает не чаще раза в 5 с) — 0,18–0,22 ядра на процесс (норма плана
   < 0,30), доставка p95 0,89–0,98 с; все 500 развёрнуты — 0,30–0,37. CPU растёт с числом развёрнутых доков (~1,2 мс CPU на
   опрос): при росте онлайна — ещё один web-процесс (работает без настройки). Повторить на стенде:
   `pnpm --filter web build && node scripts/load/chat-poll.mjs --next --clients 500 --folded 250 --db <тестовая БД>`
   (`--prof <папка>` — профили CPU процессов web).
6. Проверка: в лобби у зарегистрированного игрока уровня ≥ 3 и старше суток — док чата (ПК: слева внизу; телефон: пузырь
   в верхней панели), строка в Global приходит во второе окно другого аккаунта за ~1 с; у нового аккаунта — плашка
   `CHAT.LOCKED_NEW_LABEL`; `/admin/moderation` открывается (Жалобы, Апелляции, Санкции, Поиск, Каналы, Ники,
   Статистика). Гильдейский чат старой панели показывает перенесённые строки и пишет через новый код (в новой оболочке
   вкладка Chat панели Guild — канал Guild дока, WP-14 client). Апгрейд базы гильдии
   пишет в ленту и Global «[TAG] base reached level N» — после первой такой строки в доке появляется вкладка Feed.
   `select ckind, count(*) from chat_messages group by 1`.
7. **Оболочка iDos:** док приходит в iDos только с новой сборкой оболочки (лобби собрано в неё); собирает и загружает
   Влад. До неё в iDos работает старый гильдейский чат через обёртку.
8. Откат web на образ до WP-14: миграцию не откатывать. Старый web снова пишет в `guild_chat` и не видит строк, написанных
   после переноса.
9. **Бегущая строка в рейде (WP-14 client, мир из гексов):** без миграции и env — едет с хостами гексов (ретранслятор
   `world/feed-relay.ts`) и оболочкой №1 (`EventsMsg.ticker`, `game/feed-ticker.ts`). Хост пересылает новые строки
   `sys:<world>` из ответа `assignment` (раз в `SERVER.ASSIGNMENT_POLL_MS`) людям всех своих комнат; строки старше
   `CHAT.TICKER.DROP_OLDER_MS` по часам W не пересылаются; повтор события, склеенный W («×2»), заменяет свою строку.
   Строка едет со своим возрастом (`EventsMsg.ticker[].a`), клиент выбрасывает её через 10 с после события; порядок
   выкатки любой: старый клиент поле не читает, новый без поля считает 10 с с прихода. Время склейки (`meta.lastAt`) web
   пишет с выкатки — у строк, склеенных раньше, время остаётся временем публикации.
   Проверка: игрок в рейде на тайле, другой аккаунт апгрейдит базу гильдии — через ~2 с в центре под верхним рядом HUD
   строка «[TAG] base reached level N» (на телефоне одна мелкая строка, на ПК до трёх); на тайле со сбросом при его
   объявлении — `Supply drop incoming`; кнопка динамика в рейде → `World feed in raid` Off — строки ленты пропадают,
   строки тайла остаются. Строки ивентов (`Oil pump starts in 1:00`, `Boss is awake`) — с WP-10.
   Вкладка Chat панели Guild после вступления в гильдию и вкладка Party дока после входа в отряд (или выхода из него)
   получают канал сразу только при живом LISTEN (`DATABASE_DIRECT_URL`, `{ctx}` в `spoils_chat_ctl`); без него — не позже
   ~10 с (`CHAT.CACHE.CHANNELS_MS`).

### Конец сезона и выплаты (WP-16, миграция 041)
Правила — `docs/GUILD_SEASON_RULES.md` §7 (что сделано — §7.7); числа — `SEASON_RULES` (`REVIEW_DAYS`, `APPEAL_MS`,
`FINAL_DAYS`, `PRIZE.*`); код — `apps/web/src/lib/season/{review,final,payout}.ts`, админка `/admin/season`. **Сервер не
держит ключ Влада и ничего не отправляет в сеть**: он готовит неподписанные транзакции, подписывает и отправляет кошелёк
Влада.
1. **До деплоя web:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/041_season_payouts.sql` — новые
   таблицы `season_payouts` (со сверкой пачек `batch_tx`, `batch_at`, переносом `carried_to` и проверенным кошельком
   `wallet_checked`), `season_nft_mints`,
   `season_manifests` (`carried_to`) и `pass_unlocks_source` + `season`; идемпотентна, `lock_timeout 2s`. Проверка:
   `scripts/db/schema-drift.sh --base hex-world` — A и B ok.
2. **Env web (имена; значения — у Влада):** `SPOILS_SEASON_POOL_WALLET` (уже есть — кошелёк фонда платит SPOILS),
   `SEASON_NFT_COLLECTION` (коллекция призов Metaplex Core), `SEASON_NFT_AUTHORITY` (её update authority — кошелёк Влада,
   подписывает каждую чеканку), необязательный `SEASON_PAYOUT_RPC_URL` (для чтения blockhash, высоты, баланса фонда,
   истории кошелька фонда и самих транзакций выплат — подпись проверяется по содержимому транзакции; по умолчанию RPC
   платёжных рельсов `SOLANA_MAINNET_RPC_URL`; devnet-адрес — ссылки на `/season/results` ведут на devnet). Все три — в
   `.env.example` (блок WP-16): VPS-`.env` начинается с него. Cron `season-final` — раз в час (`vercel.json`,
   `deploy/cron/schedule.json`).
3. **Коллекция на mainnet — Влад**, один раз до T−14: `CreateCollectionV1` с его кошельком как authority (тот же
   `createCollectionIxs` из `lib/prizes/nft.ts`); адрес — в `SEASON_NFT_COLLECTION`.
4. **T−14 — прогон на devnet:** `apps/game-server/node_modules/.bin/tsx apps/web/scripts/season-payout-devnet.ts --keypair
   programs/.keys/authority.json` (только devnet, другой RPC скрипт отклоняет): коллекция, три NFT по тирам, тестовый токен и
   три перевода теми же построителями, что у сервера, затем проверка подписей так, как её делает сервер (`checkBatchTx`:
   свои транзакции приняты, подмены отклонены); в конце `dry run: OK`. `--fixtures apps/web/src/lib/season/fixtures`
   обновляет фикстуры теста `payouts-proof.test.ts`. Прогоны 15.10 — OK.
5. **T+24 ч** cron пишет черновик результатов. **T+1…T+5** — `/admin/season`, вкладка «Проверка»: у каждой гильдии мест 1–10
   отметить пункты чек-листа (рядом — данные), «Применить Z-9» по подтверждённым парам, снять гильдию по другому правилу —
   только с подтверждённым флагом и A-14. Писать могут только `INTEGRITY_WRITERS`; каждая запись — `admin_audit`.
   «Пересчитать черновик» есть только до Provisional (Provisional и Final не переписываются). Пункт 7 у мест 1–3 — ссылки
   на реплеи выбранных сессий (`/admin/replays/<матч>`): cron закрепляет их сам (до T + 30 дней), открыть и посмотреть
   каждую; ✓ без единого реплея принимается только с заметкой, почему смотреть нечего. Недельные закрепления
   реплеев (ночной cron `integrity`) идут по неделям сезона; Final снимает их у гильдий вне топ-10 (у снятых проверкой —
   оставляет), число снятых — в строке `admin_audit` `season_final` (`pinsReleased`).
6. **T+5 д** — `Provisional` (cron, когда чек-лист заполнен, или кнопка): публичный `/season/results` с хэшем
   предварительного манифеста; 72 ч на апелляции (контакт — в Official Season Rules).
7. **T+8 д** — вкладка «Final»: при добавке к фонду (посев, спонсор) — сумма в SPOILS и публичная причина. Остаток
   прошлого сезона (строки «в фонд следующего сезона» и доли `returned`) входит в фонд сам — вводить его не нужно;
   части фонда видны на вкладке и на `/season/results`, перенос — строкой changelog `prize_fund_carry`. Final отказывает
   раньше срока, в окне апелляций, при открытой апелляции, при пункте чек-листа ✗ (отмеченном и в окне апелляций) и при
   расхождении двух расчётов манифеста. После Final: строка сезона `final`, теги мест 1–3 навсегда.
8. **Выплата** — вкладка «Выплаты»: проверить кошельки получателей по санкционным спискам (Official Season Rules), отметить
   «кошельки проверены» и «Одобрить черновики» (косметика мест 4–10 выдаётся сразу); пополнить кошелёк фонда до суммы
   одобренного (`pool_short` при нехватке); «Пачка SPOILS» / «Пачка NFT» → «Подписать в кошельке» у каждой транзакции
   (кошелёк с адресом плательщика: фонд для SPOILS, authority для NFT) — подпись сама уходит в `sent` после проверки в сети:
   сервер читает транзакцию и сверяет, что это транзакция этих строк (переводы фонда ровно этих сумм на эти кошельки с
   мемо пачки; для NFT — её ассеты в коллекции). Ручное поле «id выплат + подпись» принимает только строки одной
   транзакции собранной пачки; `tx_mismatch` — подпись другой транзакции (опечатка, чужая, не та пачка), ничего не
   отмечено. «Список iDos» — доли на iDos-аккаунты: перевести в iDos и отметить `idos:<ref>`. NFT получателя с долей на
   iDos идёт на кошелёк, привязанный к его аккаунту. Удержанные (`held`): флаг Z-6 — решить флаг в `/admin/integrity`
   (cron вернёт строку в черновик), поздний кошелёк (`late_wallet`, в том числе привязанный после Final или
   перепривязанный после одобрения) — «Снять удержание» после ручной проверки: это и есть проверка, сервер запоминает
   этот кошелёк; если строка была удержана по другой причине, первое «Снять удержание» покажет `late_wallet`, второе —
   проверка. Адрес доли, сменённый после Final (`dest_changed`), — так же: «Снять удержание» после проверки нового адреса
   (сервер берёт его в строку; под другой причиной первое снятие покажет `dest_changed`). Список «Ждут вашей проверки»
   сверху — удержания, которые сами не истекают. Кошелёк не прошёл санкционные списки — «Вернуть в фонд» с причиной
   (строка уходит в фонд следующего сезона). Старый сезон (его удержания не истекают и после конца следующего) —
   `/admin/season?season=<id>`: вкладки и все кнопки работают с сезоном страницы.
   После «Подписать в кошельке» страница ждёт подтверждения сети (до ~2 мин; «ждёт подтверждения» — не повод подписывать
   снова). Если страница закрылась или подпись так и не подтвердилась — ничего не делать: строки остаются в пачке, а
   следующая «Пачка SPOILS» / «Пачка NFT» после истечения blockhash и ещё 150 блоков (~2–3 мин) сама сверит старую пачку с сетью —
   попавшие транзакции станут `sent` с их подписями, остальные войдут в новую пачку (`season_payout_reconcile` в
   `admin_audit`). Пока blockhash жив, строки пачки не пересобираются; сеть не читается — `chain_unavailable`, повторить.
9. **Через 30 дней после Final** cron переводит в `returned` то, что ждёт игрока: NFT без кошелька, доли без адреса или с
   адресом не по привязке (фонд следующего сезона: Final следующего сезона возьмёт их сам, `carried_to`); итог — строкой
   на `/season/results`. Удержания, которые ждут Влада (ручное, поздний кошелёк, флаг Z-6, адрес сменён после Final), не истекают — их нужно
   снять или вернуть в фонд вручную (решение по умолчанию, `HEX_WORLD_PLAN.md` §5 п. 526). Игрок видит свой приз, что
   он ждёт и дату возврата в «Account & payouts» → «Season prizes», а пока приз ждёт его — уведомление в лобби
   (`GET /api/season/prizes`); в поддержку можно отвечать ссылкой туда. Ночные инварианты:
   `season_payouts_manifest`, `season_nft_mints_payouts` — 0. Итоги прошлых сезонов — `/season/results?season=<id>`.
10. Откат web на образ до WP-16: миграцию не откатывать (только новые таблицы); старый web их не читает, выплаты ждут.

### Social tasks («Earn SPOILS»)

Вкладка **Earn** в листе Daily Tasks: разовые соцзадания, платят SPOILS через тот же конвейер, что и
задания дня (`spoils_grants` → Cloud Code `spoilsAward` → `ClaimQuestReward`, но квест **постоянный**, без
`CycleID`). Код: `apps/web/src/lib/idos/spoils-social{,-db}.ts`, `/api/social/tasks/**`,
`/api/social/telegram/webhook`. Включается тем же `SPOILS_REWARDS_ENABLED`; допуск тот же (связка iDos,
уровень, возраст аккаунта).

**Миграция 022:** `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f apps/web/migrations/022_social_tasks.sql`
(идемпотентна; сервис `migrate` в compose тоже создаст таблицы из схемы).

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

### Вход: email, кошелёк Solana (SIWS), iDos (миграция 043)

Три способа войти в один аккаунт (`users`):

| Способ | Где | Как |
| - | - | - |
| Email + пароль | spoils.gg, APK (второй вариант) | `POST /api/auth/register`, `POST /api/auth/login` |
| **Кошелёк Solana** (решение 21.10) | spoils.gg — «Sign in with wallet» рядом с email; APK / Seeker — главная кнопка «Connect Seeker wallet» | Sign-In With Solana, ниже |
| iDos Games | только внутри iDos (рамка `idosgames.com`, оболочка `*.idos.games`) | `POST /api/idos/session`, без изменений |

**Поток кошелька** (`apps/web/src/lib/wallet/login.ts`, клиент — `components/wallet/wallet-sign-in*.ts(x)`):

1. Лист входа открывается → `POST /api/auth/wallet/nonce` заранее берёт вызов SIWS: одноразовый nonce (10 мин) в
   таблице `wallet_login_nonces`, домен = `Host` запроса, только из `SIWS_ALLOWED_HOSTS` (иначе 400 `bad_host`),
   statement «Sign in to SPOILS with this wallet». Лимит: 20 вызовов сразу, потом 1 в 15 с на IP.
2. Кошелёк подписывает SIWS: `solana:signIn` (Phantom, Seed Vault через Mobile Wallet Adapter), иначе connect +
   `signMessage` того же текста. Только подпись — ни одной транзакции.
3. `POST /api/auth/wallet { address, message, signature }`: nonce гасится первой же попыткой (повтор подписи →
   `nonce_used`), проверяются домен, URI, сеть, statement, время, подпись ed25519. Дальше:
   - кошелёк уже привязан к аккаунту (`users.wallet_pubkey`) → вход в него (после слияния — в основной, по `merged_into`);
   - не привязан → **новый аккаунт** с этим кошельком: email-заглушка `…@wallet.invalid`, пароля нет (вход только
     кошельком), сгенерированный ник (у гостя — его гостевой ник), гостевой рейд переносится как при регистрации
     по email. Ответ `created` + `nicknamePick.until`: 24 ч на один бесплатный выбор ника
     (`POST /api/auth/wallet/nickname`, окно показывается сразу после входа; «Keep …» оставляет ник).
   Ошибки проверки считаются по IP (10 за 15 мин → пауза); новые аккаунты делят бюджет регистрации по email
   (5 на IP, потом 1 в 10 мин). Подпись кошелька засчитывается как вход для повторной проверки (re-auth).
4. Уже вошедший (не гость) → 400 `already_logged_in`: привязать кошелёк к существующему аккаунту — по-прежнему
   «Connect wallet» в меню аккаунта (`/api/wallet/link`), объединить два аккаунта — код связи (`lib/account/merge.ts`).

Правила: один кошелёк = один аккаунт (уникальный `users_wallet_pubkey_idx`; два одновременных входа одним новым
кошельком дают один аккаунт). Подпись привязки не годится для входа и наоборот (разные statement и таблицы nonce).
Аккаунт, созданный кошельком, не может отвязать кошелёк (409 `only_login`), пока не добавит email
(`POST /api/account/email`, вкладка «Email login» в «Link accounts»). При слиянии кошелёк переезжает к основному
аккаунту, если у того нет своего; email-логин переезжает к аккаунту-кошельку, если основной — он. Seeker-перк
(SGT/SKR) работает сразу после входа: `GET /api/seeker` читает `users.wallet_pubkey`.

Где что показывается: клиент определяется `lib/app-client.ts` (те же признаки, что у аналитики: UA webshell
`Solana Mobile Web Shell`, модель Seeker/Saga, cookie-подсказка `sp_pf`, display-mode TWA). На Seeker / в APK —
«Connect Seeker wallet» первой кнопкой, гость и email ниже, блок «код из iDos» на `/auth/login` скрыт. В браузере —
«Sign in with wallet» под email-кнопками и карточкой над формой на `/auth/login` и `/auth/register`. Внутри iDos
кнопок кошелька нет.

Выкатка: миграция `apps/web/migrations/043_wallet_login.sql` (расширяющая, идемпотентная) до веба; на сервере должен
быть задан `SIWS_ALLOWED_HOSTS=spoils.gg` (уже нужен для привязки кошелька). Тесты:
`TEST_DATABASE_URL=postgresql://localhost:5432/extract_test_walletauth apps/game-server/node_modules/.bin/tsx --test apps/web/src/lib/wallet/login.test.ts`
и из `apps/web`: `../game-server/node_modules/.bin/tsx --test src/lib/wallet/login-routes.test.ts`. Скриншоты —
`docs/screens/wallet-login/`.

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
- `SIWS_ALLOWED_HOSTS` — публичный домен игры; без него привязка кошелька и вход кошельком работают только на localhost (в издании iDos кошелька нет, переменная не нужна)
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
