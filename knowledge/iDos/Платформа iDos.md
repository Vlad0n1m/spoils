# iDos Games

- **Title** `8YECHSD4` (DEV-копия `8YECHSD4-DEV`), опубликован 2026-10-05. Токен SPOILS привязан в `CryptoCurrencies.Main`.
- Контакт: Yerasyl (Telegram).
- **MCP**: код-реестр `npx -y @idosgames/mcp`; конфиг тайтла `site.idosgames.com/api/v2/mcp` (OAuth) — в MCP-вызовах `title_id: "8YECHSD4"`.
- **Auth**: SDK → UserID + ticket → наш web проверяет `GetUsageTime`.
- **Магазин**: офферы `pay_1k` / `pay_100k` (фикс. SPOILS); сервер покупает тикетом игрока и выдаёт ящики из пула потерянного / кит / CR / титулы. `AmountUsd` для нашего токена = 0 — не использовать. Цены в центах по курсу Jupiter.
- **Фаза 2** (выплаты SPOILS, P2P на SPOILS) ждёт, пока iDos включит `ServerGrantPolicy Backed` на Main.
- **Раздача SPOILS за квесты:** как пополнить пул и как работает цепочка (проверено на DEV 09.10) — [[Раздача SPOILS из reward pool]].
- **Торговые комиссии токена (iDos, 13.10):** комиссии с покупок и продаж SPOILS идут **и когда покупают не через iDos, а напрямую через Jupiter** (в т.ч. наш обмен SOL → SPOILS в игре), и распределяются по правилам iDos — в том числе в стейкинг держателям. Проценты и доля создателя (Влада) — не знаем, спросить Yerasyl.
- Требование конкурса: «внедрение токена». Token-gate не обязателен.

Подробно: `docs/IDOS_EDITION.md`, `docs/IDOS_TOKEN_ECONOMY.md`, `docs/idos-token-research.md`.
