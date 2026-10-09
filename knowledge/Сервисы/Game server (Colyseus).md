# Game server (Colyseus 0.16) — `apps/game-server`

Авторитетная симуляция, 20 Hz. **В БД не ходит** — всё через подписанные вызовы в [[Web (Next.js)]].

- Порт :2567 (`game.spoils.gg`), :2667 (`game-idos.spoils.gg`)
- Одна комната `ROOMS.BATTLE` = шард мира. Клиенту разрешён только `joinById`. Матчмейкинга нет.
- `world/directory.ts` (шарды), `world/clock.ts`, `world/boss-schedule.ts` (`WORLD_SEED_SECRET`), `world/replay-upload.ts`
- `sim/*`: бой, NPC, боссы, лут пула, экстракт, гранаты, vision/AOI, пати, XP, события, реплеи
- Общий контракт: `packages/shared` (`@extract/shared`) — константы, экономика, схема, предметы, генератор карты.

Связи: [[Геймплей]], [[Потоки данных]]
