# Промпты в очереди (нет кредитов OpenAI)

14.10, агент ассетов (ветка `wp-art`): после 3 картинок API ответил `429 credit_balance_exhausted`.
Запуск — из корня репо, ключ из `.env` (`OPENAI_API_KEY`). Не больше 3 генераций параллельно.
После каждой: `sips -s format jpeg -s formatOptions 75 -Z 256 art/hex/raw/<name>.png --out art/hex/preview/<name>.jpg`,
посмотреть превью, статус обновить в `art/hex/MANIFEST.md`.

Все: размер `1024x1024`, качество `high`, чистый чёрный фон (прозрачность модель не умеет).

## `event-scrap`

- путь: `art/hex/raw/event-scrap.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon scrapyard game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a heap of rusty crushed car wrecks stacked on each other with bent metal sheets, old tires, pipes and gears, rust red, steel grey and black with lime green (#CCFF00) accents, small patch of oily dirt under it

```bash
node scripts/gen-image.mjs --prompt "cartoon scrapyard game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a heap of rusty crushed car wrecks stacked on each other with bent metal sheets, old tires, pipes and gears, rust red, steel grey and black with lime green (#CCFF00) accents, small patch of oily dirt under it" --out art/hex/raw/event-scrap.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `event-electronics`

- путь: `art/hex/raw/event-electronics.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon crashed satellite game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a broken satellite with bent solar panel wings half buried in a small smoking crater, sparking cut wires, glowing lime green (#CCFF00) circuit lights, a thin plume of grey smoke, steel grey and dark blue panels with rust red details, small patch of scorched earth under it

```bash
node scripts/gen-image.mjs --prompt "cartoon crashed satellite game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a broken satellite with bent solar panel wings half buried in a small smoking crater, sparking cut wires, glowing lime green (#CCFF00) circuit lights, a thin plume of grey smoke, steel grey and dark blue panels with rust red details, small patch of scorched earth under it" --out art/hex/raw/event-electronics.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `event-gold`

- путь: `art/hex/raw/event-gold.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon bank vault heist game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a heavy round steel bank vault door set into a chunk of concrete wall, a big industrial drill on a tripod boring into the door with orange sparks, a small stack of shiny gold bars in front, gold, steel grey and black with lime green (#CCFF00) accents, small patch of tiled floor under it

```bash
node scripts/gen-image.mjs --prompt "cartoon bank vault heist game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a heavy round steel bank vault door set into a chunk of concrete wall, a big industrial drill on a tripod boring into the door with orange sparks, a small stack of shiny gold bars in front, gold, steel grey and black with lime green (#CCFF00) accents, small patch of tiled floor under it" --out art/hex/raw/event-gold.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `event-serum`

- путь: `art/hex/raw/event-serum.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon mobile bio-laboratory game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a small armored lab module with a big glass tank of glowing toxic lime green (#CCFF00) serum, test tube rack, pipes and a biohazard symbol plate, white and steel grey panels with rust red details, small patch of concrete under it

```bash
node scripts/gen-image.mjs --prompt "cartoon mobile bio-laboratory game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a small armored lab module with a big glass tank of glowing toxic lime green (#CCFF00) serum, test tube rack, pipes and a biohazard symbol plate, white and steel grey panels with rust red details, small patch of concrete under it" --out art/hex/raw/event-serum.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `event-boss`

- путь: `art/hex/raw/event-boss.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon boss marker game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a menacing chunky horned skull with glowing red eyes resting on crossed bones, cracked bone colors, dark steel spiked collar band, rust red and black with a glowing lime green (#CCFF00) rim light, sitting on a small round dark stone base

```bash
node scripts/gen-image.mjs --prompt "cartoon boss marker game icon for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object centered on a pure solid black background, no text, no letters, no numbers. Subject: a menacing chunky horned skull with glowing red eyes resting on crossed bones, cracked bone colors, dark steel spiked collar band, rust red and black with a glowing lime green (#CCFF00) rim light, sitting on a small round dark stone base" --out art/hex/raw/event-boss.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `res-water`

- путь: `art/hex/raw/res-water.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon water canister game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a bright blue plastic jerrycan water canister with a carry handle and a white screw cap, a light blue water drop emblem on its side. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon water canister game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a bright blue plastic jerrycan water canister with a carry handle and a white screw cap, a light blue water drop emblem on its side. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-water.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `res-supply`

- путь: `art/hex/raw/res-supply.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon provisions supply crate game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a wooden military provisions crate with olive green canvas straps and metal corners, the lid slightly open showing food cans and a bread loaf, lime green (#CCFF00) stencil-like ration symbol (no letters). Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon provisions supply crate game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a wooden military provisions crate with olive green canvas straps and metal corners, the lid slightly open showing food cans and a bread loaf, lime green (#CCFF00) stencil-like ration symbol (no letters). Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-supply.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `res-scrap`

- путь: `art/hex/raw/res-scrap.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon scrap metal bundle game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a bundle of rusty scrap metal: bent pipes, a gear, a spring and pieces of sheet metal tied together with a thick rope, rust red and steel grey with lime green (#CCFF00) tape. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon scrap metal bundle game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a bundle of rusty scrap metal: bent pipes, a gear, a spring and pieces of sheet metal tied together with a thick rope, rust red and steel grey with lime green (#CCFF00) tape. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-scrap.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `res-electronics`

- путь: `art/hex/raw/res-electronics.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon electronics board game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky green printed circuit board with black chips, capacitors, a small antenna, colored wires and glowing lime green (#CCFF00) LEDs. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon electronics board game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky green printed circuit board with black chips, capacitors, a small antenna, colored wires and glowing lime green (#CCFF00) LEDs. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-electronics.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `res-gold`

- путь: `art/hex/raw/res-gold.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon gold bar game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: one shiny thick gold bullion bar with bevelled edges, warm yellow gold with bright white sparkle highlights. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon gold bar game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: one shiny thick gold bullion bar with bevelled edges, warm yellow gold with bright white sparkle highlights. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-gold.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `res-serum`

- путь: `art/hex/raw/res-serum.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon serum vial game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a glass serum vial with a steel cap and steel frame, filled with glowing toxic lime green (#CCFF00) liquid with bubbles, a biohazard symbol on a small label (no letters). Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon serum vial game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a glass serum vial with a steel cap and steel frame, filled with glowing toxic lime green (#CCFF00) liquid with bubbles, a biohazard symbol on a small label (no letters). Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-serum.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `item-evac-flare`

- путь: `art/hex/raw/item-evac-flare.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon evacuation signal flare game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a red signal flare stick with a black rubber grip and a lime green (#CCFF00) band, lit at the top with a bright red-orange flame, sparks and a small wisp of pink smoke. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon evacuation signal flare game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a red signal flare stick with a black rubber grip and a lime green (#CCFF00) band, lit at the top with a bright red-orange flame, sparks and a small wisp of pink smoke. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/item-evac-flare.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `key-t2`

- путь: `art/hex/raw/key-t2.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon tier 2 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky old metal key with a round bow holding a glowing blue (#3d8bff) gem, blue anodized metal with steel bit, two notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon tier 2 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky old metal key with a round bow holding a glowing blue (#3d8bff) gem, blue anodized metal with steel bit, two notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/key-t2.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `key-t3`

- путь: `art/hex/raw/key-t3.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon tier 3 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky ornate metal key with a shield-shaped bow holding a glowing purple (#a64dff) gem, purple and dark steel metal, three notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon tier 3 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky ornate metal key with a shield-shaped bow holding a glowing purple (#a64dff) gem, purple and dark steel metal, three notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/key-t3.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `key-t4`

- путь: `art/hex/raw/key-t4.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon tier 4 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky heavy ornate key with a crown-like spiked bow holding a glowing red gem, polished gold (#ffc21a) metal with dark steel details, four notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon tier 4 access key game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a chunky heavy ornate key with a crown-like spiked bow holding a glowing red gem, polished gold (#ffc21a) metal with dark steel details, four notches. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/key-t4.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `hex-t1`

- путь: `art/hex/raw/hex-t1.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: lush green meadow with soft grass, a few round bushy trees, small flowers, a winding dirt path and a tiny pond, calm and safe

```bash
node scripts/gen-image.mjs --prompt "cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: lush green meadow with soft grass, a few round bushy trees, small flowers, a winding dirt path and a tiny pond, calm and safe" --out art/hex/raw/hex-t1.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `hex-t2`

- путь: `art/hex/raw/hex-t2.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: dry yellow-ochre steppe with sparse dry grass tufts, cracked earth, a few small rocks and a dusty dirt track, slightly harsher than a meadow

```bash
node scripts/gen-image.mjs --prompt "cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: dry yellow-ochre steppe with sparse dry grass tufts, cracked earth, a few small rocks and a dusty dirt track, slightly harsher than a meadow" --out art/hex/raw/hex-t2.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `hex-t3`

- путь: `art/hex/raw/hex-t3.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: rocky reddish-brown badlands with small mesas and a narrow canyon, scattered boulders and crumbling grey concrete ruins of buildings, dangerous

```bash
node scripts/gen-image.mjs --prompt "cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: rocky reddish-brown badlands with small mesas and a narrow canyon, scattered boulders and crumbling grey concrete ruins of buildings, dangerous" --out art/hex/raw/hex-t3.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `hex-t4`

- путь: `art/hex/raw/hex-t4.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: scorched dangerous zone, charred black and dark grey ground with glowing orange lava-like cracks, burnt dead tree stumps, bomb craters, wreckage and small toxic lime green (#CCFF00) puddles, faint smoke, very dangerous

```bash
node scripts/gen-image.mjs --prompt "cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: scorched dangerous zone, charred black and dark grey ground with glowing orange lava-like cracks, burnt dead tree stumps, bomb craters, wreckage and small toxic lime green (#CCFF00) puddles, faint smoke, very dangerous" --out art/hex/raw/hex-t4.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `hex-camp`

- путь: `art/hex/raw/hex-camp.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: a central safe camp on a sandy clearing: several canvas army tents around a glowing campfire in the middle, supply crates, sandbag walls, a small flag with a plain lime green (#CCFF00) cloth (no symbols), warm and welcoming

```bash
node scripts/gen-image.mjs --prompt "cartoon hex map tile for a top-down extraction shooter world map, style of a premium mobile game (match the rendering style of the reference image, not its subject): thick black outlines, bold saturated colors, soft cel shading, chunky toy-like details. A single FLAT-TOP hexagon board game tile (flat edges at the top and bottom, pointed corners on the left and right), seen from above at a steep angle so only a thin chunky earth side edge shows under the hexagon, the hexagon fills most of the frame, isolated and centered on a pure solid black background, no text, no letters, no numbers. Terrain: a central safe camp on a sandy clearing: several canvas army tents around a glowing campfire in the middle, supply crates, sandbag walls, a small flag with a plain lime green (#CCFF00) cloth (no symbols), warm and welcoming" --out art/hex/raw/hex-camp.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `gate-decal`

- путь: `art/hex/raw/gate-decal.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon ground decal for a top-down shooter map, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: a painted semicircle marking on the ground at a map edge: a half-ring of yellow and black hazard stripes with a soft glowing lime green (#CCFF00) inner area and three lime chevron arrows pointing toward the straight side, the straight side of the semicircle lies along the bottom of the image, worn scratched paint on dusty ground

```bash
node scripts/gen-image.mjs --prompt "cartoon ground decal for a top-down shooter map, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: a painted semicircle marking on the ground at a map edge: a half-ring of yellow and black hazard stripes with a soft glowing lime green (#CCFF00) inner area and three lime chevron arrows pointing toward the straight side, the straight side of the semicircle lies along the bottom of the image, worn scratched paint on dusty ground" --out art/hex/raw/gate-decal.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `yard-oil`

- путь: `art/hex/raw/yard-oil.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon oil pump yard ground patch for a top-down shooter map, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: a roughly square patch of desert sand with dark oil stains, tire tracks and small stones, enclosed by a low rusty metal fence on all four sides with one gate gap in the fence, an empty concrete pad with yellow-black hazard stripes in the middle (no machine on it)

```bash
node scripts/gen-image.mjs --prompt "cartoon oil pump yard ground patch for a top-down shooter map, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: a roughly square patch of desert sand with dark oil stains, tire tracks and small stones, enclosed by a low rusty metal fence on all four sides with one gate gap in the fence, an empty concrete pad with yellow-black hazard stripes in the middle (no machine on it)" --out art/hex/raw/yard-oil.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `prop-pumpjack-top`

- путь: `art/hex/raw/prop-pumpjack-top.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon oil pumpjack seen from directly above, a game prop sprite for a top-down shooter, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: an oil pumpjack viewed from the top: the long walking beam with the curved horse head at one end, the A-frame under the middle of the beam, the round crank counterweights and the motor at the other end, all on a rectangular concrete base with yellow-black hazard stripes, rust red, black and steel grey with lime green (#CCFF00) accents

```bash
node scripts/gen-image.mjs --prompt "cartoon oil pumpjack seen from directly above, a game prop sprite for a top-down shooter, style of a premium mobile game, matching the rendering of the reference image (not its subject): thick black outlines, bold saturated colors, soft cel shading. Orthographic straight top-down view (bird's-eye, camera looking straight down, no perspective, no 3/4 angle), isolated and centered on a pure solid black background, no text, no letters, no numbers. Subject: an oil pumpjack viewed from the top: the long walking beam with the curved horse head at one end, the A-frame under the middle of the beam, the round crank counterweights and the motor at the other end, all on a rectangular concrete base with yellow-black hazard stripes, rust red, black and steel grey with lime green (#CCFF00) accents" --out art/hex/raw/prop-pumpjack-top.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```

## `base-l1`

- путь: `art/hex/raw/base-l1.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon level 1 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: one small olive canvas army tent with a lime green (#CCFF00) pennant flag (plain cloth, no symbols), a small campfire, two wooden crates and a bedroll, on a small patch of dusty dirt, modest and humble

```bash
node scripts/gen-image.mjs --prompt "cartoon level 1 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: one small olive canvas army tent with a lime green (#CCFF00) pennant flag (plain cloth, no symbols), a small campfire, two wooden crates and a bedroll, on a small patch of dusty dirt, modest and humble" --out art/hex/raw/base-l1.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `base-l3`

- путь: `art/hex/raw/base-l3.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon level 3 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a small camp enclosed by a ring of wooden palisade fence with a simple gate, two olive canvas tents inside, a campfire, stacked supply crates, a short wooden lookout post, a lime green (#CCFF00) plain flag, on a patch of dirt

```bash
node scripts/gen-image.mjs --prompt "cartoon level 3 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a small camp enclosed by a ring of wooden palisade fence with a simple gate, two olive canvas tents inside, a campfire, stacked supply crates, a short wooden lookout post, a lime green (#CCFF00) plain flag, on a patch of dirt" --out art/hex/raw/base-l3.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `base-l5`

- путь: `art/hex/raw/base-l5.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon level 5 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a fortified outpost with low concrete and sandbag walls and a steel gate, a chunky diesel generator with cables and a glowing lime green lamp, a radio mast, a shipping container and tents inside, a lime green (#CCFF00) plain flag, on a patch of sand and concrete

```bash
node scripts/gen-image.mjs --prompt "cartoon level 5 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a fortified outpost with low concrete and sandbag walls and a steel gate, a chunky diesel generator with cables and a glowing lime green lamp, a radio mast, a shipping container and tents inside, a lime green (#CCFF00) plain flag, on a patch of sand and concrete" --out art/hex/raw/base-l5.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `base-l8`

- путь: `art/hex/raw/base-l8.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`, `art/hex/raw/oil-pump-icon.png`
- промпт: cartoon level 8 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a big fortress with thick concrete walls, four corner watchtowers with floodlights and mounted guns, a heavy steel gate, a central command building with a radar dish, generators with glowing lime lights, fuel tanks and lime green (#CCFF00) plain banners, on a large patch of sand and concrete, powerful and imposing

```bash
node scripts/gen-image.mjs --prompt "cartoon level 8 guild base building for a game lobby, style of a premium mobile game (match the rendering style of the reference images, not their subject): thick black outlines, bold saturated colors (rust red, black, steel grey, sand, lime green #CCFF00 accents), chunky toy-like proportions, soft cel shading, 3/4 top-down view, isolated object on a small patch of ground centered on a pure solid black background, no text, no letters, no numbers. Subject: a big fortress with thick concrete walls, four corner watchtowers with floodlights and mounted guns, a heavy steel gate, a central command building with a radar dish, generators with glowing lime lights, fuel tanks and lime green (#CCFF00) plain banners, on a large patch of sand and concrete, powerful and imposing" --out art/hex/raw/base-l8.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png --ref art/hex/raw/oil-pump-icon.png
```

## `res-oil-barrel` — повтор: v1 получил ореол от рефа сундука

- путь: `art/hex/raw/res-oil-barrel.png`
- размер: 1024x1024, quality high
- рефы: `apps/web/public/sprites/chest_legendary.png`
- промпт: cartoon oil barrel game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a rusty red steel oil drum with black ribs and a lime green (#CCFF00) oil drop emblem, black crude oil dripping from the lid. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it.

```bash
node scripts/gen-image.mjs --prompt "cartoon oil barrel game inventory item icon, in the exact rendering style of the reference image (premium mobile game: thick dark outlines, bold saturated colors, chunky toy-like proportions, soft cel shading with simple highlights), single object, 3/4 top-down view, isolated object centered on a pure solid black background, no ground, no text, no letters, no numbers. Subject: a rusty red steel oil drum with black ribs and a lime green (#CCFF00) oil drop emblem, black crude oil dripping from the lid. Plain object only: no outer glow or aura around the object, no floating sparkles or stars around it." --out art/hex/raw/res-oil-barrel.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png
```
