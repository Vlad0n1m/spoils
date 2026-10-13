# Web (Next.js 15) — `apps/web`

Хозяин всего состояния: аккаунты, стэш, экономика, рынок, расчёт рейдов, всё on-chain. **Единственный, кто ходит в Postgres.** Внутри — PixiJS клиент боя (`apps/web/src/game/`).

- Порт :3000. Один билд для spoils.gg, Android и iDos shell; встраивание iDos в рантайме по `IDOS_TITLE_IDS` (CORS + Bearer для `8yechsd4.idos.games`, frame-ancestors в `middleware.ts`)
- Страницы: `/play`, `/g/<TAG>` (страница-приглашение гильдии → `/play?guild=<TAG>`), `/economy`, `/onchain`, `/news`, `/patch-notes`, `/alpha`, `/auth/*`, `/admin/*` (testers, invariants, replays, params). На телефоне ландшафт (lock + заглушка «Rotate your phone») только на `/play`, остальные страницы — и в портрете (11.10, `landscape-guard.tsx`)
- API (`src/app/api/`):
  - `auth/*`, `me`, `world/*` (join → HMAC-тикет); гость в один тап (11.10): `auth/guest` без ника сам даёт ник вида `DustyFox42`, `auth/guest/nickname` — смена ника гостем (меню аккаунта)
  - `raids/*` — вызовы от game server (HMAC)
  - `stash`, `loadout`, `trader`, `market/*` (старый CR-рынок: код жив, в меню скрыт с 14.10)
  - `store` (14.10, магазин игры за SPOILS, `src/lib/store`): `GET /api/store` (каталог по живому курсу), `POST /api/store/buy`
    `{ product, requestId }` → интент `store`; оплата через `spoils/pay/*` или `idos/pay/*`
  - `p2p/*` (14.10, рынок игроков за SPOILS, `src/lib/p2p`): `GET /api/p2p/listings` (`?cat`, `?sort`, `?mine=1`),
    `POST /api/p2p/list|cancel|buy|release`; `buy` резервирует лот и отдаёт интент `p2p` (95 % продавцу, 5 % комиссия 50/50)
  - `onchain/*`, `wallet/link` (SIWS), `withdraw`
  - `seeker` (SGT/SKR), `idos/*` (session, balance, shop)
  - `account/link-code`, `account/link` (код связки, слияние аккаунтов), `account/email`
  - `friends`, `party` (+ `ask` / `admit` / `deny` — «Ask to join» отряда гильдийца), `quests`, `pass`, `leaderboards`, `economy/stats`, `admin/*`, `cron/*`
  - `guild` (13.10, слой 1 `docs/GUILDS.md`): `GET /api/guild` (моя гильдия, приглашения, заявки, пауза), `POST /api/guild/<action>`
    (create, join, request, cancel-request, accept-invite, decline-invite, invite, uninvite, accept-request, decline-request,
    kick, promote, demote, transfer, leave, disband, settings, chat-delete, chat-report), `GET /api/guild/search?q=`,
    `GET /api/guild/by-tag/<TAG>` (публично), `GET|POST /api/guild/chat`. Точка Guilds едет в опросе `GET /api/party` (`guild`).
  - `spoils/*` — платёжный слой SPOILS (13.10, `docs/SPOILS_ECONOMY_V2.md` «Платёжный слой», `src/lib/spoils-pay`):
    `GET /api/spoils/pay/<id>` (интент, перепроверка на чейне), `POST …/<id>/prepare` (транзакция для привязанного кошелька),
    `POST …/<id>/confirm` (`signedTx` или `signature` → проверка на чейне → выдача), `POST /api/idos/pay/<id>` (оплата с баланса
    iDos во фрейме), `GET /api/spoils/wallet` (SPOILS и SOL привязанного кошелька), `GET /api/spoils/swap/quote`,
    `POST /api/spoils/swap/build|send` (Buy SPOILS: SOL → SPOILS через Jupiter), `GET /api/spoils/pool` (призовой фонд сезона,
    публично), `GET /api/admin/spoils-pay` (только чтение, админы)
- Либы: `src/lib/{account,chain,onchain,wallet,seeker,idos,spoils-pay,store,p2p,market,economy,world,pass,quests,social,guild,lobby,admin,inventory}`
- Меню Shop (14.10): Store · Market · Traders · SPOILS. Переключатель старого меню — `LEGACY_ECONOMY_UI` в
  `src/lib/lobby/economy-ui.ts` (true = CR-рынок, старый iDos-магазин с ящиками/китом, ссылка On chain).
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
- `deploy/web-preflight.mjs` не даёт стартовать прод без секретов.

Связи: [[Game server (Colyseus)]], [[Postgres]], [[Cron]], [[Программы devnet]], [[Платформа iDos]], [[Потоки данных]]
