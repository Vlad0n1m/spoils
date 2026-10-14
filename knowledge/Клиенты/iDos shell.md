# iDos shell — `deploy/idos-shell`

Vite-бандл на `@idosgames/core` 0.21.1, хостится **у iDos** на `https://8yechsd4.idos.games`. iDos требует, чтобы клиент был на их поддомене (без iframe нашего сайта).

- С 09.10 — тот же продукт, что spoils.gg: то же лобби и PixiJS клиент, логин через iDos SDK, ходит в **`spoils.gg`** и **`game.spoils.gg`** (основной стек) с `Authorization: Bearer`.
- `?donate=1` (`src/donate.tsx`) — скрытая страница Влада: донат SPOILS в пул игроков (`depositSpl` через `@idosgames/wallet` 0.6.4, подпись injected-кошельком Phantom / Solflare / Backpack — WalletConnect id у тайтла нет; Reown остаётся в зависимостях только потому, что его импортирует вход `react/solana`, и грузится лениво только на этой странице; затем `donateToUsersPool`; при сбое отчёта — «Retry report» по тому же хэшу, хэш хранится в localStorage). Только по прямой ссылке `https://8yechsd4.idos.games/?donate=1`, не во фрейме idosgames.com. См. [[Раздача SPOILS из reward pool]], путь A.
- Флаг `NEXT_PUBLIC_SPOILS_SHELL=idos` — только клиентский контекст: вместо Connect wallet ссылка на spoils.gg, карточка «Play on spoils.gg & phone» (код связки аккаунтов; с 11.10 — только после первого рейда).
- С 11.10 (FTUE): `index.html` сразу рисует лоадер (до JS); сбой загрузки чанка игры / доната или старта — карточка «Try again», а не вечный лоадер; если не загрузился даже входной модуль, через 20 с лоадер сам становится «Try again». Отказ `/api/idos/session` объясняется по коду (429 с ожиданием из Retry-After, iDos недоступен, имя занято, чужой тайтл, сессия истекла), а не «проверь соединение». LandscapeGuard в оболочке не монтируется: fullscreen + блокировку ландшафта просит сам PLAY (общий код лобби, `components/menu/drop-landscape.ts`), а телефон в портрете перед входом видит «Turn your phone sideways» и входит сам после поворота (iPhone блокировку не умеет). Во фрейме iDos нет `allow-forms`: поля Friends Add, кода связки, Add email и продажи на рынке работают кнопкой и Enter, без `<form>`.
- Вне pnpm workspace, собирается npm: `npm ci && npm run build:zip` → `build.zip`. Деплой — MCP `begin_build_upload` → curl → `finish_build_upload`.
- `Blockchain.IframeConnectHosts` тайтла: `spoils.gg`, `game.spoils.gg` (+ старые `idos.spoils.gg`, `game-idos.spoils.gg` на время перехода).
- На main нужен `IDOS_TITLE_IDS=8YECHSD4 8YECHSD4-DEV` (CORS, Bearer, `/api/idos/*`).

- WP-13 (14.10, ветка `wp-13-integrity`, не влито): сервер не требует новой сборки — после «Log out everywhere» или сброса админом и для повторного подтверждения («откройте игру из iDos») `POST /api/idos/session` проверяет тикет и отдаёт новый токен, который оболочка и так сохраняет. Новая сборка (`src/api.ts`) сохраняет токен ещё из `/api/account/reauth`, `/api/account/logout-all`, `/api/wallet/link`, `/api/idos/session` и приносит окна «Account & payouts», уведомление о санкции и «Confirm it's you».

- **Квота хранилища iDos** (~250 МБ на все версии тайтла): каждая заливка хранится, удалить версии можно только в дашборде iDos (через MCP нельзя). При «Storage quota exceeded» — удалить старые версии, оставив 1–2 последние для отката. Сборка без файлов лендинга (видео, OG-картинки) ≈ 18 МБ.

Связи: [[Платформа iDos]], [[Web (Next.js)]], [[iDos edition стек]]
