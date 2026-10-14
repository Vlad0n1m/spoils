# Арт в очереди (генерация не прошла)

Промпты, которые не удалось сгенерировать (`scripts/gen-image.mjs`, OpenAI). Каждый — целевой путь, размер и команда.
Сгенерировать, уменьшить до целевого размера, положить по пути и снять отметку `art: false` у дизайна в
`packages/shared/src/guild-designs.ts`; цену ставит Влад.

## WP-12 · виды базы гильдии (слот B-7 «вид базы», L8) — 14.10, `insufficient_quota`

Стиль — как иконки лобби (`apps/web/public/lobby/menu_guilds.png` как референс): толстый чёрный контур, плоская заливка.

### gd_base_fortress — Iron Fortress
- Цель: `apps/web/public/sprites/guild/base_fortress.png`, 512×512, прозрачный фон (генерировать 1024×1024, уменьшить).
- Команда (из корня основного checkout, где `.env` с ключом):
  `node scripts/gen-image.mjs --size 1024x1024 --transparent --ref apps/web/public/lobby/menu_guilds.png --out art/raw/guild/base_fortress.png --prompt "<промпт>"`
- Промпт: Game UI illustration of a fortified guild base seen from a 3/4 top-down angle: an iron fortress camp with
  riveted steel walls, a watchtower, sandbags, oil barrels and a flagpole without a flag, in a post-apocalyptic steppe.
  Bold cartoon style with thick black outlines, flat cel shading, saturated colours, like a mobile game icon. Centered,
  no text, no characters, transparent background.

### gd_base_oasis — Desert Oasis
- Цель: `apps/web/public/sprites/guild/base_oasis.png`, 512×512, прозрачный фон (генерировать 1024×1024, уменьшить).
- Команда: как выше, `--out art/raw/guild/base_oasis.png`.
- Промпт: Game UI illustration of a guild base seen from a 3/4 top-down angle: a desert oasis outpost with sand-coloured
  canvas tents, a palm tree, a water tank, wooden crates, oil barrels and a flagpole without a flag, around a small
  pond. Bold cartoon style with thick black outlines, flat cel shading, warm saturated colours, like a mobile game icon.
  Centered, no text, no characters, transparent background.
# Промпты в очереди

Очередь картинок, которые ещё не сгенерированы (`scripts/gen-image.mjs`, ключ `OPENAI_API_KEY` из `.env`, не больше 3
параллельно, 1024x1024, quality high, чистый чёрный фон). Готовое удаляется отсюда, статус — в `art/hex/MANIFEST.md`.

15.10 (wp-art): очередь wp-art и две записи WP-12 (`gd_base_fortress`, `gd_base_oasis` → `art/raw/guild/base_*.png`)
сгенерированы. Если при мерже `wp-12-guild-base` (union) эти две записи вернутся сюда — удалить их, они готовы.

_Очередь пуста._
