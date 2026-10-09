# Nginx и домены — `deploy/nginx/`

| Хост | Куда |
|---|---|
| `spoils.gg` | web :3000 (`/play`, `/onchain`, `/economy`, `/news`, `/spoils.apk` — файл с хоста) |
| `game.spoils.gg` | game server :2567 (WSS) |
| `idos.spoils.gg` | после переезда: 301 → spoils.gg, `/api/` → web :3000 (старые сборки shell) |
| `game-idos.spoils.gg` | после переезда: → game server :2567 |
| `8yechsd4.idos.games` | хостит iDos — наш [[iDos shell]] |
| `idosgames.com/app/8YECHSD4/` | страница игры на iDos (iframe) |
| `api.idosgames.com/api/v2` | iDos Client API |
| `site.idosgames.com/api/v2/mcp` | iDos Title MCP |

Конфиги: `spoils.conf`, `spoils-idos-redirect.conf` (вместо `spoils-idos.conf`, тот — для отката), `catch-all.conf`. HTTPS через certbot (`/var/www/certbot`). Всё на одном VPS.
