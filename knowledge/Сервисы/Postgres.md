# Postgres 16

- Миграции: `apps/web/migrations` (001 … 020_account_link), сервис `migrate` (drizzle-kit).
- Один экземпляр после переезда: игроки iDos-БД переносятся скриптом `apps/web/scripts/migrate-idos-db.ts` (dry-run, идемпотентно), стек iDos гасится.
- `account_link_codes` (код связки, 10 мин), `users.merged_into` (слитый аккаунт → основной).
- Доступ только у [[Web (Next.js)]]. Обзор индексов: `docs/DB_REVIEW.md`.
