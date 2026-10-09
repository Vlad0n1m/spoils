# iDos shell — `deploy/idos-shell`

Vite-бандл на `@idosgames/core` 0.21.1, хостится **у iDos** на `https://8yechsd4.idos.games`. iDos требует, чтобы клиент был на их поддомене (без iframe нашего сайта).

- Переиспользует лобби и PixiJS клиент, логинится через iDos SDK, ходит в `idos.spoils.gg` и `game-idos.spoils.gg`.
- Вне pnpm workspace, собирается npm, есть готовый `build.zip`. Деплой — MCP `begin_build_upload` → curl → `finish_build_upload`.
- `Blockchain.IframeConnectHosts` в конфиге тайтла должен содержать `idos.spoils.gg`, `game-idos.spoils.gg`.

Связи: [[Платформа iDos]], [[iDos edition стек]]
