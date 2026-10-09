# iDos edition стек — `deploy/idos.compose.yml` (выводится из работы)

**С 09.10 не нужен:** один билд и один бэкенд, [[iDos shell]] ходит в основной стек. Файл оставлен только для отката и чтобы погасить стек после переноса игроков (`apps/web/scripts/migrate-idos-db.ts`, runbook в `docs/OPERATIONS.md` «Единый билд»).

Как было: второй docker-compose проект `spoils-idos` поверх основного `docker-compose.yml` (проект `extract`).

- Свой `.env.idos.local`, своя БД, своя сеть
- Web собирался с `IDOS_BUILD=1` (флага больше нет в коде)
- Порты 3100 / 2667, `GAME_SERVER_ID=idos-world-1`

После переезда: `idos.spoils.gg` → 301 на spoils.gg (`/api/` проксируется в main web), `game-idos.spoils.gg` → main game server (`deploy/nginx/spoils-idos-redirect.conf`).
