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

## ART-finish · дворы ивентов и декали (18.10) — не заказывались, не генерировались

Очередь, а не сбой генерации: ART-WIRE подключил только двор нефти, HW §6.6 ждёт ещё декали луж (вода) и следов аварии,
а у остальных видов двора нет земли. Генерировать — `scripts/gen-image.mjs` (стиль и `--ref` — `art/hex/STYLE.md`), сырые
файлы — в `art/hex/raw/`, игровые делает `scripts/hex-art-wire.py` (строка в `ASSETS`), подключение — `game/yard-art.ts`
(`YARD_GROUND`, `yardArt()`), рендер — WP-10. Статус после генерации — в `art/hex/MANIFEST.md`, запись отсюда удалить.

**Как рисуется земля двора (план §5 п. 706, выбор ART-finish на `/dev/yard-art`):** не на весь двор, а круглой декалью
`YARD_DECAL_PX` = 2 048 мировых px в центре двора (2 мировых px на тексель) с мягким краем (альфа спадает на внешних 30 %
радиуса — делает скрипт), поверх земли генератора: забор, проходы и дороги остаются видны. Поэтому земля двора — кадр
целиком, без забора и без чёрного поля, главное — в средней трети, к краям — просто земля; без крупных камней и
предметов, похожих на укрытия (тел у них нет — в рейде они читались бы как укрытие). Обработка в скрипте — новый вид
`ground`: весь кадр → 1 024 px WebP с круглым мягким краем (как `crop` у нефти, без вырезки забора).

Общий хвост промпта земли (подставить после «Subject: …»): `cartoon ground texture patch for a top-down shooter map,
style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines,
bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down,
no perspective, no 3/4 angle), the ground fills the whole square image edge to edge (no background, no border, no
fence, no walls), the main features in the middle third, plain ground toward the edges, no large rocks or objects that
look like obstacles, no text, no letters, no numbers.`

### yard-water — двор Water Station (`waterworks`)
- Цель: `apps/web/public/sprites/hex/yard-water.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-water.png` 1 024×1 024,
  обработка `ground`); в рейде 2 048 мировых px в центре двора.
- Команда: `node scripts/gen-image.mjs --prompt "<промпт>" --out art/hex/raw/yard-water.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png`
- Промпт: Subject: wet cracked concrete ground of a water pumping station: shallow clean blue puddles, a few round
  steel manhole covers, narrow drainage channels with running water, thin buried pipes showing through the cracks,
  dark damp patches, a little green moss in the cracks, steel grey, wet blue and moss green with lime green (#CCFF00)
  paint marks + общий хвост.

### yard-scrap — двор Scrap Yard (`scrapyard`)
- Цель: `apps/web/public/sprites/hex/yard-scrap.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-scrap.png`, `ground`).
- Команда: как выше, `--out art/hex/raw/yard-scrap.png`.
- Промпт: Subject: packed dark dirt of a scrapyard: rust-coloured stains, black oil patches, small scattered bolts,
  nuts, washers and flat bent metal scraps lying flat on the ground, tire tracks, rust red, dark brown and steel grey
  with a few lime green (#CCFF00) spray paint marks + общий хвост.

### yard-crash — место падения спутника (`crash`)
- Цель: `apps/web/public/sprites/hex/yard-crash.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-crash.png`, `ground`).
- Команда: как выше, `--out art/hex/raw/yard-crash.png`.
- Промпт: Subject: scorched earth around a satellite crash site: a shallow blackened impact crater in the middle with
  glowing orange embers at its rim, burnt grass and ash streaks radiating outward, small flat metal fragments and
  shards of solar panel glass scattered on the ground, charred brown, black and ash grey with glowing lime green
  (#CCFF00) specks + общий хвост.

### yard-vault — площадка Bank Heist (`vault`)
- Цель: `apps/web/public/sprites/hex/yard-vault.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-vault.png`, `ground`).
- Команда: как выше, `--out art/hex/raw/yard-vault.png`.
- Промпт: Subject: the cracked floor of a ruined bank: worn checkered marble tiles and concrete patches, painted
  yellow-black hazard lines, drill dust, broken glass and scorch marks, beige marble, concrete grey and dull brass
  with lime green (#CCFF00) accents + общий хвост. Без монет, слитков и купюр: на земле они читались бы как лут.

### yard-lab — площадка Serum Lab (`lab`)
- Цель: `apps/web/public/sprites/hex/yard-lab.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-lab.png`, `ground`).
- Команда: как выше, `--out art/hex/raw/yard-lab.png`.
- Промпт: Subject: a clean concrete platform of a mobile bio-laboratory: painted white and yellow safety markings,
  flat biohazard floor stencils (symbol only), spilled glowing toxic lime green (#CCFF00) liquid puddles, a few flat
  floor grates and cable runs, concrete grey and white with toxic lime green + общий хвост.

### yard-convoy — узел маршрута Supply Convoy (`convoy`)
- Цель: `apps/web/public/sprites/hex/yard-convoy.webp`, 1 024×1 024 (сырой `art/hex/raw/yard-convoy.png`, `ground`);
  в центре двора, где дорога конвоя проходит через узел двора.
- Команда: как выше, `--out art/hex/raw/yard-convoy.png`.
- Промпт: Subject: a dusty military checkpoint crossing: packed dirt with deep criss-crossing truck tire tracks,
  flat painted road arrows and a stop line, oil drips, olive drab and dusty brown with rust red and lime green
  (#CCFF00) paint marks + общий хвост.

### decal-puddle — лужи двора воды (HW §6.6)
- Цель: `apps/web/public/sprites/hex/decal-puddle.webp`, 256×256 (сырой `art/hex/raw/decal-puddle.png` 1 024×1 024,
  обработка `key`); 3–5 штук у вентилей (якоря `valve`), ~200 мировых px.
- Сначала проверить: в игре уже есть `sprites/puddle.png` (декаль карты, видна в `docs/screens/art-wire/yard-gen-*`).
  Если её вид подходит — генерировать не нужно, WP-10 берёт её.
- Команда: как выше, `--out art/hex/raw/decal-puddle.png`.
- Промпт: cartoon ground decal for a top-down shooter map, style of a premium mobile game, matching the rendering of
  the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic
  straight top-down view, isolated and centered on a pure solid black background, no text, no letters, no numbers.
  Subject: one irregular shallow puddle of clean blue water on concrete with light reflections and a thin wet dark
  rim, flat on the ground.

### decal-crash-debris — следы аварии (HW §6.6)
- Цель: `apps/web/public/sprites/hex/decal-crash-debris.webp`, 512×512 (сырой `art/hex/raw/decal-crash-debris.png`
  1 024×1 024, обработка `key`); вдоль следа падения к якорю `crash` и у терминалов, ~400 мировых px.
- Команда: как выше, `--out art/hex/raw/decal-crash-debris.png`.
- Промпт: cartoon ground decal for a top-down shooter map, style of a premium mobile game, matching the rendering of
  the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic
  straight top-down view, isolated and centered on a pure solid black background, no text, no letters, no numbers.
  Subject: a long scorched skid mark gouged into the ground with burnt grass edges, small flat twisted metal
  fragments and broken solar panel pieces along it, smoking embers, black, charred brown and steel grey with lime
  green (#CCFF00) glowing bits, everything lying flat on the ground.

### decal-tire-tracks — колея конвоя (HW §9.6, `convoyPath`)
- Цель: `apps/web/public/sprites/hex/decal-tire-tracks.webp`, 512×256, бесшовная по длине (сырой
  `art/hex/raw/decal-tire-tracks.png` 1 536×1 024 → кроп полосы, обработка новая: полоса с мягкими краями по ширине);
  `TilingSprite` вдоль дороги конвоя, 1 мировой px на тексель.
- Команда: как выше, `--size 1536x1024 --out art/hex/raw/decal-tire-tracks.png`.
- Промпт: cartoon ground decal for a top-down shooter map, style of a premium mobile game, matching the rendering of
  the reference image (not its subject): bold saturated colors, soft cel shading. Orthographic straight top-down view,
  no text, no letters, no numbers. Subject: two parallel heavy truck tire tracks with deep knobby tread prints running
  straight across the whole image from left to right, pressed into dusty dirt, seamless and repeating along the
  horizontal direction, plain dusty dirt above and below the tracks.
