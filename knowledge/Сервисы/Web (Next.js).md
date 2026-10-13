# Web (Next.js 15) — `apps/web`

Хозяин всего состояния: аккаунты, стэш, экономика, рынок, расчёт рейдов, всё on-chain. **Единственный, кто ходит в Postgres.** Внутри — PixiJS клиент боя (`apps/web/src/game/`).

- Порт :3000. Один билд для spoils.gg, Android и iDos shell; встраивание iDos в рантайме по `IDOS_TITLE_IDS` (CORS + Bearer для `8yechsd4.idos.games`, frame-ancestors в `middleware.ts`)
- Страницы: `/play`, `/g/<TAG>` (страница-приглашение гильдии → `/play?guild=<TAG>`), `/economy`, `/onchain`, `/news`, `/patch-notes`, `/alpha`, `/auth/*`, `/admin/*` (testers, invariants, replays, params). На телефоне ландшафт (lock + заглушка «Rotate your phone») только на `/play`, остальные страницы — и в портрете (11.10, `landscape-guard.tsx`)
- API (`src/app/api/`):
  - `auth/*`, `me`, `world/*` (join → HMAC-тикет); гость в один тап (11.10): `auth/guest` без ника сам даёт ник вида `DustyFox42`, `auth/guest/nickname` — смена ника гостем (меню аккаунта)
  - `raids/*` — вызовы от game server (HMAC)
  - `stash`, `loadout`, `trader`, `market/*` (CR-рынок)
  - `onchain/*`, `wallet/link` (SIWS), `withdraw`
  - `seeker` (SGT/SKR), `idos/*` (session, balance, shop)
  - `account/link-code`, `account/link` (код связки, слияние аккаунтов), `account/email`
  - `friends`, `party` (+ `ask` / `admit` / `deny` — «Ask to join» отряда гильдийца), `quests`, `pass`, `leaderboards`, `economy/stats`, `admin/*`, `cron/*`
  - `guild` (13.10, слой 1 `docs/GUILDS.md`): `GET /api/guild` (моя гильдия, приглашения, заявки, пауза), `POST /api/guild/<action>`
    (create, join, request, cancel-request, accept-invite, decline-invite, invite, uninvite, accept-request, decline-request,
    kick, promote, demote, transfer, leave, disband, settings, chat-delete, chat-report), `GET /api/guild/search?q=`,
    `GET /api/guild/by-tag/<TAG>` (публично), `GET|POST /api/guild/chat`. Точка Guilds едет в опросе `GET /api/party` (`guild`).
- Либы: `src/lib/{account,chain,onchain,wallet,seeker,idos,market,economy,world,pass,quests,social,guild,lobby,admin,inventory}`
- Миграция **028** `028_guilds.sql`: `guilds` (строка распущенной остаётся с `disbanded_at` — держит тег 7 дней), `guild_members`,
  `guild_invites`, `guild_requests`, `guild_chat`, `guild_chat_reports`, `guild_cooldowns`, `party_requests`. Создание гильдии —
  `credit_ledger` reason `guild_create`. Тег гильдии уходит в game server в ответе `raids/enter` (`EntryResponse.guild`).
- `deploy/web-preflight.mjs` не даёт стартовать прод без секретов.

Связи: [[Game server (Colyseus)]], [[Postgres]], [[Cron]], [[Программы devnet]], [[Платформа iDos]], [[Потоки данных]]
