# Nginx и домены — `deploy/nginx/`

| Хост | Куда |
|---|---|
| `spoils.gg` | web :3000 (`/play`, `/onchain`, `/economy`, `/news`, `/spoils.apk` — файл с хоста) |
| `game.spoils.gg` | game server :2567 (WSS) |
| `idos.spoils.gg` | iDos web :3100 |
| `game-idos.spoils.gg` | iDos game server :2667 |
| `8yechsd4.idos.games` | хостит iDos — наш [[iDos shell]] |
| `idosgames.com/app/8YECHSD4/` | страница игры на iDos (iframe) |
| `api.idosgames.com/api/v2` | iDos Client API |
| `site.idosgames.com/api/v2/mcp` | iDos Title MCP |

Конфиги: `spoils.conf`, `spoils-idos.conf`, `catch-all.conf`. HTTPS через certbot (`/var/www/certbot`). Всё на одном VPS.
