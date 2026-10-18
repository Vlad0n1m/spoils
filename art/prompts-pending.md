# Промпты в очереди

Очередь картинок, которые ещё не сгенерированы (`scripts/gen-image.mjs`, ключ `OPENAI_API_KEY` из `.env`, не больше 3
параллельно, 1024x1024, quality high, чистый чёрный фон). Готовое удаляется отсюда, статус — в `art/hex/MANIFEST.md`.

15.10 (wp-art): очередь wp-art и две записи WP-12 (`gd_base_fortress`, `gd_base_oasis` → `art/raw/guild/base_*.png`)
сгенерированы. Если при мерже `wp-12-guild-base` (union) эти две записи вернутся сюда — удалить их, они готовы.

15.10 (мерж ART в `hex-world`): записи WP-12 вернулись объединением строк и удалены. Виды базы сгенерированы на чёрном
фоне (модель не умеет прозрачный), сырые 1024 px — `art/raw/guild/base_fortress.png`, `art/raw/guild/base_oasis.png`.
Осталось за WP-12, не генерация: уменьшить до 512×512 (фон — убрать или оставить, решение по виду во вкладке Base),
положить в `apps/web/public/sprites/guild/base_*.png` и снять `art: false` в `packages/shared/src/guild-designs.ts`;
цену ставит Влад.

_Очередь пуста._

18.10 (ART-WIRE): виды базы выложены — `apps/web/public/sprites/guild/base_fortress.webp`, `base_oasis.webp` (384 px, фон
вырезан), `art: false` в `guild-designs.ts` снят; запись «Осталось за WP-12» выше закрыта. Новых промптов нет.
