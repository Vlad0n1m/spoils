# iDos edition стек — `deploy/idos.compose.yml`

Второй docker-compose проект `spoils-idos` поверх основного `docker-compose.yml` (проект `extract`).

- Свой `.env.idos.local`, своя БД, своя сеть
- Web собран с `IDOS_BUILD=1` (iframe-заголовки, cross-site cookie), `IDOS_FRAME_ANCESTORS`, `IDOS_TITLE_IDS`
- Порты 3100 / 2667, `GAME_SERVER_ID=idos-world-1`
- Нужен Docker Compose ≥ 2.24.4 (`!override`)

Отдельная экономика на токене SPOILS — см. [[Экономика]], [[Платформа iDos]]. Описание: `docs/IDOS_EDITION.md`.
