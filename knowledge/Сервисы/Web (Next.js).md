# Web (Next.js 15) — `apps/web`

Хозяин всего состояния: аккаунты, стэш, экономика, рынок, расчёт рейдов, всё on-chain. **Единственный, кто ходит в Postgres.** Внутри — PixiJS клиент боя (`apps/web/src/game/`).

- Порт :3000 (основной), :3100 (iDos стек)
- Страницы: `/play`, `/economy`, `/onchain`, `/wallet`, `/news`, `/patch-notes`, `/alpha`, `/auth/*`, `/admin/*` (testers, invariants, replays, params)
- API (`src/app/api/`):
  - `auth/*`, `me`, `world/*` (join → HMAC-тикет)
  - `raids/*` — вызовы от game server (HMAC)
  - `stash`, `loadout`, `trader`, `market/*` (CR-рынок)
  - `onchain/*`, `wallet/link` (SIWS), `withdraw`
  - `seeker` (SGT/SKR), `idos/*` (session, balance, shop)
  - `friends`, `party`, `quests`, `pass`, `leaderboards`, `economy/stats`, `admin/*`, `cron/*`
- Либы: `src/lib/{chain,onchain,wallet,seeker,idos,market,economy,world,pass,quests,social,lobby,admin,inventory}`
- `deploy/web-preflight.mjs` не даёт стартовать прод без секретов.

Связи: [[Game server (Colyseus)]], [[Postgres]], [[Cron]], [[Программы devnet]], [[Платформа iDos]], [[Потоки данных]]
