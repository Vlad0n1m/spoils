# Game server (Colyseus 0.16) — `apps/game-server`

Авторитетная симуляция, 20 Hz. **В БД не ходит** — всё через подписанные вызовы в [[Web (Next.js)]].

- Порт :2567 (`game.spoils.gg`), :2667 (`game-idos.spoils.gg`)
- Одна комната `ROOMS.BATTLE` = шард мира. Клиенту разрешён только `joinById`. Матчмейкинга нет.
- `world/directory.ts` (шарды), `world/clock.ts`, `world/boss-schedule.ts` (`WORLD_SEED_SECRET`), `world/replay-upload.ts`
- `sim/*`: бой, NPC, боссы, лут пула, экстракт, гранаты, vision/AOI, пати, XP, события, реплеи
- Лаг-компенсация (12.10, `sim/lag-comp.ts`): клиент шлёт в каждом инпуте `vt` — часы матча того мира, что он рисует; пули человека бьют NPC там, где их видел стрелок (откат ≤ 400 мс). Игроков (PvP) не откатываем.
- Общий контракт: `packages/shared` (`@extract/shared`) — константы, экономика, схема, предметы, генератор карты.
- Целостность (WP-13, ветка `wp-13-integrity`, влито в `hex-world`): `sim/telemetry.ts` — счётчики выхода для A-11 (σ нажатий по `seq` клиента); `rooms/message-ring.ts` — кольцо последних кадров, при падении отчёт `CrashReport` → web `POST /api/integrity/crash` (умерший процесс оставляет файл в `CRASH_DIR`, следующий запуск отправляет).

Связи: [[Геймплей]], [[Потоки данных]]
