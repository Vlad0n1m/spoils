# Postgres 16

- Миграции: `apps/web/migrations` (001 … 040_chat; номера 031–041 распределены в `docs/HEX_WORLD_PLAN.md` §0.2; 042 — вход кошельком: wallet_login_nonces, users.nickname_pick_until), сервис `migrate` (drizzle-kit). 028 — гильдии (`docs/GUILDS.md`): guilds, guild_members, guild_invites, guild_requests, guild_chat, guild_chat_reports (с 040 не пишутся, остаются для отката на старый web), guild_cooldowns, party_requests. 029 — платёжный слой SPOILS (`docs/SPOILS_ECONOMY_V2.md` «Платёжный слой»): spoils_intents, spoils_payments, spoils_pay_splits, spoils_season_pool. 030 — гильдии за SPOILS и сезон 1 (`docs/GUILDS.md` «Сезон»): guild_create_orders, season_passes, season_points, season_guild_weeks (`season_points.guild_id` без FK: строка распущенной гильдии может уйти, очки остаются). 031 — магазин и рынок в SPOILS. 032 — предсезон (WP-1). 033 — лут v2 (WP-3). 038 — база гильдии и членство (WP-12). 039 — целостность и анти-абуз (WP-13): user_sanctions, sanction_appeals, admin_audit и др. 040 — чат (WP-14, `docs/HEX_WORLD.md` §11): chat_messages (все каналы: Global `g:<сервер>`, `guild:<id>` — гильдейский чат теперь здесь, Party, лента `sys:<сервер>`), chat_cursors, user_blocks, chat_reports, chat_channel_settings, последовательность chat_rev_seq, user_sanctions.chat_scope, users.feed_hide_name; guild_chat перенесён с теми же id (отметка guild_chat.moved_at, повторный запуск безопасен).
- Один экземпляр после переезда: игроки iDos-БД переносятся скриптом `apps/web/scripts/migrate-idos-db.ts` (dry-run, идемпотентно), стек iDos гасится.
- `account_link_codes` (код связки, 10 мин), `users.merged_into` (слитый аккаунт → основной).
- `raid_exits.carried_from` / `carried_at` — эвакуация гостя, перенесённая в аккаунт; `users.guest_origin` — гость, из которого сделан аккаунт (11.10).
- Аналитика игроков: `activity_days`, `player_origin`, `visitors`, `funnel_events` (027) → [[Аналитика игроков]]; исключения `analytics_exclude` (026).
- Мир из гексов (WP-17): миграции — **до деплоя** через `deploy/scripts/migrate.sh` (psql, `lock_timeout 2s`, отказ от
  разрушающих файлов, затем пустой diff); сервис `migrate` — safe push без `--force` (`apps/web/scripts/db-migrate.ts`:
  только расширяющее, разрушающий diff останавливает деплой). Дрейф SQL ↔ `schema.ts` ловит `scripts/db/schema-drift.sh`
  (CI и проверка пакета перед вливанием: каждая новая миграция — дважды). `DATABASE_DIRECT_URL` — прямой DSN для LISTEN чата. Окно обслуживания — ключ `economy_params.maintenance`.
  Его пишет `maintenance.sh`, читает web (`lib/maintenance/window.ts`, план §5 п. 111): баннер с T−24 ч, с T−55 мин вход
  из лобби закрыт для всех, кроме rejoin и админов, до `cancel`; мир гексов читает тот же разбор (`lib/world/flags.ts`),
  а минута мира с `bannerFrom` пишет в ленту всех серверов строку `maintenance` (раз на окно в каждом канале, план §5 п. 901). Фазу все
  читатели берут по часам мира `worldNow()` (в production — настенные, п. 904); rejoin живого входа и `cancel` покрыты
  тестами и на Steppe, и в гексах.
  Ветка `wp-17-maintenance-web` влита в `hex-world` финалом WP-17 (18.10), в `main` — ещё нет (до первого окна на
  Steppe). Без читателя `maintenance.sh schedule` отказывает (`--without-reader` — только объявление).
  `DATABASE_DIRECT_URL` читает шина чата WP-14; preflight web в production его требует. Режим `migrate` `rollback`
  проверяет, что в базе есть всё, что нужно старой сборке (откат web).
- Доступ только у [[Web (Next.js)]]. Обзор индексов: `docs/DB_REVIEW.md`.
