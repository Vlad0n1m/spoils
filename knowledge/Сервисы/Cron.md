# Cron — `deploy/cron/scheduler.mjs` + `schedule.json`

Дёргает `web /api/cron/*` с `Bearer CRON_SECRET` (UTC).

| Job | Когда | Что |
|---|---|---|
| void-raids | 5 мин | чистит зависшие рейды |
| watch-deposits | 10 мин | заглушка (депозиты выключены) |
| economy-daily | 00:05 | дневное обновление экономики |
| chain-events | 1 мин | очередь результатов → `spoils_events` на Solana |
| replays-retention | 03:30 | удаляет реплеи старше 90 дней (`REPLAY.RETENTION_DAYS`, с 11.10) |
| invariants | 02:40 | проверка инвариантов, алерт в `ALERT_WEBHOOK_URL` |
| retry-grants | 10 мин | повтор выдачи оплаченных, но не выданных SPOILS-интентов (пропуск, гильдия, магазин, рынок); WP-1 |
| spoils-price | 1 мин | образец курса SPOILS для защиты интентов (лут v2, WP-3); без образцов интенты в долларах не создаются |
