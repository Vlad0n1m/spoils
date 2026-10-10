# iDos shell — `deploy/idos-shell`

Vite-бандл на `@idosgames/core` 0.21.1, хостится **у iDos** на `https://8yechsd4.idos.games`. iDos требует, чтобы клиент был на их поддомене (без iframe нашего сайта).

- С 09.10 — тот же продукт, что spoils.gg: то же лобби и PixiJS клиент, логин через iDos SDK, ходит в **`spoils.gg`** и **`game.spoils.gg`** (основной стек) с `Authorization: Bearer`.
- `?donate=1` (`src/donate.tsx`) — скрытая страница Влада: донат SPOILS в пул игроков (`depositSpl` через `@idosgames/wallet` 0.6.4, подпись injected-кошельком Phantom / Solflare / Backpack — WalletConnect id у тайтла нет; Reown остаётся в зависимостях только потому, что его импортирует вход `react/solana`, и грузится лениво только на этой странице; затем `donateToUsersPool`; при сбое отчёта — «Retry report» по тому же хэшу, хэш хранится в localStorage). Только по прямой ссылке `https://8yechsd4.idos.games/?donate=1`, не во фрейме idosgames.com. См. [[Раздача SPOILS из reward pool]], путь A.
- Флаг `NEXT_PUBLIC_SPOILS_SHELL=idos` — только клиентский контекст: вместо Connect wallet ссылка на spoils.gg, карточка «Play on spoils.gg & phone» (код связки аккаунтов).
- Вне pnpm workspace, собирается npm: `npm ci && npm run build:zip` → `build.zip`. Деплой — MCP `begin_build_upload` → curl → `finish_build_upload`.
- `Blockchain.IframeConnectHosts` тайтла: `spoils.gg`, `game.spoils.gg` (+ старые `idos.spoils.gg`, `game-idos.spoils.gg` на время перехода).
- На main нужен `IDOS_TITLE_IDS=8YECHSD4 8YECHSD4-DEV` (CORS, Bearer, `/api/idos/*`).

Связи: [[Платформа iDos]], [[Web (Next.js)]], [[iDos edition стек]]
