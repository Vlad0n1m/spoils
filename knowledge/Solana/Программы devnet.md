# Solana — devnet (Anchor 0.32, `programs/`)

| Что | Адрес |
|---|---|
| `spoils_events` — события матча, kill босса, редкий экстракт (солёные хэши) | `8Jc6sbbLY7PoJ2wms33k9MzYmMBdidH96vX4nLFbqf9B` |
| `spoils_market` — SOL escrow для Core-ассетов, комиссия 5% в treasury | `3eu7K4GkLw1CA74Z4JSadBjsxZHNpaauWTtky6u52eGB` |
| Core collection предметов | `GpKomKhahD93PDJB9jhz6v32Y8oMgVKcjrBWXu2kDBhX` |
| Authority (подпись, mint payer, vault, treasury) — пополнять ~0.2 SOL ≈ 60 минтов | `AHgxhkN5Qu9T9nuV5yBaSU2oR6Xk7XA1QkrYRcUiPgNN` |

- ~~Экспорт/импорт предметов epic+ как Metaplex Core, рынок `spoils_market`, стартовый кит за SOL~~ — сняты WP-3 (лут v2,
  14.10, не выкачено): `/onchain` и `/api/onchain/*` удалены, миграция 033 уничтожает `onchain`-вещи (devnet, без
  стоимости). Программа остаётся в `programs/` как история.
- Core-минт живёт в `apps/web/src/lib/prizes/nft.ts` — для NFT призов сезона; `onchain-admin.ts` теперь только
  `create-collection` и `balance`.
- Админ: `programs/scripts/{deploy-devnet.sh,chain-admin.ts,onchain-admin.ts}`, ключи в `programs/.keys/` (gitignored).
