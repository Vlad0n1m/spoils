# iDos edition стек — `deploy/idos.compose.yml` (выключен 09.10)

**Выключен 09.10.2026.** Один билд и один бэкенд, [[iDos shell]] ходит в основной стек (spoils.gg / game.spoils.gg). Файл оставлен только для отката.

Как было: второй docker-compose проект `spoils-idos` поверх основного `docker-compose.yml` (проект `extract`).

- Свой `.env.idos.local`, своя БД, своя сеть
- Web собирался с `IDOS_BUILD=1` (флага больше нет в коде)
- Порты 3100 / 2667, `GAME_SERVER_ID=idos-world-1`

## Переезд 09.10

- Игроки: 44 из 44 перенесены в main (`apps/web/scripts/migrate-idos-db.ts`, коллизий 0), инварианты main — ok. Runbook: `docs/OPERATIONS.md` «Единый билд».
- Контейнеры `spoils-idos-*` удалены (`compose down`), **том `spoils-idos_postgres_data` оставлен** для отката — удалить не раньше 16.10.
- nginx: `/etc/nginx/conf.d/spoils-zz-idos-redirect.conf` (из `deploy/nginx/spoils-idos-redirect.conf`): `idos.spoils.gg` → 301 на spoils.gg, `/api/` → main web, `game-idos.spoils.gg` → main game server. Старый `spoils-idos.conf` лежит в `/root/nginx-backup-20261009/spoils-idos.conf.disabled`.
- В main-postgres временная БД `idos_src` (копия iDos-БД для импорта) — удалить после проверки (`dropdb idos_src`).

## Бэкапы на VPS (`/root`)

- `extract-20261009-1333.dump` — main до переезда
- `idos-20261009-1333.dump`, `idos-20261009-1336-frozen.dump` — iDos-БД (второй снят после остановки web/game/cron)
- `env-backup-20261009-1333/` — `.env` и `.env.idos.local` до правок
- `nginx-backup-20261009/` — конфиги nginx до переключения

Откат: вернуть `spoils-idos.conf`, убрать redirect-конфиг, `docker compose -p spoils-idos --env-file .env.idos.local -f docker-compose.yml -f deploy/idos.compose.yml up -d`, на iDos задеплоить прошлую сборку `bld65f1f7f4ca31421ead88c44a051ae25d`.
