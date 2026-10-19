# Nginx и домены — `deploy/nginx/`

| Хост | Куда |
|---|---|
| `spoils.gg` | web :3000 (`/play`, `/economy`, `/news`, `/spoils.apk` — файл с хоста) |
| `game.spoils.gg` | game server :2567 (WSS) |
| `idos.spoils.gg` | после переезда: 301 → spoils.gg, `/api/` → web :3000 (старые сборки shell) |
| `game-idos.spoils.gg` | после переезда: → game server :2567 |
| `8yechsd4.idos.games` | хостит iDos — наш [[iDos shell]] |
| `idosgames.com/app/8YECHSD4/` | страница игры на iDos (iframe) |
| `api.idosgames.com/api/v2` | iDos Client API |
| `site.idosgames.com/api/v2/mcp` | iDos Title MCP |

Мир из гексов (hex-world, WP-17): `spoils.gg` → upstream `spoils_web` (два web-контейнера :3000 и :3001),
`game.spoils.gg/hN/` → хост N (`/h1/`…`/h4/` → :2571–2574, green `/h1b/`…`/h4b/` → :2581–2584; nginx срезает `/hN`),
без пути и `game-idos.spoils.gg` — upstream `game_steppe` (`:2567`, Steppe-сервер только для отката первого окна; после
переключения оболочки там 502, убрать в WP-19). Карту compose ↔ nginx проверяет `deploy/scripts/check-hosts.mjs`
(в CI — `host-map.sh`, все профили compose). Живой путь проверен e2e: `deploy/scripts/nginx-colyseus.e2e.test.mjs` —
`spoils.conf` в nginx по TLS, `joinById` и `reconnect` Colyseus 0.16 через `/h1`, `/h4b` и без пути; хост видит путь без
`/hN`. `spoils_web` переходит на другой контейнер только при ошибке соединения или таймауте (`proxy_next_upstream error
timeout`): нарочные 503 веба (экономика, `idos_unavailable`) с `http_503` выводили оба контейнера на 5 с — весь сайт 502.
Карта мира `GET /api/world/hex` (WP-7, HW §12.1) — из кэша nginx `world_hex` на 5 с: ключ и запрос наверх без cookie и
`Authorization`, `Set-Cookie` не кэшируется и не отдаётся, заголовок `X-Cache` (e2e в том же тесте).

Клиент подключается к `wss://game.spoils.gg` + путь хоста из ответа входа: база адреса (`NEXT_PUBLIC_GAME_SERVER_URL`,
`VITE_SPOILS_GAME_SERVER_URL` оболочки) — без пути, иначе `/h1/h2`; preflight web и сборка оболочки отказывают (WP-17).
`nginx -t` всех трёх файлов на версии VPS (nginx 1.28) — `deploy/scripts/nginx-conf.e2e.test.mjs`, без предупреждений.

Конфиги: `spoils.conf`, `spoils-idos-redirect.conf` (вместо `spoils-idos.conf`, тот — для отката), `catch-all.conf`. HTTPS через certbot (`/var/www/certbot`). Всё на одном VPS.

**Прод с 19.10.2026** (`docs/deploys/2026-10-19-hex-world.md`): новые `spoils.conf` и `spoils-zz-idos-redirect.conf`
стоят на VPS. Папку `/var/cache/nginx` (родителя кэша `world_hex`) пришлось создать руками: без неё `nginx -t` падает,
а CI это не ловит. После переключения `game.spoils.gg/` и `game-idos.spoils.gg` отдают 502, пока не выйдет оболочка #1.
