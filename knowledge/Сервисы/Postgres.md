# Postgres 16

- Миграции: `apps/web/migrations` (001 … 027_player_analytics), сервис `migrate` (drizzle-kit).
- Один экземпляр после переезда: игроки iDos-БД переносятся скриптом `apps/web/scripts/migrate-idos-db.ts` (dry-run, идемпотентно), стек iDos гасится.
- `account_link_codes` (код связки, 10 мин), `users.merged_into` (слитый аккаунт → основной).
- `raid_exits.carried_from` / `carried_at` — эвакуация гостя, перенесённая в аккаунт; `users.guest_origin` — гость, из которого сделан аккаунт (11.10).
- Аналитика игроков: `activity_days`, `player_origin`, `visitors`, `funnel_events` (027) → [[Аналитика игроков]]; исключения `analytics_exclude` (026).
- Доступ только у [[Web (Next.js)]]. Обзор индексов: `docs/DB_REVIEW.md`.
