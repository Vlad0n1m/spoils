# Postgres 16

- Миграции: `apps/web/migrations` (001 … 030_guild_season), сервис `migrate` (drizzle-kit). 028 — гильдии (`docs/GUILDS.md`): guilds, guild_members, guild_invites, guild_requests, guild_chat, guild_chat_reports, guild_cooldowns, party_requests. 029 — платёжный слой SPOILS (`docs/SPOILS_ECONOMY_V2.md` «Платёжный слой»): spoils_intents, spoils_payments, spoils_pay_splits, spoils_season_pool. 030 — гильдии за SPOILS и сезон 1 (`docs/GUILDS.md` «Сезон»): guild_create_orders, season_passes, season_points, season_guild_weeks (`season_points.guild_id` без FK: строка распущенной гильдии может уйти, очки остаются).
- Один экземпляр после переезда: игроки iDos-БД переносятся скриптом `apps/web/scripts/migrate-idos-db.ts` (dry-run, идемпотентно), стек iDos гасится.
- `account_link_codes` (код связки, 10 мин), `users.merged_into` (слитый аккаунт → основной).
- `raid_exits.carried_from` / `carried_at` — эвакуация гостя, перенесённая в аккаунт; `users.guest_origin` — гость, из которого сделан аккаунт (11.10).
- Аналитика игроков: `activity_days`, `player_origin`, `visitors`, `funnel_events` (027) → [[Аналитика игроков]]; исключения `analytics_exclude` (026).
- Доступ только у [[Web (Next.js)]]. Обзор индексов: `docs/DB_REVIEW.md`.
