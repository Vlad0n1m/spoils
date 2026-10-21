# Web (Next.js 15) — `apps/web`

Хозяин всего состояния: аккаунты, стэш, экономика, рынок, расчёт рейдов, всё on-chain. **Единственный, кто ходит в Postgres.** Внутри — PixiJS клиент боя (`apps/web/src/game/`).

- Порт :3000. Один билд для spoils.gg, Android и iDos shell; встраивание iDos в рантайме по `IDOS_TITLE_IDS` (CORS + Bearer для `8yechsd4.idos.games`, frame-ancestors в `middleware.ts`)
- Страницы: `/play`, `/g/<TAG>` (страница-приглашение гильдии → `/play?guild=<TAG>`; состав с отметками verified), `/season`
  (14.10: сезон гильдий — название, обратный отсчёт до `SPOILS_SEASON_END`, живой фонд, лидерборд гильдий топ-100 + своя, правила), `/economy`, `/news`, `/patch-notes`, `/alpha`, `/auth/*`, `/admin/*` (testers, invariants, replays, params). На телефоне ландшафт (lock + заглушка «Rotate your phone») только на `/play`, остальные страницы — и в портрете (11.10, `landscape-guard.tsx`)
- API (`src/app/api/`):
  - `auth/*`, `me`, `world/*` (join → HMAC-тикет); гость в один тап (11.10): `auth/guest` без ника сам даёт ник вида `DustyFox42`, `auth/guest/nickname` — смена ника гостем (меню аккаунта)
  - `raids/*` — вызовы от game server (HMAC)
  - `stash`, `loadout`, `trader` (WP-3 «лут v2»: `trader/repair` — ремонт за CR с привязкой, `trader/cosmetic` — CR-косметика;
    `trader/bound`, `market/*`, `stash/starter`, `onchain/*`, `idos/shop*` удалены; миграция 033 — `docs/OPERATIONS.md`)
  - `store` (14.10, магазин игры за SPOILS, `src/lib/store`): `GET /api/store` (каталог по живому курсу), `POST /api/store/buy`
    `{ product, requestId }` → интент `store`; оплата через `spoils/pay/*` или `idos/pay/*`
  - `p2p/*` (14.10, рынок игроков за SPOILS, `src/lib/p2p`): `GET /api/p2p/listings` (`?cat`, `?sort`, `?mine=1`),
    `POST /api/p2p/list|cancel|buy|release`; `buy` резервирует лот и отдаёт интент `p2p` (95 % продавцу, 5 % комиссия 50/50)
  - `wallet/link` (SIWS, привязка), `auth/wallet` + `auth/wallet/nonce` + `auth/wallet/nickname` (21.10: вход и регистрация кошельком, SIWS, `src/lib/wallet/login.ts`, миграция 042 — `docs/OPERATIONS.md` «Вход»), `withdraw`
  - `seeker` (SGT/SKR), `idos/*` (session, balance, pay)
  - `account/link-code`, `account/link` (код связки, слияние аккаунтов), `account/email`
  - `friends`, `party` (+ `ask` / `admit` / `deny` — «Ask to join» отряда гильдийца), `quests`, `pass`, `leaderboards`, `economy/stats`, `admin/*`, `cron/*`
  - `guild` (13.10, слой 1 `docs/GUILDS.md`): `GET /api/guild` (моя гильдия, приглашения, заявки, пауза), `POST /api/guild/<action>`
    (create, join, request, cancel-request, accept-invite, decline-invite, invite, uninvite, accept-request, decline-request,
    kick, promote, demote, transfer, leave, disband, settings, chat-delete, chat-report), `GET /api/guild/search?q=`,
    `GET /api/guild/by-tag/<TAG>` (публично), `GET|POST /api/guild/chat`. Точка Guilds едет в опросе `GET /api/party` (`guild`).
    С WP-14 (ветка `wp-14-chat-web`) гильдейский чат живёт в общем чате (`guild:<id>`), `/api/guild/chat` — обёртка для старой оболочки; с WP-14 client (ветка `wp-14-chat-client`) вкладка Chat панели Guild — канал Guild дока (`GuildChat` в `chat-dock.tsx`), бегущая строка рейда — `game/feed-ticker.ts` (хоп её не сбрасывает: один рейд — один тикер; выключатель в попапе динамика — только в рейде); вступление в гильдию и в отряд (и выход, и слияние аккаунтов) будит опрос чата `{ctx}` — вкладки Guild и Party приходят сразу; у склеенной строки ленты время для хостов — время склейки (`meta.lastAt`).
  - `chat` (WP-14, `docs/HEX_WORLD.md` §11, `src/lib/chat`): `GET /api/chat/poll` (long-poll ≤ 25 с всех каналов аккаунта —
    Global, Guild, Party, лента; Postgres LISTEN/NOTIFY, кольцо в памяти процесса), `POST /api/chat/{send,report,block,unblock,
    delete,appeal,settings}`, `GET /api/chat/blocks`; бейджи `chat` в `GET /api/party`; `GET|POST /api/admin/moderation`
    (страница `/admin/moderation`). Лента мира пишется `postFeed` (`src/lib/world/events.ts`). Миграция **040**
    `040_chat.sql`: `chat_messages` (+ `chat_rev_seq`), `chat_cursors`, `user_blocks`, `chat_reports`, `chat_channel_settings`,
    `user_sanctions.chat_scope`, `users.feed_hide_name`; перенос `guild_chat` с теми же id.
    С 14.10 `POST /api/guild/create` — не списание CR, а заказ за SPOILS ($10): ответ `{ intent }`, гильдия создаётся выдачей
    после оплаты (`src/lib/guild/create-pay.ts`); `GET /api/guild` отдаёт `pendingCreate`, `verified` и повторяет упавшую выдачу.
  - `season` (14.10, сезон гильдий, `src/lib/season`): `GET /api/season` (публично: сезон, фонд, лидерборд, строка своей гильдии),
    `GET /api/season/me` (пропуск, очки гильдии, неделя против лимита, вклад участников), `POST /api/season/pass` (интент пропуска $5).
    Очки начисляются в `applyExit` (`lib/season/points.ts`). Выдачи `guild_create` и `season_pass` — в `lib/spoils-pay/grants.ts`.
    С WP-11 / WP-15 (ветки `wp-11-season-engine` → `hex-world`, `wp-15-leaderboards`; не выкачено): доска v1
    `GET /api/season/{board,board/me,board/daily,rules,digests}` (`board/me?weeks=1` — строки своей гильдии за недели,
    `board/me?members=1` — вклад участников; `digests` — у недели итоги по гильдиям `guilds`),
    личная доска `GET /api/season/players`, публичные журналы `GET /api/season/changelog` (серверы — id, на странице —
    `worldServerName`); у строки доски `homeServer` — домашний сервер WP-7 (`EU-1`); `board?week=prev` в первой неделе
    сезона — `weekNo: 0` без строк; страница `/season/rules`
    (официальные правила и правила очков из книги с sha256). Сезонные виды опрашивают API через
    `components/season/use-visible-poll.ts` (первое чтение всегда, дальше — только при видимой вкладке). Клиент
    `/api/season/me` больше не опрашивает (маршрут — для старой оболочки). Как сделано — `docs/GUILD_SEASON_RULES.md` §3.1, §6.9.
  - `spoils/*` — платёжный слой SPOILS (13.10, `docs/SPOILS_ECONOMY_V2.md` «Платёжный слой», `src/lib/spoils-pay`):
    `GET /api/spoils/pay/<id>` (интент, перепроверка на чейне), `POST …/<id>/prepare` (транзакция для привязанного кошелька),
    `POST …/<id>/confirm` (`signedTx` или `signature` → проверка на чейне → выдача), `POST /api/idos/pay/<id>` (оплата с баланса
    iDos во фрейме), `GET /api/spoils/wallet` (SPOILS и SOL привязанного кошелька), `GET /api/spoils/swap/quote`,
    `POST /api/spoils/swap/build|send` (Buy SPOILS: SOL → SPOILS через Jupiter), `GET /api/spoils/pool` (призовой фонд сезона,
    публично), `GET /api/admin/spoils-pay` (только чтение, админы)
- Либы: `src/lib/{account,chain,onchain(sol.ts),prizes,wallet,seeker,idos,spoils-pay,store,p2p,market,economy,world,pass,quests,social,guild,season,lobby,admin,inventory}`
- Меню Shop (14.10): Store · Market · Traders · SPOILS. Переключатель старого меню `LEGACY_ECONOMY_UI` убран в WP-3 вместе
  со старой экономикой.
- Миграция **028** `028_guilds.sql`: `guilds` (строка распущенной остаётся с `disbanded_at` — держит тег 7 дней), `guild_members`,
  `guild_invites`, `guild_requests`, `guild_chat`, `guild_chat_reports`, `guild_cooldowns`, `party_requests`. Создание гильдии —
  `credit_ledger` reason `guild_create`. Тег гильдии уходит в game server в ответе `raids/enter` (`EntryResponse.guild`).
- Миграция **029** `029_spoils_pay.sql`: `spoils_intents` (один интент на `(reason, ref_id)`), `spoils_payments` (подпись или
  iDos-ссылка — один раз; одна не-дубликатная оплата на интент), `spoils_pay_splits` (куда ушла каждая доля), `spoils_season_pool`
  (фонд сезона: на чейне + должны из iDos). Env: `SPOILS_OWNER_WALLET`, `SPOILS_SEASON_POOL_WALLET`, `SPOILS_SEASON_ID`,
  `SOLANA_MAINNET_RPC_URL` (иначе `SEEKER_RPC_URL`, иначе публичный RPC).
- Миграция **031** `031_store_p2p.sql`: `spoils_listings` (лоты рынка за SPOILS, резерв покупателя `reserved_by/until`,
  `reserve_n`, `intent_id`), `pass_unlocks.source` += `store`. Товары магазина — без своей таблицы (интент = заказ),
  предметы `origin = primary_sale`, `lock_raids = 3`.
- Миграция **030** `030_guild_season.sql`: `guild_create_orders` (заказ гильдии за SPOILS: имя и тег держит интент `guild_create`),
  `season_passes` (пропуск, один на игрока за сезон), `season_points` (журнал очков: источник + ref уникальны, гильдия на момент
  заработка, `raw_points` до лимита), `season_guild_weeks` (очки гильдии по UTC-неделям: под лимитом + бонус verified). Env:
  `SPOILS_SEASON_END` (ISO-дата конца сезона; пусто — без отсчёта и без конца), `SPOILS_SEASON_NAME` (необязательно; s1 →
  «Season 1 — Founders»), `SPOILS_SEASON_ID` (общий с фондом).
- Миграция **032** `032_preseason.sql` (WP-1, ветка `wp-1-preseason`): `raid_entries.guild_id` — гильдия сессии (снимок при
  входе в рейд); очки сезона идут только ей и только тем же членством (выход и возврат посреди рейда — 0). Очки босса и
  PvP — только при эвакуации убийцы. Env `SPOILS_PRESEASON` (по умолчанию включён; `0` — в день запуска гексов): плашка
  предсезона на `/season`, во вкладке Season и у покупки пропуска, очки под `season_id = 's0'` (пропуск и фонд — под
  `SPOILS_SEASON_ID`); 032 один раз переносит в `s0` очки, записанные до неё; выключение флага = сброс доски для S1.
  Ручной `apps/web/scripts/preseason-sweep.sql` — только пока предсезон включён. Cron `retry-grants` — повтор выдачи
  оплаченных интентов. Правила — `docs/GUILD_SEASON_RULES.md`, выкатка — `docs/OPERATIONS.md` «Предсезон».
- `deploy/web-preflight.mjs` не даёт стартовать прод без секретов.

Связи: [[Game server (Colyseus)]], [[Postgres]], [[Cron]], [[Программы devnet]], [[Платформа iDos]], [[Потоки данных]]
- **Сезон на сайте (14.10):** `/season` (редизайн), блок сезона в первом экране главной и под ним (`components/season/season-landing.tsx`). Фонд = баланс SPOILS кошелька фонда на чейне + долг iDos (`lib/season/pool-balance.ts`). Бейдж «dev seeded 1,000,000 SPOILS» (`lib/season/seed.ts`). Калькулятор What-if (`components/season/season-what-if.tsx`): рост цены по живым котировкам Jupiter — `GET /api/season/curve` (`lib/season/curve-estimate.ts`, кэш 10 мин, выше ×10 — прочерк), с кнопкой «How does the calculator work?».
