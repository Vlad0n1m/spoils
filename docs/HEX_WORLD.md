# Мир из гексов — спецификация Season 1

> Статус: **дизайн, код пишется по `docs/HEX_WORLD_PLAN.md`** (14.10.2026): что уже в коде — строка «Статус» пакета в плане
> (книга правил WP-2, гекс-математика WP-4 и генератор тайла WP-5 влиты в `hex-world`; комнаты тайлов, хосты и API мира
> WP-7 — в ветке `wp-7-tile-rooms`). Основа — решения Влада 13–14.10:
> `knowledge/Игра/Мир из гексов (как Albion).md`, `knowledge/Игра/Гильдейская база и тиры шардов.md`,
> `knowledge/Бизнес/Решения Влада.md`. Очки сезона, база гильдии, призы и анти-абуз очков —
> `docs/GUILD_SEASON_RULES.md`. Порядок работ и миграции — `docs/HEX_WORLD_PLAN.md`.
> Заменяет World v6 «одна карта + шарды» (`docs/GAME_DESIGN.md` §7) и пул потерянного (§18).
> UI-строки — на английском. **[Влад]** — нужно решение Влада; рядом вариант по умолчанию, по нему строим, пока нет ответа.
> Денежные цифры Влада не меняются: гильдия $10, пропуск $5, каждая трата SPOILS 50 % владельцу / 50 % в фонд сезона,
> фонд топ-3 гильдиям 50/30/20, NFT золото/серебро/бронза, косметика 4–10, сезон 100 дней.
> **Решения Влада 14.10, внесены:** игровая зона тайла — гекс, вписанный в квадрат 16 блоков, ворота на краях гекса (§2.2);
> кап ресурсного ивента — в штуках, T2 200 / T3 300 / T4 400, единица = вес w в BP на любом тире, грейдов нет (§9.1).

## 0. Как устроен документ

**Каждое число задано один раз** — в таблице констант своего раздела. В коде это объект shared-модуля; остальной текст
ссылается на имя константы.

| Модуль (`packages/shared/src/`) | Объекты | Функции | Разделы |
|---|---|---|---|
| `world-rules.ts` | `TILE` (вкл. `HEX`, `EDGES`; блок, клетка рельефа и цикл — из `WORLD` движка), `OPEN_LEVEL`, `SERVER`, `GEN` (вкл. `RECIPES` по зонам, `SITE_BASE`), `NPC_TILE`, `GATE`, `GATE_STATE`/`GATE_STATE_LABEL`, `GATE_DENY_LABEL`/`GATE_DENY_FALLBACK`, `GATE_FLAG`/`GATE_FLAG_LABEL`, `HOP`, `SEAT`, `EVAC`, `NEWBIE`, `ENTRY`, `WORLD_MAP`, `WIPE_ARROW`, `MAINTENANCE` | `parseGates`/`encodeGates`, `gateLabel`, `gateDenyLabel`, `gateReadyLabel`, `fmtCountdown`, `fmtThousands`, `fmtPct`, `fmtMonthDay`, `fmtOrdinal`, `tierName`, `openLevelForP75`, `tileSeatCap`, `sideSeatCap`, `gateKitCents`, `loadBucket`, `capLeftBucket`, `wipeWarnState`; подписи `wipeWarnLabels`, `firstCrossingSteps`, `noFreeExtractHint`, `freeKitLimitLabel`, `paidEvacLeftLabel`, `maintenanceLabel`, `newServerLabel`, `serverPickErrorLabel` | §2–§8, §12, §15 |
| `resource-events.ts` | `RES_EVENTS`, `RES_PLAN`, `LOAD`, `OIL`, `KOTH_CTL`, `RES_MECH` (вода, конвой, свалка, спутник, банк, лаборатория), `RES_MARKET`, `RESOURCE_NAME` | `eventCapUnits`, `sideQuotaUnits`, `kothCtl`/`kothRound`/`kothAdvance`, `loadSpeedMult`, `unitsForLoad`, `maxLiveEvents`, `hourBudgetBp`, `kindWeight`, `eventObjectUnits`, `splitByWeight`, `scheduledResources`/`resEventEnabled`; подписи `pumpLabel`, `loadLabel`, `unitsToastLabel`, `eventPillLabel`, `quotaReachedLabel` | §9 |
| `tile-loot.ts` | `RV`, `STAKE`, `TILE_SPOTS`, `BUDGET`, `MINT_TABLES`, `LOOT_SOURCES`, `CR_FLOW`, `ITEM_SINKS`, `REGULATOR`, `INCOME_TARGETS`, `SHOP_GUARD` | `rvCents`, `stakeCentsOf`, `stakeItemsOf`, `tileBudget`, `slotPrice`, `expectedMintRv`, `flarePriceCr`, `regulatorStep` | §6, §10 |
| `chat.ts` | `CHAT` (вкл. `FEED` с `allServers`, `TILE_TICKER`, очередь ленты `FEED_QUEUE`, `AUTO`, `UI`) | `chatChannelKey`, `parseChatChannel`, `chatSlowMs`, `feedText`, `feedChannels`, `tileTickerText`, подписи `slowModeLabel`, `chatBadgeText` | §11 |
| `season-rules.ts`, `guild-base.ts` | `SEASON_RULES` (вкл. `Z9`, `TOP_PLACES`), `BASE`, коды `zero_reason`, `REVIEW_CHECKS`, `PAYOUT_KINDS`/`PAYOUT_STATUSES` | очки, спор (`qualifiedRival`, `contestDamage`, `contestedFor`), неделя, место, держатели, право (`prizeEligible`, `prizeEligibleLinked`, `sisterRemoved`), вклад (`prizeContributionMilli`), дележ, проверка (`reviewChecksFor`); подписи `preseasonBannerLabel`, `prizePoolLabel`, `seasonScoreColumnLabel`, `weekCountedLabel`, `leftMembersPointsLabel`, `weeklyAccountLimitLabel`, `prizeShareLabel`, `prizeCheckLabel`, `leaveGuildLabel`, `gateReplacedLabel`, `disbandScheduledLabel`, `membersLabel` | `GUILD_SEASON_RULES.md` |
| `map/hex/{coords,layout,schedule,open-level,shape}.ts` (WP-4; своих чисел нет — `TILE`, `OPEN_LEVEL`, `GATE`, `SEAT`; данные раскладки — `HEX_LAYOUTS`) | `HEX_LAYOUTS` (тир, биом, имя и место каждого тайла раскладки), `HEX_LAYOUT_IDS`, `SECTORS`, `HEX_ORIGIN`; производные `TILE.HEX` — `HEX_VERTICES`, `HEX_EDGE_FRAMES`, `HEX_HALF_PLANES`, `HEX_DEPTH_DIV`, `HEX_EDGE_LIMIT` | координаты (`slotDir`, `oppositeSlot`, `hexDistance`, `hexRing`, `neighborOf`, `slotBetween`, `rotate120`, `isLobby`, `tileKey`/`parseTileKey`, `hexMapId`/`parseHexMapId`, `tileCentrePx`, `tileCornersPx`), раскладка (`hexLayout`, `layoutTile`, `gateNeighbours`, `gateHops`, `tilesConnected`), расписание (`tilePhase`, `phaseOffsetMs`, `tileCycleAt`, `tileCycleOf`, `tileCycleNow`, `msToWipe`, `tileClockMs`, `lobbyEntryOpen`, `gateArrivalsOpen`, `autoPickOk`, `tileRoomsAt`), открытость (`tilesAtLevel`, `openLevelAt`, `openLevelChangedAt`, `tileOpenState`, `openTiles`, `lobbyEntryTiles`, `recalcOpenLevel`, `openSeatCap`, `openSeatFill`, `rushRaiseDue`, `rushRaise`, `openLevelOverrideAllowed`), форма (`hexGateCentre`, `inHex`, `hexDepth`, `hexEdgeDepth`, `hexNearestEdge`, `edgeToXY`/`xyToEdge`, `clampToTile`, `hexSegmentExit`, `hexReflect`, `hexCellInside`, `hexChunkOutside`) | §2–§4 |
| `map/hex/{recipe,biomes,plan,gates,site,tile,world-meta}.ts` (WP-5, генератор тайла; не правила — в книгу не входят; их числа, и те, что цитирует §6, — в `GEN`, `GATE`, `EVAC`, `TILE_SPOTS`, `NPC_TILE`; локальны только внутренние шаги алгоритмов, которых спека не называет; край гекса в индексе — `HEX_BOUND` в `map/query.ts`) | `TILE_GEN_VERSION`, `SITE_ANCHOR_KINDS`, `SITE_REQUIRED_ANCHORS`, `GATE_COVER_FLAGS`, `ZONE_KIND_LABEL`, `CORNER_NAME`, `WORLD_METAS`; данные `world-s1a.ts` (`WORLD_META_S1A`, пишет `scripts/gen-world-meta.mjs`) | `planTile`, `generateTile`, `validateTile`, `tileDef`, `tileSeed`, `tileDefOfMapId`, `isHexTileId`, `worldMeta`, `tileMeta`, `riverCrossings`, `rimFloodError`; статика мира для веба: `worldMetaFile`, `worldTileMeta`; рецепт и биомы: `tileRecipe`, `zoneSizeClass`, `paintTileForest`, `applyRim`, `cellWhollyInside`; план (шаги 2–8): `planEdges`, `placeZones`, `planRoads`, `rollRiver`, `planRiver`, `paintTile`, `placeT1Spawns`, `porterRoads`, `placePaidExit`, помощники `gateCentres`, `edgeVertices`, `vertexInset`, `sideOfSlot`, `sideOfPoint`, `pointAlong`, `polylineCrossings`, `d2`, `rectDist2`; ворота: `reserveCorridor`, `straightEdge`, `inCorridor`, `rectHitsCorridor`, `circleHitsCorridor`, `placeCovers`, `placeScreens`, `chooseArrivals`, `arrivalVisibility`; гарнизон и классы NPC: `tileGarrison`, `postExpectations`, `tileNpcMix`, `zonePostsWanted`; двор: `placeYard`, `buildYardBase`, `buildSiteSets`, `reserveYard`, `siteWalkPatch`, `siteWindow`, `siteWalkWindow`, `siteField`, `convoyPathOf`; в `map/query.ts`: `setSiteKind`, `siteKindOn`, `siteOverlay`, `hasSiteOverlay`, `mapBound`, `stampSolids` | §6–§8 |
| `world-api.ts` (WP-7: контракт мира хост ↔ W ↔ клиент; не правила — в книгу не входит, числа — из `SEAT`, `SERVER`, `EVAC`) | типы `WorldAssignment`, `AssignedTile`, `NeighbourState`, `HostHeartbeat`, `RoomHeartbeat`, `EvacUseRequest`, `WorldHexDto`, `WorldHexMeDto`, `WorldServerDto`, `WorldServersMeDto`, `PartyWhereDto`, `ClientConfigDto` | `seatRefusal`, `sideKey`, `parseHostId`, `worldServerName` | §5, §7.4, §12 |
| `rules-book.ts` | `RULES_BOOK` — все экспортируемые константы модулей выше, включая `map/hex/*` (раскладка `HEX_LAYOUTS` — в части world: смена тира, биома, имени или места тайла меняет хэш Rules; полноту проверяет `rules-book.test.ts`) и `EXTERNAL` — числа старых модулей (`WORLD`, `NPC`, `XP`, `GUILD`), на которые ссылаются спецификации | `canonicalJson`, `rulesCanonicalJson` | §0 |

- UI, `/season/rules` и подсказки `How it works` берут числа только из модулей. Grep-тест `ui-numbers.test.ts` не пропускает
  цифры в UI-строках: JSX, UI-атрибуты, текст Pixi и любые строки файла, похожие на текст (константы, объекты, `toast()`,
  пропсы), кроме классов, CSS, URL, ключей и allowlist. Под правилом сами собой оказываются все `.tsx` и `.ts` из
  `src/game/`, `src/components/`, которые импортируют значение из модулей правил; новые UI-файлы плана (`PLANNED`, вкл.
  `game/{gates-system,wipe-escape,event-pills,feed-ticker}.ts`) — с момента создания; существующие файлы, которые
  переписывают WP-9/10/12/15 (`CHECKED`: `hud.tsx`, `world-card.tsx`, `guild-panel.tsx`, страницы `/season` …) — уже
  сейчас, с базовым allowlist их прежних цифр, который только сокращается. Запуск — `pnpm --filter web test` (входит в
  `pnpm -r test`). Подписи с числами собирают функции модулей (ворота, вайп, насос, груз, шлюзы базы, серверы — в таблице
  выше), а не UI. Подписи внутри модулей тоже не пишут числа руками: `rules-book.test.ts` не пропускает цифру в
  строке-подписи модуля правил. `spec-labels.test.ts` сверяет спецификации с кодом: каждая UI-строка HW и GS с цифрой
  либо собрана функцией книги и совпадает с текстом документа, либо помечена как пример данных (имя, время, счётчик);
  новая подпись с числом правила без функции роняет тест. В UI подписи с числами правил тоже не собираются из
  констант вручную: `ui-numbers.test.ts` не пропускает шаблон или JSX, где текст смешан с прямым чтением константы книги
  (исключение — `/season/rules`, который печатает саму книгу).
- **Имена в тексте — имена кода.** `rules-book.test.ts` проверяет, что каждое `КОРЕНЬ.ПОЛЕ` в обратных кавычках HW и GS —
  путь в `RULES_BOOK` или ключ `EXTERNAL`; иначе это код протокола или карты (`C2S`, `S2C`, `CLOSE_CODES`, `TERRAIN`,
  `ITEM_DEFS`), явно убранное старое имя или старое имя, которое не число правила (id предсезона
  `SEASON.PRESEASON_ID`). Так в хэш Rules v1.0 попадает каждое число, на которое ссылается спека.
- Модули версионируются (`WORLD_RULES_V`) и замораживаются вместе с `SEASON_RULES_V` как **Rules v1.0** до старта S1.
  sha256 канонического JSON публикуется на `/season/rules`; печатает его `node scripts/rules-digest.mjs` (после
  `pnpm shared:build`; `--json`, `--dump world|season`). До заморозки версии — `1.0-draft`. Правка — только с границы недели сезона и записью в публичный
  changelog (`GUILD_SEASON_RULES.md` §8.7).
- Числа помечены как стартовые: до заморозки их подтверждают econ-sim, нагрузочный тест и замеры на телефонах
  (`HEX_WORLD_PLAN.md` WP-6, WP-18).

### 0.1 Неизменные ограничения
1. **Гильдия силы не даёт.** Ни урона, ни брони, ни скорости, ни видимости сквозь туман. Только доступ, люди, косметика, статус.
2. **Свободного текста в рейде нет** (решение 13.10). В рейде — пинги, эмоции и бегущая строка событий (§11).
3. **NPC — только NPC.** Ботов, похожих на игроков, нет.
4. **Схема Colyseus:** только корневой `@view()`; новые поля — простые типы на существующих классах (`BattleState`,
   `SelfState`, элемент карты `wev` — `WorldEvent`), без `@view` и без новых вложенных классов.
5. **iDos:** во фрейме нет `allow-forms` — никаких `<form>`; сессия идёт заголовком `Authorization: Bearer` (поэтому нет `EventSource`).
6. **Телефоны (TWA, iDos в iframe)** — первый класс: генерация карт в воркере, переиспользование WebGL-контекста, без лишних
   опросов в рейде.
7. **Изменение хэша карты или схемы = новая сборка оболочки iDos** (квота ~250 МБ, старые версии удаляет только Влад).

### 0.2 Глоссарий

| Термин | Значение |
|---|---|
| Сервер (мир) | Один мир из гексов на ~`SERVER.CAPACITY` игроков, `world_servers.id` (например, `eu1`). Игрок выбирает его в лобби |
| Хост | Процесс игрового сервера (`GAME_SERVER_ID`, например `eu1-h2`); держит часть тайлов сервера |
| Тайл | Один гекс мира: своя карта (игровая зона — гекс, §2.2), свой тир T1–T4, свой цикл вайпа |
| Цикл тайла | `tile_cycle` — 45-минутная жизнь карты тайла от открытия до вайпа |
| Комната | Экземпляр тайла на цикл: один `Match`, одна строка `raids` |
| Сессия | Одна строка `raid_entries` (`entry_id`): от входа из лобби до эвакуации, смерти или MIA |
| Нога | `raid_legs` — часть сессии в одной комнате |
| Хоп | `raid_hops` — переход через ворота между комнатами |
| Сторона | Гильдия по снимку сессии с прибившимися безгильдийцами её отрядов (§9.4) |
| RV | Справочная стоимость предмета в центах (`RV`, §10.2); мерка, не цена продажи |
| Ставка | `stakeCentsOf` — RV надетого торгуемого снаряжения (§10.2) |
| BP | Base points — ценность ресурса для базы и очков: единица ресурса = его вес w в BP на любом тире (§9.1) |
| W | Web (Next.js) + Postgres: арбитр мест, хопов, предметов, очков |

## 1. Что меняется для игрока (коротко)

- Лобби → выбор сервера → карта мира → вход на один из шести T1 (или `Auto`). Отряд входит вместе.
- Тайл — шестиугольник, как на карте мира; за его краем — непроходимая кромка. На краях, за которыми есть соседний тайл, —
  ворота. Встал в ворота, 5 с канал (можно убить) — появился у ответных ворот соседа со всем, что нёс.
- Вглубь — опаснее и богаче: T2 → T3 → T4. Эвакуация есть только на T1; на T2 — одна платная; на T3/T4 — нет: лут
  надо донести через ворота.
- У каждого тайла свой вайп каждые 45 мин, вразнобой. Остался на тайле в момент вайпа — MIA, всё потеряно. Заранее
  предупреждения и стрелка к безопасному выходу.
- На T2–T4 по плану идут ивенты с ресурсами для гильдейской базы: нефть, вода, конвой (дальше — металлолом, электроника,
  золото, сыворотка). Ресурсы выносят как лут и донатят в базу гильдии.
- Глобальная карта мира в лобби и в рейде: тиры, таймеры вайпов, загрузка, ивенты, где ты и твой отряд.
- Глобальный чат сервера и лента событий — в лобби.

## 2. Раскладка мира

### 2.1 Константы

| Константа | Значение | Комментарий |
|---|---|---|
| `TILE.LAYOUT_ID` | `s1a` | Одна раскладка на все серверы; новая — только на границе сезона |
| `TILE.BLOCKS` | 16 (`BLOCK` 1 024 → 16 384 px) | Квадратная сетка генератора; играбельна только вписанная гекс-зона (решение Влада 14.10) |
| `TILE.HEX` | flat-top гекс, центр (8 192, 8 192), `R` 8 152, `A` 7 060 | `R` — до вершины (вершины x 40 и 16 344 при y 8 192), `A` — до края (края N и S — y 1 132 и 15 252); край гекса — 8 152 px; площадь 165 блоков² — 65 % квадрата |
| `TILE.RIM` | всё вне гекса — земля `RIM` | Непроходимая кромка: ни ходьбы, ни пуль, ни лута; рамка квадрата 40 px остаётся за кромкой. В коде — вид земли `TERRAIN.RIM` (WP-5); клетка воды, не целиком внутри гекса, тоже кромка — MOVE-прямоугольник воды не пересекает край |
| `TILE.TERRAIN_CELL` / `WALK_CELL` | 64 / 32 px | Сетки 256² и 512² на весь квадрат; клетки с центром вне гекса — `RIM` |

### 2.2 Координаты и края
- Осевые координаты (q, r), гексы flat-top. Расстояние `(|q| + |r| + |q+r|) / 2`; кольцо = расстояние до (0,0).
- Центр (0,0) — лобби («Camp»), комнаты у него нет.
- **Слот края = индекс направления**, один и тот же в БД, `BattleState` и UI:

| slot | имя | (dq, dr) | край гекса и центр ворот (середина края) |
|---|---|---|---|
| 0 | N | (0, −1) | верхний, (8 192, 1 132) |
| 1 | NE | (+1, −1) | правый верхний, (14 306, 4 662) |
| 2 | SE | (+1, 0) | правый нижний, (14 306, 11 722) |
| 3 | S | (0, +1) | нижний, (8 192, 15 252) |
| 4 | SW | (−1, +1) | левый нижний, (2 078, 11 722) |
| 5 | NW | (−1, 0) | левый верхний, (2 078, 4 662) |

- Через край e тайла A игрок попадает в B = A + dir(e) и появляется у ворот `(e + 3) % 6`.
- Виды краёв: `gate` (есть сосед), `home` (сосед — центр; там эвакуация E0, §8), `rim` (соседа нет — край гекса без ворот,
  за ним кромка). Запечатанный сосед (§4) остаётся `gate` в геометрии, а состояние ворот — `sealed`.
- Ключ тайла — `"q,r"`. Id карты — `hex/<layoutId>/<q>/<r>`, в отчётах проверяется регуляркой
  `^hex/[a-z0-9]{2,8}/-?\d{1,2}/-?\d{1,2}$` и наличием тайла в `world-s1a.ts` (`worldTileMeta(mapId)`, §6.9).

**Игровая зона — гекс (решение Влада 14.10).** Генератор строит квадрат 16 блоков, как раньше, но играбелен только
вписанный в него гекс `TILE.HEX`; всё снаружи — кромка `RIM`. Гекс flat-top, как на карте мира: края N и S
горизонтальны, остальные четыре идут под 60°, и слот края совпадает со стороной гекса на карте мира.
- **Принадлежность** — только целые числа, без √3: `dx = |x − 8 192|`, `dy = |y − 8 192|`; точка в гексе, если
  `dy ≤ A` и `2A·dx + R·dy ≤ 2A·R`. Глубина от края — `min(A − dy, (2A·R − 2A·dx − R·dy) / 2R)` (деление в конце, `2R` =
  16 304). Функции `inHex`, `hexDepth`, `clampToTile` — в shared, одни на генератор, сервер и клиент.
- **Координаты края:** u — вдоль края от его середины (|u| ≤ 4 076 до вершины), v — вглубь по внутренней нормали.
  Нормали краёв — (0, ±1) и (±A, ±R/2) / R; перевод (u, v) → (x, y) — целыми числителями с делением на R в конце, без
  trig. Всё у ворот (полукруг, коридор, укрытия, точки прибытия) и у E0 задано в (u, v), поэтому шесть краёв одинаковы с
  точностью до поворота. В коде (`map/hex/shape.ts`, WP-4): u растёт по часовой стрелке на экране (y вниз), вершина k —
  конец края k по часовой стрелке (общая у краёв k и k + 1; вершины 4 и 1 — x 40 и 16 344); вектор края t — сам край
  (вершина k − 1 → вершина k), нормаль n — t, повёрнутый внутрь; `edgeToXY` округляет до пикселя, `xyToEdge` — точная
  обратная (делитель |t|²), так что круг (u, v) → (x, y) → (u, v) теряет ≤ 1 px, а v отличается от глубины края не больше
  чем на 0,004 % (|t|² против R² на косых краях).
- **Коллизии.** Край гекса — отдельный примитив индекса коллизий (`map/query.ts`): шесть полуплоскостей. Движение людей и
  NPC и предсказание клиента скользят вдоль края, пули и лучи обрываются на нём, гранаты отражаются. Лесенка из
  прямоугольников отклонена: на косом крае она даёт дрожание при скольжении и сотни лишних объектов. Чистые функции
  примитива — в `map/hex/shape.ts` (WP-4): `clampToTile` — ближайшая точка гекса, ужатого на r (точная проекция на выпуклый
  многоугольник: у края — основание перпендикуляра на линию края на глубине r, касательная часть хода сохраняется, поэтому
  скольжение без дрожания; за углом — вершина ужатого гекса, то есть вершина исходного, придвинутая к центру с множителем
  1 − r/A), `hexSegmentExit` — где пуля или луч покидает гекс и через какой край, `hexReflect` — отскок от края; WP-5
  встраивает их в индекс. Точку на краю обе функции ставят на ~6·10⁻⁸ px внутрь (`INSIDE_EPS`): точка ровно на линии
  края после округления float оказывается по любую сторону, и граната, перенесённая в точку выхода, на следующем шаге
  стартовала бы «снаружи» и залипала у края (t = 0). Нечисловой конец отрезка — выход в начале (t = 0), а не «внутри».
  **В коде (WP-5):** у индекса карты с `shape` есть граница `HEX_BOUND` (`CollisionIndex.bound`); её читают
  `resolveCircle`/`moveCircle` (а значит `stepMovement` сервера и предсказание клиента), `circleIsFree`, лучи
  `raycastSolids`/`raycastSolidsDDA` (пули, зрение) и полёт гранаты `grenadePath` (отскок по внутренней нормали края);
  сетка ходьбы блокирует клетки ближе зазора игрока к краю. У Steppe границы нет — поведение прежнее.
- **Земля, ходьба, туман.** Клетки сеток земли и ходьбы с центром вне гекса — `RIM` (непроходимо для NPC и заливки,
  `hexCellInside`). Туман и чанки остаются квадратными; чанки целиком за кромкой (68 из 256, `hexChunkOutside`) клиент не
  запекает, а рисует одной заливкой кромки — это дешевле прежнего квадрата на телефоне.
- **Площадь** — 65 % квадрата. Числа на тайл (контейнеры §6.4, места §7.4, гарнизон §6.5, бюджеты §10) не урезаны:
  на них откалиброваны доходы на игроко-час и вместимость сервера (Σ мест мира 684 ≥ 500; урезанные по площади дали бы
  ~445). Плотность на площадь выше прежнего квадрата в 1,54 раза **[Влад]**; тесноту проверяют замеры WP-6 и WP-18.

### 2.3 Раскладка `s1a`: 27 тайлов, орбиты, секторы

6 T1, 9 T2, 9 T3, 3 T4. Раскладка симметрична при повороте на 120°: (q, r) → (−q−r, q). Тайлы, переходящие друг в друга
при повороте, образуют **орбиту** (9 орбит). **Сектор** — связный клин с одним тайлом каждой орбиты: 2 T1, 3 T2, 3 T3,
1 T4. Три сектора не пересекаются и покрывают мир. «ф» — фаза вайпа (§3).

| Орбита | Кольцо | Тир | Биом | Сектор A | Сектор B | Сектор C |
|---|---|---|---|---|---|---|
| O1 | 1 | T1 | farmland | 1,0 Mill Creek · ф2 | −1,1 Larkspur · ф3 | 0,−1 Northgate Fields · ф4 |
| O2 | 1 | T1 | steppe | 1,−1 Copper Hollow · ф6 | 0,1 Southwind · ф5 | −1,0 Old Pike · ф7 |
| O3 | 2 | T2 | badlands | 2,0 Saltmarsh · ф4 | −2,2 Cinder Flats · ф6 | 0,−2 Ridgeback · ф8 |
| O4 | 2 | T2 | forest | 2,−2 Ironwood · ф3 | 0,2 Fernwood · ф1 | −2,0 Greywater · ф5 |
| O5 | 2 | T2 | steppe | 2,−1 Dustbowl · ф8 | −1,2 Brimstone Gap · ф8 | −1,−1 Kestrel Ridge · ф2 |
| O6 | 2 | T3 | badlands | 1,−2 Blackrock · ф1 | 1,1 Hollow Sands · ф7 | −2,1 Stormbreak · ф1 |
| O7 | 3 | T3 | industrial | 3,−3 Rustmoor · ф0 | 0,3 Bonefield · ф6 | −3,0 Frostline · ф3 |
| O8 | 3 | T4 | industrial | 3,−2 The Furnace · ф5 | −1,3 Deadlight · ф4 | −2,−1 Black Pylon · ф0 |
| O9 | 3 | T3 | forest | 3,−1 Ashfall · ф1 | −2,3 Gallows Pass · ф2 | −1,−2 Vanta Wood · ф6 |

Свойства (проверены скриптом 14.10; в коде — `hexLayout('s1a')` в `map/hex/layout.ts` и тест `hex-layout.test.ts`; фаза
не хранится, а считается по формуле §3.2 и сверяется с таблицей). Строки таблицы — данные `HEX_LAYOUTS` (орбита, тир,
биом, тайлы секторов A, B, C: q, r, имя); они в книге правил, поэтому хэш Rules v1.0 покрывает раскладку, а
`hexLayout` строится только из них:
- У каждого T1 край `home` и 5 ворот: 2 к соседним T1, 2 к T2, 1 к T3 кольца 2.
- Ворот на тайле: T2 — 4 (O3), 5 (O4) или все 6 (O5); T3 — 2–4; T4 — 4; остальные края — `rim`.
- Кольцо 2: 9 T2 и 3 T3. Кольцо 3: три пятна T3–T4–T3 (9 из 18 мест). Каждый T4 граничит с двумя T2 и двумя T3.
- Внутри каждого сектора любой тайл доходит до T1 не больше чем за 2 перехода, до T2 — за 1.
- В одной фазе не больше 4 тайлов (фазы 1 и 6), значит отчёты вайпа размазаны по времени.
- Биом задаёт землю, лес, реку и веса POI (§6.3). Вид ивента к тайлу не привязан (§6.6).

## 3. Время: циклы и вайпы

### 3.1 Константы

| Константа | Значение |
|---|---|
| `TILE.CYCLE_MS` | 45 мин — у каждого тайла свой цикл; карта живёт ровно цикл, перекрывающихся копий нет |
| `TILE.PHASES` × `TILE.PHASE_STEP_MS` | 9 фаз × 5 мин |
| `TILE.PREWARM_MS` | 30 с — комната создаётся до старта цикла |
| `TILE.LOBBY_ENTRY_CLOSE_MS` | 10 мин — вход из лобби закрывается до вайпа |
| `TILE.AUTO_PICK_MIN_LEFT_MS` | 20 мин — минимум до вайпа для `Auto`, первого рейда и новичков |
| `TILE.HARD_STOP_MS` | 60 с после вайпа — жёсткая остановка комнаты |
| `TILE.WARN_AT_S` | 600, 300, 180, 60, 10 — пороги предупреждений (§12.4) |

### 3.2 Расписание
- Фаза тайла: `slot(q, r) = mod(2q + 5r, 9)`. Цикл k: `startsAt = k·CYCLE_MS + slot·PHASE_STEP_MS`,
  `wipeAt = startsAt + CYCLE_MS`, текущий цикл `tileCycleAt(now) = floor((now − slot·PHASE_STEP_MS) / CYCLE_MS)`.
  Сетка привязана к UTC (как сейчас `WORLD.CYCLE_MS`), эпоха нумерации карт — та же.
- **Соседи не вайпаются близко.** Разница фаз соседей по модулю 9 — {4, 6, 2, 5, 3, 7} для шести направлений, то есть
  сосед вайпается на 10–35 мин позже меня (по кругу). Когда у меня остаётся `GATE.CLOSE_MS`, у любого открытого соседа
  ≥ 13 мин.
- **Вход из лобби.** Шесть T1 стоят в фазах 2..7. Окно закрытия входа (`LOBBY_ENTRY_CLOSE_MS`) закрывает одновременно
  не больше двух T1, значит **на L3 всегда открыто ≥ 4 T1**. На меньших уровнях открытости (§4): L2 (фазы T1 2, 4, 6, 7) —
  всегда ≥ 2; L0/L1 (только сектор A, фазы 2 и 6) — всегда ≥ 1, и у него до вайпа ≥ 20 мин (ниже).
- **Сектор A — опорный:** его T1 в фазах 2 и 6, в 20 мин друг от друга, поэтому в любой момент у одного из них до вайпа
  ≥ 20 мин. У сектора C (фазы 4, 7) минимум 15 мин, у B (3, 5) — 10 мин; отсюда порядок открытия секторов (§4).
- **Жизнь комнаты:** `startsAt − PREWARM_MS` — хост создаёт комнату и регистрирует её (`raids/open`); `startsAt` — часы матча
  идут (`clockMs = now − startsAt`); вход из лобби до `wipeAt − LOBBY_ENTRY_CLOSE_MS`; прибытия через ворота до
  `wipeAt − GATE.CLOSE_MS`; `wipeAt` — MIA всем, кто в комнате; `wipeAt + HARD_STOP_MS` — комната уничтожается.
  Новый экземпляр тайла открывается в момент вайпа старого.
- **Ключи.** Глобального `cycle_id` больше нет: ключ комнаты — `(world_id, tile_key, tile_cycle)`. Это касается `raids`,
  `raid_entries`, `pvp_kills`, ленты мира, периодов лидербордов (период `map` → `day`, §12.6).
- **Погода и время суток** — функции мирового времени UTC, а не цикла тайла: по обе стороны ворот одинаковое небо.
  В коде (WP-7, shared `environment.ts`): комната тайла (`BattleState.tile` задан) берёт небо мира — `envConfigOf`
  кладёт в конфиг `worldStartMs` = `BattleState.startedAt` (стена часов комнаты), погода — из мирового таймлайна
  (`worldDaySchedule`: цепочка сегментов и молний на сутки UTC, сид — номер суток; комната видит срез со сдвигом на
  свой старт), время суток — `worldTodAt` (с темпом часов рейда, по кругу в дневном окне
  `RAID_TIMES`: ночь выключена, Влад 11.10; ночная строка в `RAID_TIMES` расширит окно). Две комнаты любых фаз в один
  момент показывают одну погоду, свет и час; Steppe — прежнее небо рейда по сиду. Клиент передаёт `tile` и
  `startedAt` в `envConfigOf` (renderer, effects, intro, ambience).
- Часы матча управляют временем ивентов, респаунами, ранним закрытием эвакуаций, отметками реплея. Сетка UTC — только
  вайпом, номером карты и планом ивентов.
- В коде — `map/hex/schedule.ts` (WP-4): `tilePhase`, `tileCycleAt`, `tileCycleOf` (все моменты цикла: prewarm, старт,
  закрытие входа из лобби, закрытие ворот, вайп, жёсткая остановка), `msToWipe`, `lobbyEntryOpen`, `gateArrivalsOpen`,
  `autoPickOk`, `tileRoomsAt` (комнаты тайла в момент времени: две — в `PREWARM_MS` до старта и в `HARD_STOP_MS` после
  вайпа). Фаза 0 совпадает с прежней сеткой: цикл k вайпается в (k + 1) × `WORLD.CYCLE_MS`.

## 4. Открытая часть мира (против «мёртвого мира»)

При онлайне в единицы и десятки человек 27 тайлов пустеют. Открытая часть мира определяется автоматически по числу
**активных** игроков (`active_fill`, §5.2).

### 4.1 Константы (`OPEN_LEVEL`)

| Уровень | Открыто | Тайлов | Условие: p75 активных одновременно за 7 дней |
|---|---|---|---|
| L0 Core | сектор A, кольца 1–2: 1,0 · 1,−1 · 1,−2 · 2,−2 · 2,−1 · 2,0 | 6 (2 T1, 3 T2, 1 T3) | < 24 |
| L1 | сектор A | 9 | 24–79 |
| L2 | секторы A + C | 18 | 80–159 |
| L3 | весь мир | 27 | ≥ 160 |

| Константа | Значение |
|---|---|
| `OPEN_LEVEL.RECALC_AT_UTC` | 00:05 UTC, в cron `economy-daily` |
| `OPEN_LEVEL.DOWN_AFTER_DAYS` | 2 — понижение, только если условие держится 2 суток подряд и текущий уровень простоял 2 границы суток UTC (аварийное повышение и ручная правка не откатываются ближайшим пересчётом) |
| `OPEN_LEVEL.RUSH_FILL` / `RUSH_HOLD_MS` | 0.7 / 10 мин — аварийное повышение, если открытые тайлы заняты на ≥ 70 % `SEAT.CAP` 10 мин |
| `OPEN_LEVEL.RUSH_SAMPLE_EVERY_MS` / `RUSH_SAMPLE_GAP_MS` | 1 мин / 2 мин — W пишет выборку заполненности раз в минуту; окно засчитывается, только если от якоря до `now` соседние выборки (и последняя с `now`) не дальше 2 мин друг от друга: один пропуск допустим, старый якорь или застрявший сборщик повышения не дают |
| `OPEN_LEVEL.NO_OVERRIDE_LAST_DAYS` | 14 — в последние 14 дней сезона ручные правки запрещены |

### 4.2 Правила
- Повышение — сразу; понижение — по `DOWN_AFTER_DAYS`. Порядок секторов: **A → C → B** (у A+C фазы T1 {2, 4, 6, 7}).
- **Тайл запечатывается и открывается только на своём вайпе**: комната следующего цикла просто не открывается (или
  открывается). Набор открытых тайлов меняется без MIA. За цикл до печати на карте мира у тайла плашка
  `Closes after this wipe`, в ленте — `Sector C closes — low population`. Ворота в запечатанный тайл — `Sealed`.
  В коде (WP-7): строка `sector_closes` уходит при записи понижения (дневной пересчёт — после коммита, ручная правка),
  по строке на сектор, теряющий тайлы (L1 → L0 — внешние тайлы сектора A); производитель — `postFeed` WP-14
  (`lib/world/events.ts`) через `lib/world/feed-post.ts`.
- Ивенты и боссы планируются только на открытых тайлах (`openTiles(server, at)` из shared, `map/hex/open-level.ts`).
  `server` — уровень сервера или список его смен `{at, level}` (cron, аварийное повышение, ручная правка). Цикл k тайла
  решает уровень, действующий в момент создания его комнаты (`startsAt − PREWARM_MS`); смена позже ждёт следующего
  вайпа. `tileOpenState` отдаёт `open`, `closesAfterWipe` (плашка на карте мира) и `opensAfterWipe`.
- Пересчёт (`recalcOpenLevel(server, dailyP75, now)`; `server` — та же история уровней, текущий — уровень на `now`):
  повышение — сразу до уровня последних суток; понижение — когда каждые из последних `DOWN_AFTER_DAYS` суток заработали
  меньше текущего **и** с последней смены уровня (`openLevelChangedAt`) прошло не меньше `DOWN_AFTER_DAYS` полуночей UTC,
  до наибольшего уровня этих суток (можно сразу на два уровня). Иначе аварийное повышение в 23:00 или ручная правка
  откатывались бы пересчётом в 00:05: p75 за 7 дней их ещё не видит. Полночи, а не отметки 00:05 — cron, сработавший
  чуть раньше или позже, считает так же. Нечисловое p75 суток — нет замера, а не пустой сервер: пропуск последних суток
  ничего не меняет, пропуск среди последних `DOWN_AFTER_DAYS` суток не даёт понизить. Строка истории с нечисловым
  временем или уровнем пропускается, уровень вне L0–L3 прижимается к краю (одна битая строка не роняет планировщик).
  Аварийное повышение (`rushRaise(server, samples, now)`) — на один уровень: выборки заполненности открытых тайлов
  ≥ `RUSH_FILL` всё окно `RUSH_HOLD_MS`. Заполненность — `openSeatFill(server, at, held)`: Σ занятых мест / Σ
  `tileSeatCap` по тайлам, открытым в момент выборки (`openTiles(server, at)`, T1 — по местам ворот), а не по набору
  уровня: после смены уровня тайлы открываются и запечатываются по одному на своих вайпах. Окно меряет только текущий
  уровень: выборка-якорь (последняя не позже `now − RUSH_HOLD_MS`) — не раньше последней смены уровня
  (`openLevelChangedAt`; запись с тем же уровнем — не смена), и с якоря открыт ровно набор уровня (после понижения —
  лишние тайлы уже запечатаны). Поэтому следующее
  аварийное повышение ждёт, пока новые тайлы откроются на своих вайпах (до цикла тайла), и ещё `RUSH_HOLD_MS` полной
  заполненности; двух повышений на одних выборках не бывает. Выборки должны покрывать окно: от якоря через все выборки
  до `now` ни один промежуток не длиннее `RUSH_SAMPLE_GAP_MS`. Поэтому одна старая выборка, две выборки на краях окна
  или сборщик, который замолчал, уровень не поднимают. Выборки позже `now` и с нечисловым временем не учитываются,
  порядок выборок не важен.
- Хэш карт от печати не меняется — сборка оболочки не нужна.
- Ручная правка: `economy_params.world.open_level_override`, пишет только аккаунт Влада, действует со следующего вайпа
  тайла, каждая правка — строка публичного changelog на `/season` (время, было → стало, причина). Запрет в последние
  `NO_OVERRIDE_LAST_DAYS` суток — `openLevelOverrideAllowed`. В коде (WP-7): правка — строка `world_tile_open`
  (`source = 'override'`) через `POST /api/admin/world/level` или CLI `apps/web/scripts/world-level.ts --as <id>`;
  пишут только id из env `WORLD_LEVEL_WRITERS` (аккаунт Влада; пусто — никто), остальные админы читают. Публичный
  журнал для `/season` — `GET /api/world/levels?server=` (`WorldLevelLogDto`: уровень сейчас и смены — время, было →
  стало, источник, причина; без id аккаунта); вкладку рисует WP-15.
- Тест (`hex-layout.test.ts`): на каждом уровне набор связный и у каждого открытого тайла есть открытый сосед ближе к T1
  (по числу переходов во всём мире; у T1 — эвакуация E0); набор открытых тайлов меняется только на вайпе тайла.
- **S1 стартует на L0/L1** (по факту онлайна), дальше уровни меняются сами.

## 5. Серверы и хосты

### 5.1 Константы (`SERVER`)

| Константа | Значение |
|---|---|
| `SERVER.CAPACITY` | 500 игроков на сервер (решение Влада) |
| `SERVER.ACTIVE` | активная сессия: уровень ≥ 5, ставка ≥ 150 ¢ (`stakeCentsOf`), ввод за последние 2 мин |
| `SERVER.NEW_AT_FILL` / `NEW_HOLD_MS` | 0.9 / 10 мин — новый сервер, когда у **всех** открытых серверов `active_fill` ≥ 90 % 10 мин (Влад; уровень открытости не условие — план §5 п. 242) |
| `SERVER.DRAIN_FILL` / `DRAIN_HOLD_MS` | 0.1 / 6 ч — сервер (кроме первого) с `active_fill` < 10 % уходит в `draining` |
| `SERVER.HOSTS` | 4 процесса на сервер: `eu1-h1..h4`, порты 127.0.0.1:2571–2574 |
| `SERVER.ASSIGNMENT_POLL_MS` | 2 с — опрос хостом `GET /api/world/assignment` |
| `SERVER.HEARTBEAT_MS` / `OFFLINE_AFTER_MS` | 5 с / 20 с |
| `SERVER.SLEEP_AFTER_MS` / `SLEEP_TICK_HZ` | 60 с / 1 Гц |
| `SERVER.STALE_VOID_MS` | 15 мин без heartbeat → void комнаты |

### 5.2 Две метрики загрузки
- `load` — все, кто держит место (§7.4). Нужна для `server_full` при `load ≥ CAPACITY`.
- `active_fill` — только активные сессии (`SERVER.ACTIVE`) / `CAPACITY`. Нужна для уровней открытости (§4), новых
  серверов и `maxLive` ивентов (§9.2). Простаивающие альты на бесплатном ките её не двигают.

### 5.3 Выбор сервера
- Игрок выбирает сервер сам и **только в лобби**, без активной сессии (решение Влада). Отряд всегда на сервере лидера.
- По умолчанию подсвечен `Recommended`: домашний сервер гильдии, если там есть место (правило домашнего сервера —
  `GUILD_SEASON_RULES.md` §5.6), иначе сервер < 90 % с наибольшим числом гильдийцев, затем друзей.
- `users.world_server` хранит выбор. Ошибки: `in_raid` (`Your gear is in a raid on EU-1`), `server_full`
  (`Server is full — try EU-2`), `party_elsewhere` (`Your party is on EU-2. Switch?`).
- В коде (WP-7): `apps/web/src/lib/world/servers.ts` — `recommendServer` (дом с местом, даже ≥ 90 %; иначе открытый
  сервер < 90 % с наибольшим числом гильдийцев, затем друзей, затем первый; если все ≥ 90 % — любой с местом;
  `starting` / `draining` / `maintenance` / `full` — никогда), `serversMe` (`pinned`: сначала `in_raid`, потом `party`),
  `worldMinute` (новый сервер — `nextServerId`, по одному; `draining` — не первый сервер, выборки без дыр больше
  `RUSH_SAMPLE_GAP_MS`). Тесты — `hex-world.test.ts`, блок «servers».

### 5.4 Хосты, маршрутизация, директор
- У каждого процесса **уникальный** `GAME_SERVER_ID`; деплой-скрипт отказывается запускать процесс с id, который уже жив.
  void-orphans трогает только комнаты своего `server_id` (как сейчас), поэтому падение одного хоста не задевает другие.
  `deploy/scripts/bluegreen.sh up` считает id живым в трёх случаях:
  - id есть у работающего контейнера на этой машине — в метке или в окружении, в любом compose-проекте;
  - id есть в окружении процесса на этой машине (`/proc`);
  - у id есть свежий heartbeat комнаты (`room_heartbeats.server_id` = `GAME_SERVER_ID`, `room_heartbeats.at`, моложе
    `OFFLINE_AFTER_MS` + 10 с). Так ловится процесс на другой машине или стенд на той же базе. Колонки — предложение
    к миграции 034, `HEX_WORLD_PLAN.md` §5 п. 114.

  Пока колонок нет, вместо heartbeat отказывают `running`-комнаты этого id; `--takeover` снимает отказ после ручной
  проверки.
- Один hostname (для iDos `IframeConnectHosts`), разделение по пути: `wss://game.spoils.gg/h1/` … (nginx `location /hN/`).
  URL комнаты — в `raids.host_path`; `lib/colyseus.ts` держит Map url → Client. Colyseus 0.16 с endpoint с путём
  проверен вживую (WP-17, `deploy/scripts/nginx-colyseus.e2e.test.mjs`): `spoils.conf` в nginx по TLS, `joinById`,
  обрыв и `reconnect` по токену через `/h1`, `/h4b` и без пути. Хост видит `/matchmake/…` и
  `/<processId>/<roomId>?sessionId&reconnectionToken` — nginx срезает `/hN` и сохраняет query. Сам Colyseus 0.16
  стерпел бы и префикс (matchmake ищет `/matchmake` в любом месте URL, сокет читает два последних сегмента), срез нужен
  для express-маршрутов хоста (`/healthz`).
  Compose задаёт хосту env `GAME_HOST_PATH` (`/h1`…`/h4`, green `/h1b`…`/h4b`) и id `<WORLD_SERVER_ID>-h1`…
  (`docker-compose.yml`, `docs/OPERATIONS.md` «Хосты, миграции, blue/green и окно обслуживания»). Как хост и
  `world_tiles` используют эти id и путь — предложение WP-17 для WP-7 (`HEX_WORLD_PLAN.md` §1 WP-17 «Интерфейс деплоя»,
  §5 п. 113): id оканчивается сегментом пути, `world_tiles.host_id` / `next_host_id` хранят ровно эти id;
  `check-hosts.mjs` и `bluegreen.sh move` это проверяют.
- `TileDirectory` заменяет `WorldDirectory`; `MAX_SHARDS`, `pickWorldShard` и копии карт уходят. Тайлы раскладываются по
  хостам по ожидаемой нагрузке открытых тайлов (`world_tiles.host_id`); переезд — через `next_host_id` на вайпе тайла.
- Раз в `ASSIGNMENT_POLL_MS` хост вызывает `GET /api/world/assignment?host=` (HMAC). Ответ: свои тайлы и циклы, планы
  ивентов, состояние соседей для ворот (alive, wipeAt, места, sealed, `protocolV`), хопы в его комнаты, новые строки ленты.
- Раз в `HEARTBEAT_MS` хост шлёт `POST /api/world/heartbeat`; W делает upsert в **unlogged** `room_heartbeats`
  (`seat_holders`, люди, тела, `runtimes_left`, `step_p99`, `by_side`). Таблицу `raids` heartbeat не трогает и не спорит за
  блокировки с reserve.
- **Web никогда не вызывает `generateMap`.** CI генерирует модуль `packages/shared/src/map/hex/world-s1a.ts`
  (`worldDigest`, хэш каждого тайла, зоны, ворота, двор, точки боссов, эвакуации); тест сверяет его со свежей генерацией.
  Веб читает его из `@extract/shared`: `worldMetaFile(layoutId)`, `worldTileMeta(mapId)` (`map/hex/world-meta.ts`). Это
  TS-модуль, а не `.json`: пакет отдаёт только `dist/*.js`, а Node (хост на `node:20`) требует для JSON атрибуты импорта.
  Хост при старте шлёт `worldDigest`; расхождение с данными веба — `layout_mismatch`: тревога и отказ `raids/open`.
- Хост строит статические рантаймы своих тайлов до `listen` (оценка ~50 мс и ~14 МБ на тайл — замерить, WP-6).
  В коде (WP-7): `TileDirectory.prepare` берёт первое назначение и строит рантаймы тайлов, которые оно открывает
  (`world/assignment.ts` `warmAssigned`), до `listen` в `index.ts`; новые (тайл, набор двора) из следующих назначений
  строятся на опросе, а не при создании комнаты. Замер локально (14.10): 30–95 мс генерация и 6–16 мс рантайм на тайл,
  ~10–15 МБ на тайл, 9 тайлов L1 — 0,6–1,2 с.
- **В коде (WP-7).** Хост — `apps/game-server/src/world/tile-directory.ts` (`TileDirectory`; процесс выбирает его, когда
  задан `WORLD_SERVER_ID`, `world/host.ts`): опрос `GET /api/world/assignment?host=&world=&digest=&feedAfter=` (HMAC по
  строке запроса), комната на цикл тайла с `prewarmAt` до `hardStopAt`, `raids/open` с частью `tile`, heartbeat раз в
  `SERVER.HEARTBEAT_MS`, допуск. Контракт — `packages/shared/src/world-api.ts` (`WorldAssignment`, `HostHeartbeat`,
  `seatRefusal`). W — `apps/web/src/lib/world/*`: `world-state.ts` (сервер, тайлы, комната и heartbeat каждого тайла,
  раскладка по хостам `defaultTileHosts`), `assignment.ts`, `heartbeat.ts`, `seats.ts`, `servers.ts`, `open-level.ts`,
  `hex.ts`. Комната гекса — строка `raids` с `kind = 'tile'`. Хост с другим `worldDigest` получает `layout_mismatch` и
  комнат не открывает. Сторона хоста контракта — `world/assignment.ts` (назначение без web: тайлы уровня
  `WORLD_DEV_LEVEL`, прогрев) и `world/heartbeat.ts` (места по §7.4, активные сессии, тело heartbeat).

### 5.5 Комната тайла: один экземпляр, сон, крах
- **Один экземпляр на `(world, tile, tile_cycle)`**, уникальный индекс `raids_tile_cycle (world_id, tile_key, tile_cycle,
  reopen)`; `reopen > 0` разрешён только с `reopen_empty`. Свежий лут внутри цикла никогда не создаётся.
- **Сон.** Нет людей, тел и хопов в полёте `SLEEP_AFTER_MS` → комната засыпает: `Match` в памяти, сим не идёт, реплей не
  пишется, патчей нет; тикают только таймеры ивентов и респаунов с частотой `SLEEP_TICK_HZ`. В коде (WP-7): интервал
  `BattleRoom` переходит на `SLEEP_TICK_HZ`, тик спящей комнаты — только `Match.step` (таймеры) и web-отчёты (выход,
  конец), без реплея (открытый чанк запечатывается при засыпании), телеметрии, видимости, патчей, `ev` и позиций отряда;
  `Match.wake` (допуск) сразу возвращает полный темп. Контейнеры, слоты бюджета
  (§10.5), босс, аирдроп и `minted` ивента сохраняются. Просыпается на reserve хопа или допуске (в `onAuth`, до
  `addHuman`); часы перескакивают на `now − startsAt`; окна ивентов, прошедшие во сне, получают `EXPIRED` с `minted = 0`.
  Тест: выйти и вернуться внутри цикла → 0 новых бросков контейнеров.
- **Крах хоста.** void-orphans хоста возвращает снаряжение входа (находки теряются, как сейчас). Хост сразу открывает свои
  тайлы на текущий цикл как `reopen_empty`: все контейнеры открыты, бюджет торгуемого 0, нет аирдропа, босса и ивента
  (ивент получает `VOID`); гарнизон стоит, ворота работают. На карте мира — `Restarted · looted`; игрокам —
  `Server restarted — your gear is back in your stash`. Полный лут — со следующего вайпа. Тест: перезапуск → 0 созданных
  предметов. Правило `OPERATIONS.md`: никогда не перезапускать все хосты разом. В коде (WP-7): строки — shared
  `TILE_RESTARTED_LABEL`, `SERVER_RESTARTED_LABEL` (`world-api.ts`; плашка тайла — `hexTilePlate` по `reopenEmpty`);
  «последняя сессия кончилась крахом» (её вход void вместе с комнатой тайла: void-orphans или протухший heartbeat) —
  `lib/world/restart.ts`, лобби получает `MeWorldDto.restarted`, попытка rejoin — `not_on_map` с этой фразой.
- Void только в двух случаях: void-orphans при падении хоста и протухший heartbeat (`STALE_VOID_MS`). Ленивая грация
  `voidStaleForUser` отсчитывается от последнего heartbeat комнаты, а не от `ends_at`.

### 5.6 Нагрузка (оценка, не замер)
- SCALING: ~+4 МБ на клиента, ~100 МБ на заполненную комнату; сон снимает затраты с пустых тайлов.
- Пик: 1–1,5 ГБ RSS на хост, 4–6 ГБ на сервер, `--max-old-space-size=3072`.
- **[Влад, деньги]** VPS на 8 vCPU и 32 ГБ под один полный сервер. До покупки — нагрузочный тест одного хоста:
  7 тайлов, 125 клиентов, гарнизон T4 и ивент; цель — тик p99 ≤ 10 мс, RSS за полный цикл (WP-18).
- Трафик: 500 × 2,5–10 КБ/с ≈ 10–40 Мбит/с; при круглосуточной полной загрузке 3–13 ТБ в месяц — выше текущих 2 ТБ.

## 6. Генератор тайла

### 6.1 Вызов
- `generateTile(def)` в `map/hex/tile.ts`; `generateMap(id)` раздаёт вызовы: `steppe` — старый шаблон, `hex/…` — тайл.
- Размер — параметр `GenCtx`, а не `WORLD.BLOCKS`; форма — маска гекса `TILE.HEX` в `MapData` (`shape`), у Steppe маски нет.
- **Версии:** `TILE_GEN_VERSION = 1`; `MAP_GEN_VERSION = 5` остаётся за Steppe.
- **Карта тайла живёт весь сезон** (сид из `layoutId` и ключа тайла) **[Влад]**. Разнообразие циклов дают план ивентов,
  лут, NPC, погода. Новая карта тайла — только с новой раскладкой на границе сезона.
- **В коде (WP-5):** `generateTile(def)` в `map/hex/tile.ts`, вход — `tileDef(layout, key)` (тир, биом, имя, края по
  раскладке); сид — `tileSeed` = FNV-1a от `hex/<layoutId>/<q>/<r>` и `TILE.GEN_VERSION` (`TILE_GEN_VERSION = 1`).
  `generateMap("hex/…")` строит тайл раскладки, которую знает сборка (иначе ошибка), мемоизирует и ставит слой замков и
  наборы двора в индекс. `MapId` — `"steppe"` или `hex/${string}`; `MAP_IDS` по-прежнему перечисляет только шаблонные
  карты, тайлы проверяет `isHexTileId`. Карта тайла несёт `shape`, `tile`, `edges`, `gates`, `site` (у Steppe их нет).

### 6.2 Конвейер (порядок важен для потоков rng)
1. Маска гекса: клетки земли и ходьбы вне гекса — `RIM`; граница тайла — шесть краёв гекса (§2.2).
2. План краёв: резерв ворот, коридоров и точек прибытия на серединах краёв `gate` (§7.1), E0 на краю `home`.
3. На T2–T4 — двор ивента (§6.6) в центре гекса, резервируется первым.
4. Зоны POI по рецепту (§6.3): по одной в углы гекса (на T1 ещё центр), сетка 0,25 блока; отступы — 0,6 блока от края
   гекса, 0,5 блока от поля двора, 1,0 блока между зонами; вне коридоров ворот.
5. Дороги: от каждого края `gate`/`home` к двору (T2–T4) или к центральному узлу (T1); минимальное остовное дерево плюс
   1 ребро; асфальт 256 px, грунт 160 px.
6. Река (по биому): входит и выходит у вершин гекса или через края `rim`, не через середины краёв с воротами; ≥ 2
   переправы, ≥ 1 500 px от ворот и двора.
7. `paintTerrain`, `reserveTerrain`.
8. Эвакуации (§8.2), POI-архетипы, спавны (только T1, §8.4), пропсы, точки лута, точки боссов.
9. Баланс плотности по `TILE_SPOTS` (§6.4), ambient, посты NPC, `validateTile` (§6.8), слой замков.

**Как это сделано (WP-5, трактовки по умолчанию — план §5 п. 86–109):**
- Зоны: рецепт (`tileRecipe`) даёт зоны по строке `GEN.RECIPES` с видом из весов биома (тир ≥ 3 — из
  `GEN.DEEP_ZONE_KINDS`; зона босса — вид, где есть его здание: Warden — rail/industrial, Foreman — industrial/rail,
  Commander — military/industrial). Угловая зона встаёт в ближайшую к своей вершине (со сдвигом от сида ≤
  `GEN.ZONE_CORNER_JITTER_PX` по каждой оси) позицию сетки 0,25 блока, которая проходит все правила шага 4 (отступы,
  `GATE.CLEAR.ZONES`, коридоры ворот с запасом `GEN.ZONE_CORRIDOR_PAD_PX`, `GEN.ZONE_EXTRACT_CLEAR_PX` за радиусом
  эвакуаций — его держит и платная эвакуация T2, которую ставят позже); размер, который не влез, ужимается на 64 px до
  нижней границы класса; не влезла нигде — другие углы, потом новая раскладка (до `GEN.ZONE_ATTEMPTS`). На T1 углы
  края `home` (там E1/E2) идут последними. Имена зон — угол и вид («East Farm»), центр T1 — имя тайла и вид. Строители `pois.ts` выбраны по виду (`buildHexZone`); у деревни — своя
  улица N–S, у блокпоста — дорога W–E, у ж/д — два пути, у центра T1 — перекрёсток города, военная база ставит ворота
  стены там, где в неё входят дороги.
- Дороги: из каждого края `gate`/`home` — прямо по коридору (v до `GATE.CORRIDOR.V` + 256), затем с изгибом к узлу
  (двор на T2–T4, центр гекса на T1); зоны присоединяются минимальным остовным деревом по узлу и центрам зон плюс
  `GEN.ROAD_EXTRA_EDGES` ребро (зона с центром в узле — центр T1 — считается самим узлом: ни ребра нулевой длины, ни
  лишнего дубля). Асфальт — дорога `home` и пара ворот конвоя, остальное грунт.
- Река: бросок шанса биома делается до зон (первое число потока `river`). Устье — любая точка края `rim` или участок края
  `gate`/`home` дальше `GEN.RIVER_CLEAR_PX` от его середины (к вершинам), никогда не ворота; два устья на разных краях
  и не ближе `GEN.RIVER_MIN_SPAN_PX` друг к другу. Русло ищется на сетке `GEN.RIVER_CELL_PX` из свободных клеток: ≥
  `GEN.RIVER_CLEAR_PX` от центров ворот и от прямоугольника двора, берега вне коридоров, `GEN.RIVER_ZONE_CLEAR_PX` от зон
  (берег и 64 px), `GEN.RIVER_EXTRACT_CLEAR_PX` от эвакуаций, глубже `GEN.RIVER_INNER_DEPTH_PX` от края между устьями;
  пара устьев из одной связной области (дальняя треть кандидатов, от сида), Дейкстра с целыми шагами 10/14, надбавкой у
  препятствий и шумом от сида — русло петляет по просветам; затем упрощение (отклонение ≤ `GEN.RIVER_SIMPLIFY_PX`,
  каждый отрезок перепроверяется). На T1 сперва пробуются устья там, где спавнов и так нет (≤ `GATE.CLEAR.SPAWNS`
  от ворот, ≤ `EVAC.T1_SPAWN.E0_CLEAR_PX` от E0): устье в полосе спавнов отрезало бы место под спавн. Дорога над водой —
  мост с настилом на `GEN.BRIDGE_PAD_PX` шире дороги с каждой стороны (косой переезд остаётся проходимым); меньше
  `GEN.RIVER_MIN_CROSSINGS` мостов — броды (квадрат `SHALLOW` со стороной `GEN.RIVER_FORD_PX`, дальше
  `GEN.RIVER_FORD_SEP_PX` от мостов и друг от друга). Не нашлось русла за `GEN.RIVER_PAIRS` пар устьев — раскладка зон
  перерисовывается (до `GEN.RIVER_ZONE_REDRAWS` раскладок, со второй половины — и с новым сдвигом двора); не нашлось и
  так — тайл без реки. Замер 14.10 (160 сидов × 27 тайлов): русло находится для каждого броска, доля тайлов с рекой —
  шанс биома.
- Земля между лесом — трава на всех биомах (вид биома рисует клиент), лес — `GEN.BIOMES[b].forest` клеток гекса с
  полосой у края, всё снаружи — `TERRAIN.RIM`.
- Плотность: тайники и точки лута дикой местности ставятся по `TILE_SPOTS` тайла, затем после заливки (недостижимое и
  ближе `GATE.CLEAR.LOOT` к воротам — долой) `balanceTileSpots` приводит каждый тир контейнеров к строке ровно (лишние
  убираются по сиду, недостающие — снаружи в зонах того же тира, затем в диких местах рядом с ними), сейфы — ровно,
  точки лута — ровно. Охотничьи домики — только на T1/T2 (у T3/T4 в строке нет контейнеров тира 1). В поле двора
  контейнеров и точек лута нет.
- Посты NPC: лагеря зон, посты зданий (как на Steppe), посты двора (`GEN.SITE_POSTS`, вид поста `site`, зона null, тир
  тайла) и ровно `GEN.ROAD_CAMPS` дорожных лагеря у дорог ворот, `home` и связок — сперва с отступами Steppe
  (`NPC.ROAD_CAMP_ZONE_CLEAR_PX` от зон, `NPC.ROAD_CAMP_SEP_PX` между лагерями), недостающие — с
  `GEN.ROAD_CAMP_RELAXED` (угловые зоны гекса оставляют мало дороги на отступе Steppe: без этого 12 тайлов s1a из 27
  получали 0–1 лагерь); все — ≥ `GATE.CLEAR.POSTS` от центров ворот и точек прибытия, `NPC.SPAWN_CLEAR_PX` от спавнов
  (посты зданий — `POI_GARRISON.SPAWN_CLEAR_PX`), `NPC.EXTRACT_CLEAR_PX` от эвакуаций, на достижимой земле. Затем
  гарнизон (§6.5): зонам добавляются посты, пока их хватает на минимум POI, и, если ожидаемое число NPC меньше
  `NPC_TILE.TIERS[t].garrison`, — заставы; последним генератор раздаёт постам классы NPC по смеси (§6.5).

| Число генератора | Значение |
|---|---|
| `GEN.ZONE_CORNER_JITTER_PX` / `GEN.ZONE_ATTEMPTS` | 900 px по каждой оси / 12 раскладок зон |
| `GEN.ZONE_EXTRACT_CLEAR_PX` / `GEN.ZONE_CORRIDOR_PAD_PX` | зоны — 400 px за радиусом эвакуации (и платная эвакуация T2 — от зон) / 128 px запаса от коридоров ворот |
| `GEN.ROAD_CAMPS` / `GEN.ROAD_CAMP_RELAXED` | 2 дорожных лагеря на тайл / недостающие — 256 px от зон, кандидаты через 128 px, 2 000 px между лагерями, не хватило — `NPC.POST_MIN_SEP_PX` (отступ любых двух постов) |
| `GEN.RIVER_MIN_SPAN_PX` / `GEN.RIVER_INNER_DEPTH_PX` | устья ≥ 4 096 px друг от друга / русло глубже 768 px от края (проверка — половина) |
| `GEN.RIVER_ZONE_CLEAR_PX` / `GEN.RIVER_EXTRACT_CLEAR_PX` | ось реки — 370 px от зон (полуширина 210 + берег 96 + 64) / 900 px от эвакуаций |
| `GEN.RIVER_CELL_PX` / `GEN.RIVER_SIMPLIFY_PX` | сетка поиска русла 128 px / упрощение с отклонением ≤ 192 px |
| `GEN.RIVER_PAIRS` / `GEN.RIVER_ZONE_REDRAWS` | 12 пар устьев на раскладку / 16 раскладок зон под реку |
| `GEN.RIVER_FORD_PX` / `GEN.RIVER_FORD_SEP_PX` | брод — квадрат `SHALLOW` 512 px / ≥ 1 500 px от мостов и друг от друга |
| `GEN.BRIDGE_PAD_PX` | настил моста на 96 px шире дороги с каждой стороны |
| `GATE.ARRIVALS.SCREENS` | 26 «ширм» (камни, штабели, ящики) пробуется на полосу прибытия ворот |

### 6.3 Рецепты POI и биомы (`GEN`)

| Тир тайла | POI | Тиры зон | Размеры, блоки (не больше) | Точка босса |
|---|---|---|---|---|
| T1 | 6 | 1, 1, 1, 1, 2, 2 | центр — L 4,4 (зона 2); углы — пять по 3,0 | нет |
| T2 | 6 | 2, 2, 2, 2, 2, 3 | 3,2 (зона 3), 3,0, 3,0, 2,6, 2,6, 2,6 | Warden у зоны 3 |
| T3 | 5 | 2, 3, 3, 3, 4 | 3,2 (зона 4), 3,0, 3,0, 3,0, 2,6 (зона 2) | Foreman у зоны 4 |
| T4 | 4 | 3, 3, 4, 4 | 3,2, 3,2 (зоны 4), 3,0, 3,0 | Commander у зоны 4 |

Колонки «Тиры зон» и «Размеры» — не пары по позиции: пару тир–размер задаёт пометка «(зона N)». В коде рецепт записан
по зонам (`GEN.RECIPES[t].zones`: тир, размер, центр/угол, точка босса): T1 — центр L 4,4 тира 2, углы 3,0 — четыре
тира 1 и один тира 2; T2 — 3,2 тира 3 (Warden), остальные тира 2; T3 — 3,2 тира 4 (Foreman), три 3,0 тира 3, 2,6 тира 2;
T4 — две 3,2 тира 4 (Commander у одной), две 3,0 тира 3.

- **Зоны по углам гекса.** Шесть углов (между серединами краёв, где ворота) — шесть мест под зоны, по одной зоне на угол;
  на T2–T4 центр занят двором, на T1 центр — место для зоны L. Углы под зоны рецепт берёт в порядке от сида.
  Проверено скриптом 14.10 (худший случай — все шесть краёв с воротами, двор сдвинут на 512 px в любую сторону, отступы
  §6.2, зона ≥ 1 000 px от центров ворот): все четыре рецепта помещаются. Рядом с краями `rim` места больше.
- Строители `pois.ts` привязываются к `ZoneKind`, а не к id зоны. Размеры зон в блоках: S 2,2–2,6, M 2,8–3,2 (в
  квадрате было 3,0–3,6 — угол гекса уже), L 4,0–4,4 — только в центре T1. Зоны тира ≥ 3 — military, industrial или
  rail. `NPC_CAMPS`, `ZONE_CAMPS`, `ROAD_CAMP_ROADS`, `ROOM_KEYS` переходят на вид и тир.
- Запертых комнат (`GEN.LOCKED_ROOMS`, слой замков `locks.ts`): T1 0, T2 1, T3 2, T4 2. Ключ — §10.7. Это не контейнеры
  `safe`: их число — колонка «Сейфы» `TILE_SPOTS` (§6.4); у комнаты свой тайник (§10.7), сейф может стоять и вне комнаты.

| Биом | Лес | Шанс реки | Веса POI тира ≤ 2 |
|---|---|---|---|
| farmland | 0,25 | 30 % | farm 3, village 2, gas 1 |
| steppe | 0,40 | 50 % | village 3, farm 2, gas 1, checkpoint 1, lumber 1 |
| forest | 0,62 | 40 % | lumber 3, village 1, military 1 |
| badlands | 0,15 | 0 % | gas 2, quarry 2, checkpoint 1, military 1 |
| industrial | 0,30 | 30 % | industrial 3, rail 2, quarry 1 |

### 6.4 Плотность (`TILE_SPOTS`, допуск ±5 %)

| Тайл | Контейнеры t0 / t1 / t2 / t3 / t4 | Всего | Точки лута | Сейфы (контейнеры `safe`) |
|---|---|---|---|---|
| T1 | 40 / 90 / 20 / 0 / 0 | 150 | 220 | 0 |
| T2 | 35 / 10 / 85 / 20 / 0 | 150 | 200 | 0 |
| T3 | 30 / 0 / 30 / 55 / 10 | 125 | 160 | 2 |
| T4 | 25 / 0 / 0 / 40 / 30 | 95 | 130 | 4 |

Сколько торгуемых предметов выпадает, решает бюджет тайла (§10.5), а не число контейнеров. `balanceTiers` считает
плотность по этой таблице тайла и по площади гекса (165 блоков²), а не по смешанной 24-блочной карте. Числа на тайл
остались прежними (§2.2): на 165 блоках² гекса это ~0,9 контейнера на блок² на T1/T2 против ~0,6 в прежнем квадрате.

### 6.5 NPC — одна таблица на всё (`NPC_TILE`)

| Тир | Гарнизон (посты, вкл. посты двора) | Смесь классов | Запас под ивент/босса | `npcCap` (живых одновременно) | Спавнов за цикл (`spawnBudget`) | Резерв рантаймов под людей |
|---|---|---|---|---|---|---|
| T1 | 30 | low 70 / mid 30 | 0 | 30 | 70 | 240 |
| T2 | 55 | low 15 / mid 65 / high 20 | 15 | 70 | 110 | 168 |
| T3 | 80 | mid 15 / high 60 / top 25 | 20 | 100 | 150 | 144 |
| T4 | 105 | high 30 / top 70 | 30 | 135 | 190 | 120 |

- Респаун: 1 NPC на пост через 15 мин, только доливает гарнизон до `npcCap`, не ближе 3 600 px к людям.
- Спавн NPC (респаун, ивент, подкрепление, тревога, эскорт, охрана Chemist) разрешён, только если не исчерпан
  `spawnBudget` и `runtimesLeft − резерв под людей ≥ 1`. Ивент, которому не хватает запаса, спавнит меньше и пишет
  `npc_budget_clip`. Лимит `NPC.MAX_PER_RAID` 140 сохраняется.
- Резерв под людей = 6 × наибольшая вместимость тайла (`SEAT.CAP` через ворота + `SEAT.RIVAL_EXTRA` на тайлах с ивентом,
  §7.4). Property-тест: худший случай T4 + ивент + все респауны ≤ 512 − 64 − резерв.
- Только на T4 (`NPC_TILE.T4_MOD`): небрежность прицела ×0,88, реакция −100 мс. Гильдиям это силы не даёт — одинаково
  для всех.
- Посты NPC — не ближе `GATE.CLEAR` к центрам ворот и точкам прибытия.
- **В коде (WP-5, `map/hex/tile.ts`):** гарнизон тайла — ожидаемое число NPC на его постах в цикле без ивента:
  среднее `rollNpcSpawns` (шанс постов, группы зданий, минимумы POI, лимит) по `NPC_TILE.GARRISON_SEEDS` фиксированным
  сидам матча (`tileGarrison`, по постам — `postExpectations`). Генератор доводит его до гарнизона из таблицы: (1) каждой зоне, старший тир первым, добавляются посты
  `poi` (тир зоны, отряды `CAMP_BY_TIER`) на свободной земле внутри неё, пока постов не хватит на верх минимума POI
  отрядами по `POI_GARRISON.SQUAD_MAX` (`zonePostsWanted`: тир 1 — 1 пост, 2 — 2, 3 — 4, 4 — 6) или пока есть земля;
  (2) пока гарнизон меньше 1 − `NPC_TILE.GARRISON_TOL` / 3 таблицы — заставы: посты `poi` без зоны, тир тайла, отряд
  `CAMP_BY_TIER` тира, шанс 1, — у дорог ворот, `home` и связок (за `NPC_TILE.OUTPOST_ZONE_CLEAR_PX` от зон, вне поля
  двора), потом на любой свободной земле; партиями «недостача / отряд заставы»; (3) земли под заставы не осталось (лес и
  река) — отряды застав растут на 1 NPC по кругу, до `POI_GARRISON.SQUAD_MAX`. Все — ≥ `GATE.CLEAR.POSTS` от ворот и
  точек прибытия, ≥ `NPC.SPAWN_CLEAR_PX` от спавнов и `NPC.EXTRACT_CLEAR_PX` от эвакуаций (отступы постов Steppe), вне
  леса и воды. `validateTile` требует гарнизон в пределах ± `NPC_TILE.GARRISON_TOL` от таблицы. Замер 14.10: на 27 тайлах s1a и на
  сидах — 97–107 % (до правки: T1 ~83 %, T2 ~68 %, T3 ~78 %, T4 ~55 %). Половину угловых зон у двух ворот почти всю
  закрывает отступ от точек прибытия — им постов не хватает, их недостачу несут заставы. Сколько из гарнизона
  спавнить и как доливать до `npcCap`, решает рантайм (WP-7).
- **Смесь классов (WP-5):** класс NPC поста назначает генератор (`NpcPost.cls`; `npcClassOfPost` берёт его, а без него,
  как на Steppe, — лагерь low, пост зоны по тиру зоны). Посты идут по порядку класса, который дал бы им тир (дорожные
  лагеря — low), внутри — лагеря, заставы, посты двора, посты зон, посты зданий; по этому порядку пост получает класс
  смеси, в чью долю ожидаемого гарнизона попадает его середина, затем локальный поиск у границ классов (перенос
  поста или обмен двух) сокращает промах. Младший класс смеси достаётся лагерям и заставам, старший — постам зданий;
  классов вне смеси нет (на T3/T4 лагеря не low). Точки патруля дальше половины поводка нового класса снимаются.
  `validateTile` требует каждую долю в пределах ± `NPC_TILE.MIX_TOL` гарнизона. Замер 14.10: s1a и 3 267 тайлов на
  сидах — промах ≤ 1,9 п. п. (до правки на s1a: T1 low 57 / mid 43, T2 low 2 / mid 77 / high 21, T3 low 1 / mid 4 /
  high 67 / top 27, T4 low 1 / high 22 / top 77). Числа генератора: гарнизон — среднее по `NPC_TILE.GARRISON_SEEDS`
  (16) сидам, допуск `NPC_TILE.GARRISON_TOL` 10 %, доли смеси — `NPC_TILE.MIX_TOL` 3 % гарнизона, заставы за
  `NPC_TILE.OUTPOST_ZONE_CLEAR_PX` (256 px) от зон.

### 6.6 Двор ивента (универсальная площадка T2–T4)

Решение Влада — «ивенты рандомно на T2–T4», поэтому геометрия площадки одна на тайл, а вид ивента включается на старте
комнаты. Хэш не меняется, оболочку под новые виды не пересобираем.

| Константа | Значение |
|---|---|
| `GEN.SITE_BLOCKS` / `SITE_MARGIN_PX` | 4 × 4 блока (4 096 px) + поле 512 px |
| `GEN.SITE_CENTER_MAX_SHIFT_PX` | центр двора — центр гекса со сдвигом от сида ≤ 512 px. Без сдвига прямоугольник двора в 4 328 px от центров косых ворот и в 5 012 от N/S; при сдвиге до 768 `GATE.CLEAR` ещё держится, но угловые зоны §6.3 уже не помещаются (скрипт 14.10) |
| `GEN.SITE_EDGE_DEPTH_PX` / `SITE_SPAWN_CLEAR_PX` / `SITE_MIN_ROADS` | от ворот — по `GATE.CLEAR` (до прямоугольника двора); поле двора — глубже 300 px от края гекса; ≥ 3 000 px от спавнов; ≥ 2 дороги от разных ворот |
| `GEN.SITE_BASE` | забор с 4 проходами ≥ 256 px, 6 укрытий `MOVE|SHOT`, земля `GRAVEL`/`CONCRETE`; дороги ворот к узлу двора идут по нему своей землёй (`ROAD_GROUND`: `DIRT`/`ASPHALT`); укрытия — на кольце 1 300 px от центра, сдвиг вдоль стороны до ±768 шагом 256 и ±256 по радиусу, запасные кольца 1 000 и 1 650 px (`COVER_RING_PX`, `COVER_SHIFT_MAX_PX`, `COVER_SHIFT_STEP_PX`, `COVER_RADIAL_PX`, `COVER_SPARE_RINGS_PX`) |
| `GEN.SITE_CONVOY_INSET_PX` | якоря `start`/`end` конвоя — 320 px внутрь от центров ворот |
| `GEN.SITE_POSTS` | посты двора в цикле без ивента: T2 8 / T3 10 / T4 12 (входят в гарнизон) |

- **Наборы построек.** Для каждого вида (`idle`, `oilfield`, `waterworks`, `scrapyard`, `crash`, `vault`, `lab`, `convoy`)
  генератор кладёт инертные прямоугольники и круги (flags 0) после `MapData.rects` — тот же механизм, что слой замков
  (`locks.ts`). Якоря каждого вида задаются отдельно. `convoy` использует `convoyPath`: дорогу от ворот a через двор к
  воротам b (пара ворот с максимальным расстоянием) и остовы машин вдоль неё. `idle` — 6–8 укрытий для цикла без ивента.
- **Включение.** Комната создаётся с `siteKind` из плана (§9.2) и включает флаги своего набора в копии индекса коллизий
  матча. Корневое поле `BattleState.siteKind` (uint8, 0 = нет ивента) включает тот же набор на клиенте, предсказание
  коллизий совпадает.
- **Ходьба NPC.** Наборы — «острова» не шире 256 px с коридорами ≥ 256 px; CI-тест проверяет, что связность регионов двора
  с любым набором не меняется. Дополнительно при старте процесса строятся патчи мелкой сетки ходьбы двора на каждый набор
  (~16 тыс. клеток, ~0,1 МБ на тайл); матч подставляет патч своего вида.
- Песок нефти, лужи, следы аварии — **декали** клиента по `siteKind`, на скорость не влияют; `TERRAIN.SAND` не нужен.
  Генератор кладёт двор `GRAVEL` с площадкой `CONCRETE`; песчаный двор нефтекачалки (стиль `art/hex/STYLE.md`) рисуют
  WP-9 (декаль по `siteKind`) и WP-10 (ивент).
- Двор обходят сбросы припасов и hot zones (§9.10).
- В цикле без ивента двор — обычный POI с постами `SITE_POSTS` и точкой сброса; в цикле с ивентом посты двора не спавнятся,
  их место занимают NPC ивента. Бюджет рантаймов тайла от ивента не растёт.
- **В коде (WP-5, `map/hex/site.ts`):** сдвиг двора — от сида на сетке 64 px в круге `GEN.SITE_CENTER_MAX_SHIFT_PX`.
  База: забор (гофра) в 32 px внутри прямоугольника с проходом там, где его пересекает дорога (ширина дороги + 128,
  не меньше `PASS_MIN_PX`), и проходами в серединах голых сторон, пока их меньше `FENCE_PASSES`, потом в середине самой
  длинной панели (проходы считаются по панелям, которые встанут: две дороги рядом дают один проход, панель, задевшую
  дорогу вдоль забора, `fenceLine` не ставит);
  `GEN.SITE_BASE.COVERS` мешков с песком (`MOVE|SHOT`) на кольце `GEN.SITE_BASE.COVER_RING_PX` от центра — место,
  которое заняла дорога, сдвигается вдоль стороны и по радиусу, не хватило — запасные кольца (таблица выше). Земля
  двора — `GRAVEL` с площадкой `CONCRETE`; дороги ворот приходят в узел двора (центр прямоугольника) и лежат на нём
  своей землёй — это разрешено (`GEN.SITE_BASE.ROAD_GROUND`), конвой ездит по ним; `validateTile` проверяет, что
  дорожная земля в прямоугольнике двора не дальше полуширины дороги и клетки от её оси. `MapData.site`: `rect`, `field`, `sets` (порядок `SITE_KINDS`, индекс = `siteKind`) и
  `convoyPath` (ворота a → их дорога → узел двора → дорога ворот b → ворота b; пара — самые далёкие ворота). Тела
  набора лежат только в `site.sets` с флагами «включено»; индекс коллизий дописывает их после слоя замков с flags 0,
  `setSiteKind(idx, map, kind)` включает один набор в копии матча (`matchCollisionIndex` копирует теперь и флаги
  кругов), `siteWalkPatch(map, kind)` — патч сетки ходьбы над полем двора, а у `convoy` — и над всеми остовами вдоль пути (окно `siteWalkWindow`: поле и тела набора с зазором ходьбы и клеткой; большинство остовов конвоя стоит вне поля). Якоря (`SITE_REQUIRED_ANCHORS`, виды —
  `SITE_ANCHOR_KINDS`): idle — `drop`; oilfield — `pump`, 14 `npc`, 6 `wave`; waterworks — 3 `valve` (треугольник со
  стороной 1 200 px), 9 `npc`, 4 `wave`; scrapyard — 12 `wreck` (точка, где стоит разбирающий), 8 `npc`, 6 `wave`;
  crash — `crash`, 5 `terminal` в 1 250 px, 12 `npc`; vault — `vault`, `drill`, 8 `npc`, 4 `wave`; lab — `boss`, 8 `npc`,
  6 `wave`; convoy — `start`, `end` (`GEN.SITE_CONVOY_INSET_PX` внутрь от ворот), остовы машин вдоль всего пути, вне
  коридоров. Острова
  наборов ≤ `GEN.SITE_ISLAND_MAX_PX`, между собой и от базы ≥ `GEN.SITE_CORRIDOR_MIN_PX`.

### 6.7 Хэш карты
`mapHash` (FNV-1a) дополнительно покрывает: id карты, форму игровой зоны (`TILE.HEX`: центр, `R`, `A`), ворота (slot,
x, y, r, 16 точек прибытия, укрытия коридора),
прямоугольник двора, все наборы и якоря, `convoyPath`, вид эвакуаций. Не покрывает: зоны, дороги, посты NPC, слой замков
(как сейчас). В коде (WP-5) всё это подмешивается только у карты с `shape`, поэтому золотой хэш Steppe `b069fc24` не
изменился; у наборов — и флаги тел, у эвакуаций — и `closesAtMs`. Хэши тайлов `s1a` и `worldDigest` — в `world-s1a.ts`
(`node scripts/gen-world-meta.mjs` после `pnpm shared:build`; `--check` — сверить), тест сравнивает модуль со свежей
генерацией. Хэш — **на комнату**: комната создаётся с `mapId`, `checkJoinMapHash(room, hash)`, `raids.map_hash`;
`/api/world/join` отдаёт `mapId` и `mapHash`, клиент сверяет хэш до тикета и при расхождении показывает
`Update required`, не тратя тикет.

### 6.8 `validateTile` (строгий режим, CI)
- Заливка от ворот 0 (на T1 — от E0) достигает всех ворот, всех точек прибытия, эвакуаций, якорей двора во **всех**
  наборах и пути конвоя и не выходит в `RIM`.
- Всё — внутри гекса: контейнеры, точки лута, посты NPC, точки боссов и сбросов, якоря двора — глубже 64 px от края;
  спавны — в своей полосе (`EVAC.T1_SPAWN`) и ≥ `MIN_SEP_PX` друг от друга; ни один MOVE-объект не пересекает край гекса.
- Счётчики — в допуске `TILE_SPOTS`. На T1 ≥ `EVAC.T1_SPAWNS_MIN` спавнов, на T2–T4 спавнов 0.
- Отступы `GATE.CLEAR` соблюдены; зоны не пересекаются.
- p95 генерации < 250 мс в Node.
- Property-набор: 300 сидов × все тиры × все наборы двора. Детерминизм: grep-тест `map/` покрывает `map/hex/*` —
  только целочисленная гекс-математика, без trig и `**`, компараторы с полным разбором ничьих.
- **В коде (WP-5):** `validateTile(map)` возвращает список ошибок, `generateTile` в строгом режиме бросает. Кроме
  списка выше проверяет: эвакуации по тиру (T1 — E0 «always» + E1/E2 «early», T2 — одна «paid», T3/T4 — нет) и их
  отступы, точку босса на T2–T4, число запертых комнат `GEN.LOCKED_ROOMS`, число зон рецепта и зазор
  `GEN.ZONE_GAP_BLOCKS`, ни одного MOVE-тела в коридоре ворот (наборы двора тоже), точки прибытия (число, ≥ `MIN_SEP`,
  видимость ≤ `MAX_VISIBLE`), посты ≥ `GATE.CLEAR.POSTS` и от точек прибытия, у наборов — якоря, острова и связность:
  с включённым набором каждая клетка тайла (не только поля двора: остовы конвоя стоят вдоль всего пути), до которой
  доходила базовая заливка и которую набор не занял, достижима. Property-набор — `hex-tile-t1..t4.test.ts` (по файлу на тир, идут параллельно; `HEX_TILE_SEEDS`
  уменьшает число сидов для быстрого прогона); p95 считается по времени CPU процесса без валидации. В рантайме
  `generateMap` проверяет тайл без заливок по наборам (их доказал CI для сидов раскладки).
  Эвакуации E1/E2 и платная закрываются за `EVAC.EARLY_CLOSE_MS` до вайпа (`closesAtMs`), E0 не закрывается.
  Сверх того `validateTile` проверяет то, что генератор соблюдает по построению: точки прибытия в полосе
  `GATE.ARRIVALS`; спавны T1 — ≥ `EVAC.T1_SPAWN.E0_CLEAR_PX` от E0 и ≥ `PORTER_ROAD_CLEAR_PX` от дорог носильщика, ≥
  `GEN.SITE_SPAWN_CLEAR_PX` от поля двора; зоны — 0,6 блока от края гекса и 0,5 блока от поля двора; дороги — от каждого
  края `gate`/`home` до узла, ширины `GEN.ROAD_ASPHALT_PX`/`ROAD_DIRT_PX`, асфальт только `home` и пара конвоя, ≥
  `GEN.SITE_MIN_ROADS` дорог от разных ворот во двор; реку — устья на краю (`rim` или дальше `GEN.RIVER_CLEAR_PX` от
  середины края с воротами), отступы от ворот, двора, коридоров, зон и эвакуаций, ≥ `GEN.RIVER_MIN_CROSSINGS` переправ
  (мосты и броды — `riverCrossings`); базу двора — `GEN.SITE_BASE.COVERS` укрытий `MOVE|SHOT`, ≥ `FENCE_PASSES` проходов
  ≥ `PASS_MIN_PX` в заборе, 6–8 укрытий набора `idle`, ровно `GEN.SITE_POSTS` постов двора, острова наборов ≥
  `GEN.SITE_CORRIDOR_MIN_PX` друг от друга и от базы; гарнизон и смесь классов (§6.5): у каждого поста класс, доли в
  ± `NPC_TILE.MIX_TOL`, классов вне смеси нет; ровно `GEN.ROAD_CAMPS` дорожных лагеря у дороги (не дальше полуширины + 160 px от оси, как их ставит
  генератор, и 8 px запаса на округление до пикселя), ≥
  `GEN.ROAD_CAMP_RELAXED.ZONE_CLEAR_PX` от зон и `NPC.POST_MIN_SEP_PX` друг от друга; посты — `NPC.SPAWN_CLEAR_PX` от спавнов (посты зданий —
  `POI_GARRISON.SPAWN_CLEAR_PX`) и `NPC.EXTRACT_CLEAR_PX` от эвакуаций; зоны — вне коридоров ворот (без запаса) и
  `GEN.ZONE_EXTRACT_CLEAR_PX` за радиусом эвакуаций; в поле двора нет контейнеров и точек лута; земля прямоугольника
  двора — `GEN.SITE_BASE.GROUND`, дорожная (`GEN.SITE_BASE.ROAD_GROUND`) — только у осей дорог. На каждую проверку
  есть негативный тест (`hex-tile-validate.test.ts`): сломанная копия тайла s1a на каждую строку ошибки, заливки наборов
  двора («отрезает клетки двора», «якорь недостижим») — с `skipSets: false`; утечку заливки за гекс, которую `HEX_BOUND`
  не пускает, ловит `rimFloodError` на подложенной заливке. Страж-тест там же читает раздел проверок `tile.ts` и требует,
  чтобы каждый шаблон ошибки (их больше сотни) выдал хотя бы один случай, — новая проверка без негативного теста роняет
  CI. Grep-тест детерминизма требует у каждого компаратора сортировки в `map/` разбор ничьих до
  уникального ключа (`a - b` на числах — можно).
  Замер 14.10 (под нагрузкой соседних агентов): 1 200 тайлов property-набора и ещё 3 267 (27 тайлов × 121 сид) без
  ошибок; генерация p50 39–53 / p95 113–147 / максимум 407 мс CPU (было 36–49 / 89–131: дороже смесь классов и
  добор лагерей; до реки и фаз точек прибытия — 30–36 / 70–100), порог p95 250. Порог проверяется по времени CPU
  процесса (соседние тесты не раздувают замер); по настенному времени на свободной машине (14.10, 27 тайлов s1a × 8)
  генерация p50 33 / p95 57 / максимум 90 мс, путь `generateMap` (с проверкой без заливок наборов) — p95 58 мс.

### 6.9 Клиент и CDN
- `MapWorker` генерирует тайл; `MapData` переносится structured clone (земля — transfer). Если iframe не даёт воркер —
  генерация в основном потоке под экраном перехода.
- LRU на 3 карты; текущая не вытесняется. Карта соседа готовится заранее: при выборе тайла в лобби, у открытых ворот
  ближе `GATE.PREFETCH_PX` и не позже старта канала.
- Кромка за гексом: чанки целиком вне гекса не запекаются — одна заливка кромки (скалы или обрыв по биому); на чанках
  края — земля `RIM` с мягкой кромкой. Миникарта и вкладка `Tile` оверлея `M` рисуют контур гекса и подписи ворот на его
  краях.
- Бюджет генерации на телефоне ≤ 400 мс (замерить на Seeker, среднем Android в TWA и iPhone в iframe iDos, WP-6).
  **План Б:** `GET /api/world/tile/<mapId>.bin` — immutable, кэш CDN, файлы готовит CI, клиент проверяет хэш.

## 7. Ворота и переходы

### 7.1 Геометрия ворот (`GATE`)

| Константа | Значение |
|---|---|
| `GATE.R` | 256 px — полукруг у середины края гекса (`dx² + dy² ≤ r²` внутри гекса), туда помещается отряд из 4 |
| `GATE.CORRIDOR` | в координатах края: \|u\| ≤ 384, v ≤ 1 536 (768 × 1 536 px от края), без MOVE-объектов, кроме 3 низких укрытий `VAULT|SHOT` (перепрыгнуть можно, прострелить нельзя; в коде `MOVE|VAULT|SHOT` — VAULT работает только на MOVE-теле): на краях N/S — прямоугольники 128 × 48, на косых — круги r 56 (коллизии понимают только прямоугольники по осям и круги) |
| `GATE.CLEAR` | от центра ворот: лут и контейнеры ≥ 600 px; зоны POI ≥ 1 000; посты NPC ≥ 1 800; спавны T1 ≥ 2 000; эвакуации ≥ 2 500; прямоугольник двора ≥ 3 500 |
| `GATE.ARRIVALS` | 16 кандидатов в полосе v 600–1 800 px и \|u\| ≤ 2 000 (до вершины гекса остаётся ≥ 2 000); попарно ≥ 300 px; с одной точки видно не больше 3 других (луч по SIGHT) |
| `GATE.ARRIVAL_FREE_PX` | 400 — точка свободна, если ближе нет людей |
| `GATE.PARTY_JOIN_MS` / `PARTY_SPREAD_PX` | 15 с / 150–300 px — член отряда, прошедший те же ворота, появляется рядом с первым |
| `GATE.CHANNEL_MS` | 5 000 (решение Влада) |
| `GATE.COMBAT_LOCK_MS` | 5 000 — канал не стартует, если за это время был урон между игроком и человеком |
| `GATE.LAST_START_MS` | 15 с — канал из тайла A не стартует позже `wipeAt(A) − 15 с` |
| `GATE.WARN_MS` / `CLOSE_MS` | 10 мин / 3 мин до вайпа цели (закрытие — решение Влада) |
| `GATE.COOLDOWN_MS` | 20 с после прибытия |
| `GATE.MAX_ARRIVALS` | 4 прибытия на (сессия, тайл, цикл тайла) |
| `GATE.SHIELD_READY_MS` / `SHIELD_MAX_MS` / `REVEAL_MS` | 4 с после `READY` / не дольше 15 с от прибытия / 300 мс задержки первого удара |
| `GATE.WATCH_PX` / `WATCH_MS` | 1 200 px / 45 с — «Gate watch» |
| `GATE.PUBLISH_MS` / `STALE_MS` | 2 с / 5 с — состояние ворот в `BattleState.gates` |
| `GATE.KIT_CENTS` | T3 300, T4 600 — минимальная ставка для прохода (§7.4) |
| `GATE.PREFETCH_PX` | 2 500 — клиент готовит карту соседа |

Ворота стоят на серединах краёв `gate` гекса (§2.2); все размеры выше — в координатах края (u вдоль края, v вглубь),
поэтому на прямых и косых краях геометрия одна и та же.

**Точка прибытия.** Набор кандидатов входит в хэш, **выбор делает сервер случайно** в момент прибытия: свободная точка
(`ARRIVAL_FREE_PX`); если таких нет — с наибольшим минимальным расстоянием до людей.

**В коде (WP-5, `map/hex/gates.ts`):** коридор резервируется решёткой квадратов 192 px через 128 px в (u, v) (дорога по
нему идёт, других MOVE-тел нет); три укрытия — в (u, v) = (∓224, 640) и (0, 1 088), флаги `MOVE|VAULT|SHOT`
(`GATE_COVER_FLAGS`, ревью 14.10): обойти пешком, перекатом перепрыгнуть (VAULT в коде — исключение для MOVE-тела, как у
окна), пуля не пройдёт. Без MOVE в укрытие можно было зайти и стоять внутри: пули и гранаты снаружи останавливались на
нём и не доставали игрока, а его выстрелы не выходили — неуязвимая ниша у каждых ворот. `validateTile` требует каждое
укрытие ворот в карте с этими флагами; другие MOVE-тела в коридоре — по-прежнему ошибка. Точки
прибытия (`TileGate.arrivals`) выбираются жадно из кандидатов полосы от сида: свободная земля под игрока (не вода,
брод, мост, кромка, не в здании, вне двора), достижимая заливкой, попарно ≥ `MIN_SEP`, видимость считается в обе
стороны. Чтобы видимость уложилась в `MAX_VISIBLE`, в полосе стоят «ширмы»: `GATE.ARRIVALS.SCREENS` попыток камней,
штабелей и ящиков на ворота, а кандидату, который видит слишком многих, генератор ставит камень на луч к ближайшей видимой точке (обычно
15–25 камней на ворота). Кандидаты идут в четыре фазы: сначала точка должна держаться `GATE.CLEAR.POSTS` от каждой
зоны, потом две трети, треть, без ограничения, — так точки прибытия реже ложатся у зон, и угловым зонам остаётся
земля под посты NPC. Точки всё же могут лежать в зоне POI (снаружи зданий) — посты NPC тогда держат от них
`GATE.CLEAR.POSTS` (§6.5), и ближняя к воротам часть зоны остаётся без постов. Камень, отрезавший точку от заливки,
снимает её, и ворота добирают точки в следующем круге (до 4 кругов). `validateTile` проверяет, что каждая точка лежит в
полосе `GATE.ARRIVALS` (v 600–1 800, |u| ≤ 2 000).

**Щит прибытия.** Игрок невидим, неуязвим и сам не наносит урона с момента прибытия до первого из событий:
- **действие** — выстрел, граната, подбор, взаимодействие, старт канала (движение щит **не** снимает);
- `SHIELD_READY_MS` после `C2S.READY` (клиент отрисовал первый кадр в B);
- `SHIELD_MAX_MS` от прибытия, если клиент так и не загрузился — дальше тело без клиента по обычным правилам укрытия.

Первое атакующее действие снимает щит и срабатывает через `REVEAL_MS`: из невидимости нельзя ударить первым. Отсчёт от
готовности клиента — медленный телефон не умирает на экране загрузки.

**Gate watch.** Чужой игрок, который стоит ближе `WATCH_PX` к центру ворот дольше `WATCH_MS` и не проходил через них, на
время щита виден прибывшему точкой на миникарте. Это сведения, а не сила.

### 7.2 Состояние ворот: считает сервер, клиент показывает
- Корневое поле `BattleState.gates` переписывается раз в `PUBLISH_MS`:
  `"<stampS>|<slot>,<st>,<destWipeS>,<load>;…"`. `stampS` и `destWipeS` — секунды **часов этой комнаты**
  (`(destWipeAt − startsAt этой комнаты) / 1000`), сравниваются с `BattleState.clockMs`; `load` — корзина 0–4 (§12.1).
  Парсер `parseGates`/`encodeGates` — в shared, один на сервер и клиент.
- Данные о соседях на чужом хосте хост берёт из `assignment` (§5.4). Клиент **никогда** не считает вайпы соседей по
  `Date.now`.
- Если `clockMs/1000 − stampS > STALE_MS`: все метки ворот — `No live gate data`, стрелка вайпа ведёт только к эвакуациям.
  Сервер всё равно проверяет ворота при старте канала.

| `st` | Состояние | Подпись |
|---|---|---|
| 0 | open | `→ Ridgeback · T2 · 31:12` |
| 1 | warn (≤ `WARN_MS`) | `→ Ridgeback · T2 · wipes in 6:12` |
| 2 | closed_wipe (≤ `CLOSE_MS`) | `Closed — wipe` |
| 3 | full | `Tile full` |
| 4 | sealed | `Sealed` |
| 5 | opening | `Opening…` |
| 6 | offline (heartbeat цели старше `SERVER.OFFLINE_AFTER_MS`; **никогда** не из-за версии) | `Offline` |
| 7 | drain (окно обслуживания, §15) | `Maintenance — only toward T1` |

Имя и тир цели клиент берёт из раскладки по своему `BattleState.tile` и слоту.

**Личное состояние** в общий `gates` не попадает:
- `SelfState.gateFlags` (uint8): бит 1 — первый рейд (`Finish your first raid to travel`), бит 2 — новичок
  (`NEWBIE.RAIDS`, §8.5; клиент сам пишет `Too close to wipe for your first trips` у ворот, где до вайпа цели меньше
  `NEWBIE.GATE_MIN_LEFT_MS`);
- `SelfState.gateReadyAt` (uint32, часы комнаты) — кулдаун: `Gate ready in 0:14`;
- `SelfState.shieldUntil` (uint32) — щит;
- отказы reserve приходят пакетом `ev {t:"gate", slot, deny, have?, need?, waitMs?}`: `kit_light` — ставка и минимум
  (`stakeCentsOf`, `GATE.KIT_CENTS`), `guild_limit` — занято стороной и её квота (`sideSeatCap`), `reserve_cooldown` —
  мс до следующего reserve. Подпись собирает `gateDenyLabel` (шаблоны `GATE_DENY_LABEL`); пришёл отказ без чисел —
  подпись без цифр из `GATE_DENY_FALLBACK`. Метки `open`/`warn` — `gateLabel`, кулдаун — `gateReadyLabel`:

| `deny` | Подпись |
|---|---|
| `kit_light` | `Kit too light for T3 · 240/300` |
| `guild_limit` | `Guild limit on this tile 8/8` |
| `party_no_room` | `No room for your party` |
| `tile_full` | `Tile full` |
| `arrivals_limit` | `You've crossed into this tile too often this wipe` |
| `reserve_cooldown` | `Gate busy — try again in 0:30` |
| `in_combat` | `You're in combat` |
| `too_late` | `Too late — wipe` |
| `update_required` | `Update required` |
| `busy` | `Gate busy — try again` |

### 7.3 Канал
- Длится `CHANNEL_MS`, игрок виден, его можно убить (решение Влада). Кольцо прогресса как у эвакуации.
- Выход из зоны, выстрел, лечение, перезарядка отменяют канал; урон от человека сбрасывает его в 0.
- Канал не стартует при `COMBAT_LOCK_MS` после урона между игроком и человеком (`You're in combat`) и позже
  `LAST_START_MS` до вайпа тайла A.
- Во время канала инвентарь заморожен: нельзя выбросить или переложить. Канал ворот и канал эвакуации (обычной и
  платной) взаимоисключающие: один не стартует, пока идёт другой — у сессии не бывает одновременно хопа и выхода.
- Сообщение старта канала (`C2S.GATE {slot, mapHash}`) несёт хэш карты цели, посчитанный клиентом. Расхождение —
  отказ `update_required` до того, как игрок покинет A.
- Новичок в первом рейде через ворота не проходит (§8.5).

### 7.4 Места и доступ: W — единственный арбитр (`SEAT`)

| Константа | Значение |
|---|---|
| `SEAT.CAP` | T1: вход из лобби пока занято < 24, прибытие через ворота пока < 40; T2 24; T3 20; T4 16 |
| `SEAT.SIDE_SHARE` | 0,5 на T2–T4 → одна сторона ≤ 12 / 10 / 8 мест |
| `SEAT.RIVAL_EXTRA` | +4 места сверх `CAP` на тайле с ивентом — только сторонам, у которых на тайле < 4 человек |
| `SEAT.INPUT_HOLD_MS` | 120 с — подключённый игрок держит место, если вводил за это время |
| `SEAT.IDLE_SEAT_MS` | 90 с — тело без клиента держит место (как сейчас `IDLE_SEAT_MS`) |
| `SEAT.LOBBY_CLAIM_TTL_MS` | 90 с — бронь при выдаче тикета из лобби |
| `SEAT.CLAIM_LINGER_MS` | 10 с — бронь живёт после `enter`/`arrive`, перекрывая задержку heartbeat |
| `SEAT.RUNTIME_SPARE` | 16 — W пускает новую сессию, только если `runtimes_left − брони ≥ 16` |

- Одна функция `tileSeats(tx, matchId, side)` в `apps/web/src/lib/world/seats.ts`; её вызывают и вход из лобби, и
  reserve хопа, в одной транзакции под `FOR NO KEY UPDATE` строки `raids` цели. Занято = `seat_holders` из
  `room_heartbeats` + живые `seat_claims` (лобби, хоп, отряд). Ошибка возможна только в безопасную сторону: на секунды мест
  кажется меньше, чем есть.
- **Тела без клиента дольше `IDLE_SEAT_MS` места не держат** — альты, закрывшие приложение, тайл не блокируют (рантайм тело
  при этом занимает, §7.8).
- **Сторона** — §9.4 (одно определение для мест и ивентов). Удержание отряда списывается из квоты стороны. Так одна гильдия
  не забьёт тайл с ивентом своими людьми. Метрика `tile_full_denied{tile, side}`. В коде (WP-7): строка лога и
  часовая строка `world_metrics` (`lib/world/metrics.ts`), метки `tile`, `side` (гильдия или `solo`) и `reason`
  (`tile_full` / `side_full`); сторону для брони лобби и для `raids/enter` считает одна функция `sessionSide`. На карте
  мира T1 «полон» по `SEAT.CAP.T1_LOBBY` — там, где отказывает `Drop here`.
- **Ставка на глубину [Влад].** Ворота на T3/T4 пропускают, только если `stakeCentsOf` (§10.2) ≥ `GATE.KIT_CENTS`
  (`Kit too light for T3 · 240/300`). Бесплатный кит, bound «Worn» и гости дальше T2 не проходят. Ставку считает A по
  текущему рантайму при старте канала, W пересчитывает по снимку при reserve. Это доступ, а не сила: снаряжение находится
  на T2. Альтернатива из заметки 13.10 — допуск по уровню базы гильдии.
- **Удержание отряда:** первый reserve отряда держит места для своих, кто стоит ≤ `HOP.PARTY_HOLD_PX` от тех же ворот; одно
  удержание на пару (отряд, цель), TTL `HOP.PARTY_HOLD_MS`, снимается при abort.

### 7.5 Сессия, ноги, хопы — одна модель на все разделы
- **Сессия** — одна строка `raid_entries` (`entry_id`). **Нога** — время сессии в одной комнате. **Хоп** — переход.
- `applyExit` выполняется **один раз на сессию**, на финальном выходе. Хоп не запускает `applyExit` и его эффекты:
  XP, очки, `lock_raids`, `verified_daily`, квесты, пропуск.
- Отчёт комнаты содержит только **свою** ногу; рантайм в B стартует с нулевыми счётчиками. Сводку рейда собирает W как
  сумму по `raid_legs` плюс отчёт финальной ноги. Убийства — строки `raid_kills (entry_id, leg_no, seq)` с уникальным
  ключом; урон по боссам — строки `(entry_id, leg_no, boss_id)`.
- `onMapMs` = Σ (`left_at − entered_at`) по ногам, по часам W. На эту сумму опираются правило 8 минут (XP, очки,
  засчитанный рейд), `lockRaidsDelta` (раз за сессию) и вооружение эвакуации (от начала сессии).
- Находки: commit хопа и создание alpha/mint-строк проставляют `items.found_by`, `found_entry_id`, `found_tier`, `found_at`,
  `mint_class`; хлам и ресурсы несут `foundBy` на стаке. Правило «впервые найдено» — `GUILD_SEASON_RULES.md` P-2.
- Если uid из `finds` уже имеет строку `in_raid ∧ match_id` = финальная нога, `applyExit` проводит его обычным путём
  (`applyMove`), а не `createAlphaItem` и не отбрасывает.

### 7.6 Протокол хопа (ровно один раз) (`HOP`)

| Константа | Значение |
|---|---|
| `HOP.RESERVE_AT_MS` | 3 000 — reserve отправляется на 3-й секунде канала |
| `HOP.RESERVE_TTL_MS` | 15 000 |
| `HOP.RESERVE_WAIT_MS` | 3 000 — после конца канала игрок ждёт ответа в воротах (уязвим), потом `Gate busy — try again` |
| `HOP.RESERVE_PER_MIN` / `ABORT_STREAK` / `ABORT_PAUSE_MS` | 4 в минуту на сессию / 2 отмены подряд / пауза 30 с |
| `HOP.ABORT_AFTER_MS` | 8 000 — A без ответа на commit шлёт abort и повторяет до однозначного ответа |
| `HOP.COMMIT_MIN_LEFT_MS` | 150 000 — commit требует у B больше 150 с до вайпа |
| `HOP.TICKET_TTL_MS` | 60 000 — транзит-тикет, одноразовый (nonce = `hopId`) |
| `HOP.ARRIVE_GRACE_MS` | 15 000 — после commit B сам забирает прибытие и ставит тело без клиента |
| `HOP.PARTY_HOLD_MS` / `PARTY_HOLD_PX` | 15 000 / 600 |

Состояния хопа: `reserved → committed → arrived`; из `reserved` — `aborted` или `expired`. Предметы и запись сессии двигает
**только** commit. Ключ идемпотентности — `hopId`. A — исходная комната, W — веб и БД, B — цель, C — клиент.

**`TransitSnapshot` v1** (W хранит в каноническом виде с полем `v`; green-хост читает `v` и `v−1`):
- `entryId`, `hopId`, `legNo`, `userId`, `guildId` (неизменяемый снимок сессии), `hp`, прочность брони, эффекты лечения,
  патроны в магазине, быстрые слоты;
- предметы со слотами: `uid?`, `def`, `qty`, `dur`, `maxDur`, `bound`, `origin` (loadout | mint | alpha | first_raid | store),
  `mintClass`, `foundBy`, `foundEntryId`, `foundTier`, `foundAtMs`;
- ресурсы: `{ev, seqs[], def, mu, mg, acq, tk?, tv?, tg?, kid?}` (§9.9);
- `creditedTiers` (битовая маска, §10.5), `partyId`, `dropId`, `skin`, `touch`;
- `leg` — отчёт ноги A: `stats`, `tierMs`, `kills[{victimUserId, victimGuildId, atMs, tier, victimStakeCents,
  victimOnMapMs, victimDmgDealt}]`, `bossHits[{bossId, tier, dmgBps}]`, счётчики телеметрии;
- `itemsHash` — FNV от канонического списка uid и seq.

**Шаги**
1. **0 с — старт канала.** A проверяет локально: кэш соседа, ставку, сторону, кулдаун, прибытия, бой. Клиент генерирует
   карту B в воркере (хэш B заранее в `world-s1a.ts`).
2. **`RESERVE_AT_MS` — reserve.** `POST /api/raids/hop/reserve {hopId, entryId, legNo, fromMatch, toTile, slot, partyId,
   kitCents, clientMapHash}`. W в одной транзакции проверяет: запись `active` ∧ `match_id = A` ∧ `leg_no`; A `running`;
   нет открытого хопа (частичный unique `raid_hops_one_open (entry_id) where state in ('reserved','committed')`); B
   `running`, жива, до вайпа > `GATE.CLOSE_MS`, не запечатана, `protocolV` совместим; `tileSeats` и квота стороны; ставка;
   `MAX_ARRIVALS`; rate limit; хэш карты (`update_required`, игрок ещё в A). Успех — вставка хопа и брони, ответ
   `{toMatch, roomId, hostPath, tileKey}`.
3. **Конец канала без ответа** — ожидание `RESERVE_WAIT_MS`, потом отмена.
4. **Заморозка.** Рантайм переходит в состояние **`transit`** (не укрытие): убран из симуляции и из карт rejoin (`byUser`,
   `byEntry`), хранится в `transit[hopId]`; `admit`/`attachHuman` для этого userId отвечают `409 in_transit`. Игрок
   невидим и неуязвим, на экране `Crossing…`.
5. **Commit.** `POST hop/commit {hopId, snapshot}`, повторы с 400 мс и удвоением. Транзакция W, порядок блокировок:
   хоп → запись → `raids` A и B `FOR SHARE` → лоадаут → предметы по id → `resource_units` по (event_id, seq).
   - Хоп `reserved` (если `committed` — вернуть сохранённый ответ; `aborted`/`expired` — 409). Протухание проверяется
     здесь же под блокировкой: `reserved_at + RESERVE_TTL_MS ≤ now()` → хоп `expired`, бронь снята, 409 (отдельный
     уборщик только чистит брони).
   - Запись `active` ∧ `match_id = from_match` ∧ `leg_no`; A `running` и не завершена; у B > `COMMIT_MIN_LEFT_MS`; B жива —
     heartbeat её хоста свежее `SERVER.OFFLINE_AFTER_MS` (хост B умер между reserve и commit → 409, игрок
     размораживается в A и ничего не теряет).
   - Снимок отклоняется, если `guildId ≠ raid_entries.guild_id`.
   - Уникальные: строки `in_raid ∧ match_id = A` → `match_id = B`. Отчеканенные без строки (mint, alpha, first_raid)
     получают строку `in_raid`, `match_id = B`, `owner null` и поля `origin`, `found_*`, `mint_class`. Не прошедшие
     проверку uid выкидываются с `item_events.reason = 'hop_dropped'` и алертом.
   - Ресурсы — §9.9. `loadouts.match_id = B`.
   - Запись: `match_id = B`, `tile`, `leg_no + 1`; нога A закрывается с `leg`, пишутся `raid_kills`; нога B открывается.
   - Хоп → `committed`, снимок сохраняется, бронь → committed. Ответ: одноразовый транзит-тикет (поля `hopId`, `worldId`,
     `tileKey` дописаны в конец JoinTicket — старые тикеты валидны) и `hostPath`.
6. **A получает ответ.** 200 — леджер переводит предметы в `transferred`, рантайм удаляется, индекс паркуется (§7.8),
   A шлёт `S2C.TRANSIT` и закрывает сокет кодом **4106** (`CLOSE_CODES.TRANSIT`, не `connection_lost` и не исход).
   409 — если A ещё не вайпнулся, рантайм размораживается у ворот: `Gate failed — try again`. Нет ответа
   `ABORT_AFTER_MS` — abort и повтор abort/commit до однозначного ответа; исход решает тот, кто первым взял блокировку в W.
   **`POST hop/abort {hopId}`** под той же блокировкой хопа: `reserved` → `aborted`, бронь снята, ответ `aborted`;
   `aborted`/`expired` → тот же ответ `aborted` (идемпотентно); **`committed` → сохранённый ответ commit** (тикет), и A
   ведёт себя ровно как при 200 на commit. Размораживает игрока только ответ `aborted`/409 — никогда таймаут.
7. **C → B.** `switchRoom` (§12.3), затем `joinById(roomId, {ticket, mapHash(B), protoV})` на `hostPath`.
8. **B.onAuth, путь прибытия.** HMAC, TTL тикета, хэш **этой** комнаты. Локально `arrivals: Map<entryId, Promise>` и
   `accepted: Set<hopId>` — параллельные вызовы ждут один промис. `POST hop/arrive {hopId, matchId: B, by}`:
   `update raid_hops set state='arrived' … where hop_id=$1 and state='committed' returning snapshot`; W проверяет
   `entry.active`, `match_id = B`, `leg_no = hop.leg_no + 1`. Повтор получает `already_arrived` без снимка — тогда B делает
   обычный rejoin живого рантайма `(entryId, legNo)` или отвечает `exit_settling`. B сверяет `itemsHash`; расхождение —
   отказ и флаг severity 3. `addHuman(snapshot)` восстанавливает HP, патроны и эффекты, берёт паркованный индекс, ставит на
   точку прибытия, включает щит.
9. **Резерв B.** `assignment` отдаёт хопы в комнаты хоста; хоп в `committed` дольше `ARRIVE_GRACE_MS` B забирает сам
   (`by: 'server'`) и ставит тело без клиента. Закоммитить и закрыть приложение ничего не даёт: на вайпе B это MIA.
10. **Rejoin** (`/api/world/join {rejoinOnly}`) по состоянию последнего хопа: `reserved` → `409 in_transit`
    (`retryInMs` 1 000); `committed` → новый транзит-тикет в B; `arrived` → rejoin в `entry.match_id`;
    `aborted`/`expired` → rejoin в A.

**Инварианты**
- **H1.** Рантайм сессии живёт не больше чем в одной комнате (в `transit` нет rejoin, arrive одноразовый, ключ рантайма
  `(entry, leg)`).
- **H2.** `match_id` у `in_raid` указывает на комнату, где предмет физически находится; `loadouts.match_id =
  raid_entries.match_id` — ночной инвариант.
- **H3.** У каждого uid и каждой seq ресурса в комнате ровно одно разрешение (`transferred` — новое разрешение леджера).
- **H4.** Одна строка `raid_exits` на сессию.
- **H5.** Решает W. Конец комнаты никогда не ждёт хопов.
- Ночной инвариант `transit_conservation`: по каждому хопу множество uid и seq до равно множеству после.

**Конец комнаты A с хопами в полёте.** A сразу шлёт `raids/end` со списком `inflight: [{hopId, entryId, leg}]` и сама
замороженных в MIA не переводит. `applyEnd(A)` в одной транзакции блокирует хопы `from_match = A`: `reserved` → `expired`,
запись → **MIA** по приложенной ноге (уникальные с `match_id = A` уничтожаются), а при `commitUnreachableMs ≥
ABORT_AFTER_MS` — void (таблица сбоев ниже); `committed` → пропуск, ответ end несёт
транзит-тикет, A шлёт клиенту `TRANSIT` вместо `WIPED`. Commit после end получает 409.

**Правки void** (`releaseLoadout`, `voidRaidTx`, `voidEntryTx`)
- Возвращаются только предметы с `match_id` = войдимая комната; фунгиблы лоадаута — только при `leg_no = 0` (иначе
  считаются израсходованными).
- `voidRaidTx` и `applyEnd` ищут лоадауты через `raid_entries where match_id = X and status = 'active'`.
- `applyEnd(B)`: активная запись с последним хопом `committed`, но не `arrived` — **MIA, не void**.

**Сбои**

| Сбой | Итог |
|---|---|
| reserve отказан / без ответа | Отмена; бронь истекает по `RESERVE_TTL_MS` |
| Убит или вышел из зоны во время канала | Обычная смерть или сброс; abort без ожидания ответа |
| Хост A упал до commit | void-orphans A: снаряжение с `match_id = A` возвращается, находки теряются; хоп истекает |
| W закоммитил, A не получил ответ | Повтор commit возвращает сохранённый тикет |
| W закоммитил, потом A упал | Rejoin выдаёт тикет в B; без клиента — тело через `ARRIVE_GRACE_MS` |
| W недоступен дольше `ABORT_AFTER_MS` | Игрок заморожен в A и в безопасности; повторы; на вайпе A — правило конца комнаты |
| W недоступен на вайпе A, хоп так и остался `reserved` | A кладёт в `inflight` у хопа `commitUnreachableMs` (сколько commit/abort не доходили). Если ≥ `HOP.ABORT_AFTER_MS`, `applyEnd(A)` делает этой записи **void** (как при крахе хоста: вещи с `match_id = A` возвращаются, находки теряются), а не MIA — игрок застрял не по своей вине. `committed` в той же транзакции идёт в B, как обычно |
| Хост B умер между reserve и commit | Commit проверяет heartbeat B → 409; игрок размораживается в A |
| Abort пришёл после commit (ответ commit потерялся) | Abort отвечает сохранённым ответом commit; A переводит игрока в B, а не размораживает |
| Хост B упал | void-orphans B: снаряжение с `match_id = B` возвращается, фунгиблы только при `leg_no = 0` |
| Переподключение к A во время заморозки | `409 in_transit`, затем `rejoinOnly` по состоянию хопа |
| Двое ворот одновременно | Unique «один открытый хоп» → `busy` |

**Жетоны** хранят `victimUserId` и `killerUserId`, а не `selfKey` комнаты.

### 7.7 Отряд
- Каждый член отряда проходит ворота сам; удержание мест — §7.4; прибытие рядом — `GATE.PARTY_JOIN_MS`.
- **[Влад] Отряд может разойтись по разным тайлам.** Тогда `S2C.PARTY` и пинги работают внутри одной комнаты, а на карте
  мира в рейде напарник виден иконкой через `GET /api/party/where` (опрос 10 с, только в рейде и пока открыта карта).
- Отряд всегда на одном сервере: высадка только на сервер лидера.

### 7.8 Индексы рантаймов
- Сессия, вернувшаяся на тайл в том же цикле, получает **свой прежний индекс**: при уходе индекс паркуется под `entryId`,
  пинг-понг индексы не тратит.
- Индексы мёртвых NPC идут в free-list с карантином 10 с: строка и столбец `VisionSystem` обнуляются, AOI и audience
  чистятся. Проверить, что схема и клиент не ключуют сущности по сырому индексу.
- Лимит 448 рантаймов (512 − 64) становится лимитом одновременно живых; бюджет NPC (`NPC_TILE`) работает и без free-list.
- Индекс человека паркуется только при уходе через ворота. После исхода сессии в этой комнате (эвакуация; смерть — когда
  тело истекло или облутано до конца) индекс идёт в тот же free-list с карантином: на загруженном T1 за цикл проходят сотни
  сессий из лобби, и без этого индексы кончатся раньше мест. В коде (WP-7) — `Match` комнаты тайла
  (free-list с карантином, «жизнь» индекса в sessionId, id тела и `ref` жетона; `parkHuman` для выхода через ворота, WP-8).
  Реплей админки пишет SPAWN на каждое размещение рантайма, переиспользованный индекс тоже; ROSTER чанка называет
  текущий рантайм индекса; просмотрщик (`lib/admin/replay-view.ts`) берёт личность индекса по времени.
  Property-тест: 300 входов из лобби за цикл T1 при 24 местах
  не упираются в 448.

## 8. Вход, эвакуация, новички

### 8.1 Константы (`EVAC`, `NEWBIE`)

| Константа | Значение |
|---|---|
| `EVAC.E0` | «Lobby Road»: середина края `home`, 300 px внутрь (v = 300), r 150, **открыта до вайпа** |
| `EVAC.E12_CLEAR_PX` / `EARLY_CLOSE_MS` | E1/E2 у двух вершин края `home` (600 px от вершины к центру), ≥ 2 500 px от ворот (по геометрии — 3 800) / закрываются за 5 мин до вайпа |
| `EVAC.PAID` | T2 «Smuggler's Exit»: ≥ 3 500 px от центров ворот, ≥ 3 000 px от двора, глубже 600 px от края гекса; генератор берёт точку, самую далёкую от ворот: у краёв `rim` на O3/O4 (6 700–10 200 px), у вершины гекса на O5 со всеми шестью воротами (~3 700 px; прежние 4 000 там недостижимы); канал 15 с; на старте канала метка видна всему тайлу 20 с; закрывается за `EARLY_CLOSE_MS` |
| `EVAC.PAID_PER_CYCLE` | 4 использования на T2-тайл за цикл; остаток виден на карте мира (`Evac 2/4`, `paidEvacLeftLabel`) |
| `EVAC.FAR_PX` | 6 000 — свежий спавн на T1 видит эвакуации дальше 6 000 px от точки спавна (минимум одну, самую дальнюю); пришедший через ворота видит все |
| `EVAC.ARM_MS` | 3 мин от начала сессии (`WORLD.EXTRACT_ARM_MS`); первый рейд — сразу |
| `EVAC.T1_SPAWNS_MIN` | 24 |
| `EVAC.T1_SPAWN` | полоса 300–600 px от края гекса (зоны POI начинаются глубже 614), шаг 850, друг от друга ≥ 800; от ворот ≥ `GATE.CLEAR`, от E0 ≥ 3 000 и ≥ 1 000 от «дорог носильщика» (дорог от ворот кольца 2 к E0). По скрипту 14.10 — 28 мест на каждом T1; прежние шаг 1 100 и ≥ 1 000 на периметре гекса дали бы 21. В генераторе (WP-5) — 24–26 (жадный обход всего периметра с углами, 8 стартов; тайл, которому шага 850 не хватает до `T1_SPAWNS_MIN`, обходится с шагом 800 — это ~2 % сидов; не хватило и так (пять ворот и край `home` оставляют короткие отрезки полосы) — точная упаковка `packSpawns`: самая длинная цепочка кандидатов через 25 px вдоль и 25 px вглубь полосы, ≥ 800 друг от друга. Замер 14.10: 28 800 тайлов T1 на случайных сидах — везде ≥ 24, упаковка нужна ~0,04 % тайлов) |
| `NEWBIE.RAIDS` | 10 засчитанных рейдов (сессия ≥ 8 мин) |
| `NEWBIE.GATE_MIN_LEFT_MS` | 15 мин — новичок не идёт на тайл с меньшим остатком до вайпа |
| `NEWBIE.ARROW_FROM_S` | 600 — стрелка вайпа у новичка включается с этого порога |
| `ENTRY.FREE_KIT_LIMIT` | бесплатный кит при уровне ≥ 5: 4 входа за скользящие 45 мин; остальным лимита нет |

### 8.2 Эвакуация по тирам (решение Влада: только T1; на T2 одна платная; T3/T4 — нет)

| Тир | Эвакуации |
|---|---|
| T1 | E0 (до вайпа) + E1/E2 (закрываются раньше). От ворот кольца 2 до E0 по прямой ≈ 12 000 px (до противоположного края — 13 800) |
| T2 | Одна платная «Smuggler's Exit»: нужна `evac_flare` (§10.11), списывается **в начале** канала |
| T3/T4 | Нет: `No extract on this tile — use a gate` |

- `extractMask` остаётся uint8, эвакуаций на тайле ≤ 3. Стрелка вайпа учитывает `closeAt` каждой эвакуации из схемы.
- MIA на вайпе — как сейчас: всё, что с собой, уничтожено (§10.12).

### 8.3 Вход из лобби
- Игрок выбирает сервер, потом T1 на карте мира. По умолчанию `Auto`: среди открытых T1 с остатком ≥
  `TILE.AUTO_PICK_MIN_LEFT_MS` и местами лобби — тайл с наибольшим числом гильдийцев, затем с наибольшим числом людей,
  затем с наибольшим остатком. Людей сводят вместе, а не разносят по пустым тайлам.
- Явный выбор: вход открыт до `wipeAt − TILE.LOBBY_ENTRY_CLOSE_MS`. В отряде тайл выбирает лидер. В коде (WP-7):
  выбор лидера — `parties.drop_tile` (`POST /api/party/tile {tile: "q,r" | "auto"}`, только лидер и только T1
  раскладки; смена лидера сбрасывает на Auto), участникам — `PartyDto.tile` (`Leader: Mill Creek`). Дроп стартует
  первый нажавший PLAY, но всегда на выбор лидера: `tile` в теле участника не учитывается.
- `POST /api/world/join {server, tile | "auto"}` → `mapId`, `mapHash`, `protocolV`, тикет. Тело и тикет получают
  `worldId`, `tileKey` (дописаны в конец).
- Поздний вход на T1: ≥ 2 200 px от людей, иначе ≥ 1 500, иначе любой (как сейчас).
- Возврат после обрыва — всегда на текущий тайл сессии.

### 8.4 Спавны
Только на T1, по `EVAC.T1_SPAWN` — полосой вдоль края гекса, ≥ `GATE.CLEAR` от ворот. Новички не появляются на пути
носильщиков. На T2–T4 спавнов нет.

### 8.5 Новички
- **Первый рейд:** тайл выбирается сам — открытый T1 с остатком ≥ `AUTO_PICK_MIN_LEFT_MS` и наименьшей корзиной `load` ≥ 1
  (где кто-то есть); квест-цепочка и сразу открытая эвакуация — как сейчас; ворота закрыты до первой эвакуации.
- **`First crossing`** — квест сразу после первой эвакуации:
  1. `Cross a gate to a T2 tile with 20+ min left` (ворота подсвечены);
  2. `Open 2 marked containers`;
  3. `Come back to a T1 tile and extract`.

  Награда — одна bound `evac_flare`: так новичок узнаёт о платном выходе.
- **Пока засчитанных рейдов < `NEWBIE.RAIDS`:** ворота не пускают на тайл с остатком < `NEWBIE.GATE_MIN_LEFT_MS`
  (сервер проверяет при старте канала), стрелка вайпа — с `NEWBIE.ARROW_FROM_S`.
- Подсказка при первом подходе к воротам на T2+ (один раз): `T2+ tiles have no free extract. Come back through a gate or
  use an Evac flare.`

### 8.6 Лимит входов
`MAX_ENTRIES_PER_CYCLE` уходит. Действует `ENTRY.FREE_KIT_LIMIT` по `raid_entries` за скользящие 45 мин: отказ
`Free-kit entries: next in 12:30 — or bring your own gear`, метрика `entry_limit_hit{level}`. Хопы новых записей не создают и в
лимит не входят. В коде (WP-7): метка `level` — уровень игрока; отказы гекс-PLAY и `raids/enter` пишут её в
`world_metrics` (`lib/world/metrics.ts`).

## 9. Ивенты и ресурсы

Ивенты идут **только на T2–T4**, рандомно по плану (решение Влада); от тира зависит, сколько стоит ивент. Ресурсы — настоящий
лут: занимают слот и груз, при смерти лежат в теле, их надо вынести через ворота и эвакуацию. Зачёт ресурсов в очки —
`GUILD_SEASON_RULES.md` P-4/P-5; база — там же §4.

### 9.1 Каталог (`RES_EVENTS`)

| Ивент (UI) | Ресурс (UI) | Тиры | w, BP за ед. | Груз ед. | Стак | Кап, ед. T2 / T3 / T4 | Старт от начала цикла | Окно до | NPC ивента ≤ | Фаза выпуска |
|---|---|---|---|---|---|---|---|---|---|---|
| Oil Pump | Oil barrel | T2 T3 T4 | 1 | 2 | 10 | 200 / 300 / 400 | 5:00 | 25:00 | 20 | старт |
| Water Station | Water canister | T2 T3 | 1 | 2 | 10 | 200 / 300 / — | 8:00 | 26:00 | 13 | старт |
| Supply Convoy | Provisions crate | T2 T3 | 2 | 4 | 5 | 100 / 150 / — | 10:00 | 18:00 | 7 | старт |
| Scrap Yard | Scrap bundle | T2 T3 T4 | 2 | 4 | 5 | 100 / 150 / 200 | 6:00 | 26:00 | 14 | 2 |
| Satellite Crash | Electronics crate | T3 T4 | 3 | 6 | 4 | — / 100 / 133 | 7:00 | 27:00 | 12 | 2 |
| Bank Heist | Gold bar | T3 T4 | 4 | 8 | 3 | — / 75 / 100 | 12:00 | 32:00 | 28 | 3 |
| Serum Lab | Serum case | T4 | 5 | 10 | 2 | — / — / 80 | 15:00 | 33:00 | 15 | 3 |

| Константа | Значение |
|---|---|
| `RES_EVENTS.TIER_CAP` | ценность ивента по тиру тайла: T2 200 / T3 300 / T4 400 BP (решение Влада 14.10: кап нефти — 200 / 300 / 400 бочек) |
| `eventCapUnits(kind, tier)` | кап в единицах = `floor(TIER_CAP[t] / w)` (функция, не константа); единица = w BP на любом тире, грейдов нет; груз единицы = `LOAD_PER_W` × w = 2 × w |
| `RES_EVENTS.SIDE_QUOTA` | 0,5 — одна сторона получает не больше `floor(cap/2)` единиц за ивент |
| `RES_EVENTS.PHASE_FROM_DAY` | старт S1 — нефть, вода, конвой; фаза 2 (металлолом, электроника) — с 15-го дня; фаза 3 (золото, сыворотка) — с 36-го дня **[Влад]** |
| `RES_EVENTS.EVENT_NPC_MAX` | 30 рантаймов на ивент |

- **Кап — в штуках, единица = w BP на любом тире (решение Влада 14.10).** Нефть и вода — ровно 200 / 300 / 400 бочек и
  канистр по 1 BP; у тяжёлых ресурсов штук меньше, а ценность та же: полный ивент любого вида стоит `TIER_CAP` —
  200 / 300 / 400 BP на T2 / T3 / T4 (электроника на T4 — 133 ящика, 399 BP). Веса w — черновик Влада 13.10 по редкости,
  сохранены; грейды I–III сняты. Очки за донат — BP × `DONATE_PTS_PER_BP` (3) × множитель спора
  (`GUILD_SEASON_RULES.md` P-4); база получает BP без множителей. Самого выгодного вида нет — гильдия идёт за тем
  ресурсом, который нужен её базе. **[Влад]** Если «200 / 300 / 400 штук» — для любого вида, то золото на T4 стоило бы
  1 600 BP, а 400 слитков по 8 груза не вынести; поэтому по умолчанию штуки считаются по нефти и воде.
- **Глубина.** Бочка с T4 стоит столько же, сколько с T2. Глубже — больше бочек в ивенте и больше квота стороны, а не
  дороже ходка. Глубокие тайлы окупают объём ивента, лут (§10), очки глубины эвакуации и PvP (`GUILD_SEASON_RULES.md`
  P-3, P-7). Econ-sim (WP-18) проверяет, что ивенты T3/T4 не пустуют рядом с T2.
- **Груз = 2 × w** выравнивает переноску: полная ноша `LOAD.MAX` — 30 BP любого ресурса (золото — 28) на любом тире и
  не больше 3 слотов (30 бочек, 15 связок металлолома, 10 ящиков электроники, 7 слитков, 6 кейсов). При прежнем грузе
  6 × w ноша была бы 10 BP, и квоту стороны на T4 (200 бочек) пришлось бы выносить 20 ходками — кап остался бы на бумаге.
  Тяжёлые ресурсы тяжелее за штуку («кейсы»: сыворотка — 10 груза, бочка — 2).
- **Окна:** любой ивент заканчивается не позже 33:00 цикла — остаётся ≥ 12 мин вынести ресурс до закрытия ворот.
- **Логистика:** квота стороны — 100 / 150 / 200 бочек на T2 / T3 / T4; сторона держит до 12 / 10 / 8 мест
  (`SEAT.SIDE_SHARE`) по 30 бочек — 360 / 300 / 240, квота выносится за одну ходку стороны.
- Клиентский код всех 7 видов кладётся в первую сборку оболочки. Флаг вида — не константа, а `economy_params.released_resources`
  (W отдаёт его вместе с состоянием мира): `resEventEnabled(kind, released)`; по умолчанию список следует графику
  `RES_EVENTS.PHASE_FROM_DAY` (`scheduledResources`). Фазы 2–3 включает сервер без новой сборки; задержка фазы —
  правка параметра с публичной записью (`GUILD_SEASON_RULES.md` §8.7). Шлюзы базы по ещё не выпущенным ресурсам заменяются BP любых выпущенных (`GUILD_SEASON_RULES.md`
  §4.2).

### 9.2 Планировщик (web, `RES_PLAN`)

| Константа | Значение |
|---|---|
| `RES_PLAN.LEAD_MS` / `LATE_MS` | 20 мин / 5 мин — план пишется в окне [T0 − 20 мин; T0 − 5 мин) цикла тайла, иначе цикл без ивента |
| `RES_PLAN.BOSS_P` | ивент-босс: T2 1/6, T3 1/3, T4 1/2 — бросается первым; выпал босс — ресурсного ивента нет |
| `RES_PLAN.EVENT_P` | T2 0,30, T3 0,45, T4 0,60 × `event_density` |
| `RES_PLAN.DENSITY` | `event_density` 0…2, по умолчанию 1 (`economy_params`) |
| `RES_PLAN.MAX_LIVE` | `min(clamp(1 + floor(H/50), 1, 6), max(1, Gd))` одновременно идущих ресурсных ивентов |
| `RES_PLAN.HOUR_BUDGET` | Σ ценности (`TIER_CAP`, BP) ивентов, чьи окна начинаются в любые скользящие 60 мин ≤ `clamp(8 × H, 200, 4 000) × event_density` — вдвое к черновику до 14.10: ивент T2 подорожал со 100 до 200 BP, частота ивентов T2 при том же H прежняя, нижняя граница по-прежнему пропускает один ивент T2 |
| `RES_PLAN.DAY_BUDGET_BP` | 40 000 BP капа на сервер за UTC-сутки (было 20 000 при ивентах 100–300 BP) |
| `RES_PLAN.OIL_GUARANTEE` | нет нефти 90 мин, Gd ≥ 2 и H ≥ 60 → ставится нефть (в пределах `MAX_LIVE` и бюджетов) |
| `RES_PLAN.KIND_WEIGHT` | `(1 + min(9, h)/3) × (2, если биом «родной» виду)`, h — часы с последнего ивента вида на сервере. «Родные» биомы (по умолчанию WP-2, `RES_EVENTS.KINDS[*].nativeBiomes`): нефть — badlands, steppe; вода — forest; конвой — steppe; металлолом — industrial, badlands; электроника — forest; золото и сыворотка — industrial |

H — люди с активной сессией на сервере; Gd — гильдии, у которых в рейдах ≥ 2 участника. Одна гильдия на сервере сама себе
ивентов не наращивает.

- Задача cron `world-event-plan`: раз в минуту, таймаут 20 с, `apps/web/src/lib/world/event-planner.ts`. Каждый сервер
  планируется под `pg_advisory_xact_lock(hash('spoils/plan/'+server))` — глобальные ограничения считаются один раз,
  сколько бы хостов ни держало сервер. Хост план только исполняет.
- Для каждого **открытого** тайла T2–T4 и его цикла: бросок босса → бросок ивента → выбор вида среди доступных тиру и
  выпущенных (один вид не идёт одновременно на двух тайлах, кроме нефти — до двух) → `insert into world_events … on
  conflict do nothing`. В `summary.plan` пишутся входы плана (H, Gd, бюджет). Лента: `Oil pump on Red Mesa (T3) in 25:00`.
- **Честная случайность:** `r = HMAC-SHA256(WORLD_PLAN_SECRET, server:tile:k)`; в плане сразу публикуется
  `seed_hash = sha256(r)`, `r` раскрывается после `DONE` (`GET /api/world/events/<id>`).
- **Доставка:** план приходит в `assignment` и ещё раз в ответе `raids/open` — источник истины. План, полученный позже
  `startsAt − 60 с`, комната не исполняет и шлёт `res_state: skipped`; W ставит `void`. Ивент на карте и в БД всегда
  совпадают.
- **Прозрачность:** изменение `event_density` и коэффициентов бюджета действует со **следующего** часа планирования,
  пишется в `admin_audit` и в публичный changelog `/season`. На `/season` по каждому серверу видна статистика ивентов:
  запланировано, оспорено, доля вынесенного.

### 9.3 Площадка
Двор с наборами построек — §6.6. Конвой двор не использует: едет по `convoyPath`.

### 9.4 Стороны — одно определение для мест, ивентов и очков
- Сторона — **гильдия по снимку сессии** (`raid_entries.guild_id`, снимок при входе из лобби, не меняется на хопах).
- Отряд гильдии не сливает: участник смешанного отряда считается за свою гильдию. Две гильдии в зоне — всегда спор.
- Игрок без гильдии в отряде считается за гильдию лидера отряда; если лидер без гильдии — за гильдию, которой в отряде
  больше. Его единицы при этом получают `mg = null` (очков не дают никому).
- Отряд без гильдийцев — одна сторона. Одиночка — сам себе сторона.
- Вышел из гильдии посреди сессии — до конца сессии одиночка (`guild_changed`).

### 9.5 Нефтекачалка (полная механика, `OIL`)

| Константа | Значение |
|---|---|
| `OIL.ZONE_R` | 560 px вокруг вышки (центр тела внутри) |
| `OIL.GARRISON` / `REINFORCE` | T2 6 средних / T3 10 сильных / T4 14 топовых мародёров; на 50 % выданного капа подкрепление 3 / 4 / 6 от края гекса (не от ворот) |
| `OIL.ROUND_MS` | 30 000 |
| `OIL.PRESENCE_MS` | 15 000 — право на единицу в раунде (выходы и возвраты складываются) |
| `OIL.PER_ROUND_DIV` / `PER_HOLDER` | `perRoundUnits(cap)` = ≤ cap / 25 единиц стороне за раунд (нефть T2 8 / T3 12 / T4 16), ≤ 2 держателю — стороне на T4 нужно 8 держателей, ровно её места |
| `OIL.INPUT_MS` | 20 000 — держатель присылал ввод (движение, прицел, выстрел) |
| `OIL.SIDE_HYST_MS` | 2 000 — сторона присутствует, если её держатель 2 с подряд в зоне |
| `OIL.SPOTLIGHT` | после 20 с спора каждые 10 с всем в зоне и в 800 px — позиции держателей сквозь туман, без HP |
| `OIL.NOISE_PX` | 3 000 — насос шумит в `RUNNING` |
| `OIL.CONTEST_MIN` | спор создаёт только держатель уровня ≥ 5 со ставкой ≥ ставки `SERVER.ACTIVE` (на T3/T4 это и так гарантируют ворота) |

**Состояния:** `PLANNED` → `ANNOUNCED` (с T0: `Oil pump starts in m:ss`) → `ACTIVE` (с 5:00) → `DEPLETED` | `EXPIRED`
(25:00) | `VOID` → `DONE`. Внутри `ACTIVE` поле `ctl`: `IDLE` (никого), `RUNNING` (одна сторона), `CONTESTED` (≥ 2 сторон),
`GUARDED` (в зоне живой бодрствующий NPC гарнизона).

**Держатель** — человек: жив, клиент подключён, не в укрытии отключения и не под щитом прибытия, вводил за `INPUT_MS`,
стоит в зоне.

**Кто создаёт спор (`OIL.CONTEST_MIN`).** Сторона «присутствует» для `ctl`, только если у неё в зоне есть держатель,
проходящий `CONTEST_MIN`. Держатель без ставки (гость, бесплатный кит, `Worn`) или ниже 5-го уровня насос не
останавливает: если в зоне есть держатели со ставкой — `ctl` и выдача считаются только по ним (без-ставочные единиц не
получают); если держателей со ставкой нет — `ctl` считается по всем держателям как обычно.
Иначе бесплатные альты на T2 держали бы любой насос в `CONTESTED` бесконечно и бесплатно. Урон от таких держателей не
идёт в признак «оспорено» (`GUILD_SEASON_RULES.md` P-4 п. 5).

**Тик:**
- `prog` растёт только в `RUNNING`; раунд — `ROUND_MS`, `prog −= ROUND_MS`. В остальных состояниях `prog` стоит, не
  сбрасывается.
- Держатель копит `presence` в `RUNNING`; право на единицу — `presence ≥ PRESENCE_MS`; после раунда обнуляется.
  `SIDE_HYST_MS` решает только, присутствует ли сторона для `ctl`: держатель, который вышел и вернулся в зону меньше 2 с
  назад, единицу за раунд получает (на тике он в зоне и вводил за `INPUT_MS`).
- Выдача: стороне не больше `perRoundUnits(cap)`, держателю не больше `PER_HOLDER`; кандидат должен иметь право, свободный слот и запас груза
  ≥ груза единицы (на вторую единицу — ещё раз). Порядок: у кого меньше единиц за этот ивент → у кого больше `presence` →
  по кругу по индексу рантайма; вторая единица держателю — только после первой всем кандидатам.
- Нет кандидатов — раунд пропадает, кап не тратится (тосты `Bag full — no barrel` / `Too heavy`).
- Квота стороны (`SIDE_QUOTA`): достигнута — пилюля `Pump quota reached for [ABC]`, раунды этой стороне больше не идут,
  оспаривать зону она по-прежнему может; остаток капа достаётся другим сторонам.
- Темп: без спора одна сторона добирает квоту за 6,25 мин, весь кап — за 12,5 мин из 20 мин окна. Любой спор — кап не
  добран, остаток сгорает.

**Спор:** двое в зоне — насос стоит, долей по присутствию нет; `SPOTLIGHT` после 20 с; NPC в зоне — `GUARDED`.
Одиночки добывают так же (бочка — обычный лут, её можно продать), очков бочки одиночек никому не дают **[Влад]**.

**Краевые случаи:** держатель умер до выдачи — не получает (проверка на тике выдачи); ушёл в ворота — он уже не в зоне;
вайп во время `ACTIVE` по расписанию невозможен (страховка: `EXPIRED`); упала комната — `VOID` (§9.9).

**HUD:** `OIL PUMP · 2:10` / `Oil pump: running · next barrel 0:12` / `Contested — pump stopped` /
`Guarded — clear the guards` / `Pump dry` / `Pump 142/300`; тост `+2 Oil barrels`; груз `Load 36/60 · −18% speed`;
на карте кольцо зоны и `Held by [TAG]` **[Влад: тег держателя виден всему тайлу]**.

### 9.6 Остальные ивенты
Квота стороны действует везде и проверяется на каждой выдаче: объект, который выдал бы сверх квоты, этой стороне не
открывается (`Quota reached for [ABC]`). Мгновенного сброса капа нет. `OIL.CONTEST_MIN` действует во всех ивентах:
держатель без ставки не захватывает и не блокирует вентиль, не прерывает чужой канал разбора или взлома одним своим
присутствием (урон прерывает как обычно).

- **Water Station (T2/T3).** 3 вентиля треугольником ~1 200 px друг от друга, зона вентиля r 200. Захват — 8 с у вентиля без
  чужих. Сторона с 2 вентилями из 3 получает раунды как на нефти (`ROUND_MS`, ≤ `perRoundUnits(cap)` её держателям у своих
  вентилей). NPC: по 2 / 3 у вентиля и одна волна из 4.
- **Supply Convoy (T2/T3).** NPC-грузовик (HP 2 000 / 3 000, броня как Lv3) с эскортом 4 / 6 едет по `convoyPath` ~8 мин,
  120 px/с. На HP 0 встаёт и высыпает 8 «Supply crate» по 12–13 ящиков на T2 и 18–19 на T3 (всего кап). Поиск 6 с, урон
  прерывает. Доехал до края — `EXPIRED`.
- **Scrap Yard (T2–T4).** 12 остовов открываются волнами: 4 на старте, по 4 через 4 и 8 мин. Разбор — канал 12 с; урон
  прерывает и снимает 50 % прогресса; **граната снимает 50 % оставшегося времени** канала (не разбирает остов целиком —
  CR не покупает исход). Остов даёт 8 / 12 / 16 единиц на T2 / T3 / T4, последний — 12 / 18 / 24 (всего кап). Каждые 3 с
  разбора — звук класса взрыва. NPC: 4 / 6 / 8 плюс по 2 на волну.
- **Satellite Crash (T3/T4).** Падение в 7:00, дым виден со всего тайла. 5 терминалов в радиусе 1 500 px; сканер
  в 1 200 px от невзломанного показывает `Signal` от 0 до `RES_MECH.CRASH.SIGNAL_MAX` (5). Взлом — канал 60 с, урон
  снимает 20 % прогресса. Терминал отдаёт пятую часть капа (T3 — по 20, T4 — 27/27/27/26/26 единиц) во взломщика в
  пределах квоты; остаток остаётся в терминале.
- **Bank Heist (T3/T4).** Бур ставится 5 с, бурит 180 с, HP бура 400 (можно сломать). Каждое вскрытие кладёт пятую часть
  капа (15 слитков на T3, 20 на T4) в контейнер хранилища и вызывает тревогу — волну из 4 NPC. Всего 5 вскрытий.
  Охрана 6 / 8.
- **Serum Lab (T4).** Мега-босс «Chemist»: HP 1 200, охрана 8, волна 6, просыпается в 15:00, сброс HP после 180 с без
  попаданий (`RES_PLAN.BOSS_RESET_MS`, как у всех боссов ивентов). Сервер ведёт урон каждого игрока (обнуляется при сбросе HP), порог участия 3 % HP. На смерти 80 кейсов
  делятся между сторонами по урону методом наибольших остатков с потолком `SIDE_QUOTA`; излишек — другим сторонам, нет
  других — сгорает; внутри стороны — по урону. Кейс идёт в инвентарь, не помещается — падает у ног. Очков босса Chemist
  не даёт (очки — через сыворотку) **[Влад]**.

### 9.7 Бюджет NPC ивента
Ивент спавнит не больше `EVENT_NPC_MAX` и своего столбца §9.1, в пределах `NPC_TILE` (§6.5). NPC ивента замещают посты
двора. Property-тест считает худший случай T4: посты, респауны, NPC ивента, входы людей — ≤ 448 рантаймов.

### 9.8 Ресурс как предмет (`LOAD`)

| Константа | Значение |
|---|---|
| `LOAD.MAX` | 60 |
| `LOAD.SPEED_PER_UNIT` | скорость × (1 − 0,005 × груз): на полном грузе −30 % |
| `LOAD.NO_ROLL_ABOVE` | 40 — перекат запрещён |

- Новая категория `cat: "resource"` в `item-defs.ts`: 7 def с весом w, без грейда (решение Влада 14.10). Стаки сливаются
  только при одинаковых def и происхождении (§9.9).
- Груз входит в `moveSpeedMult` (`movement.ts`); клиент считает его из `SelfState.load` — предсказание совпадает. Правило
  одно для всех, силы не даёт; обычные вещи без веса **[Влад]**.
- **Смерть:** ресурс остаётся в теле, каждая единица бьётся с вероятностью `BREAK_CHANCE_ON_DEATH` (0,2, правило Влада
  «20 % вещей»). **MIA** — уничтожается. **На земле** — уничтожается через `GROUND_EXPIRE_MS`. Пула нет.
- В рейд ресурс взять нельзя: всё, что игрок несёт, родилось в этом рейде.
- Эвакуация: не продаётся автоматически, CR не даёт, ложится в секцию склада `Resources` (слотов склада не занимает).
- Рынок: P2P за SPOILS, лот 5–100 единиц одного def, обычная комиссия. Купленный ресурс строит базу, но очков
  не даёт.
- Распада нет. Стоки: топливо базы, смерть, MIA, истечение на земле.

### 9.9 Книга `resource_units` — единственный учёт ресурсов
- Ключ `(event_id, seq)`, seq = 1…cap в порядке выдачи. Главное поле — `match_id`: комната, где единица физически
  находится, пока `state = 'in_raid'`. Склад, лоты и донат — представление `resource_stash_v` поверх единиц
  (группировка по владельцу, def, зачётности, сроку).
- Стак в рейде несёт `{ev, seqs[], def, mu, mg, acq, tk?, tv?, tg?, kid?}`: `mu`/`mg` — кому выдана и гильдия
  получателя по снимку сессии; `acq` — как единица попала к носителю: `mint` (выдал ивент), `pass` (от члена той же
  гильдии — с земли или с тела), `corpse_kill` (с тела игрока, которого убила сторона подобравшего; тогда `tk/tv/tg/kid` —
  убийца, жертва, гильдия убийцы, id убийства), `ground_gift` (выброшена живым игроком другой стороны), `corpse_free`
  (с тела, убитого не этой стороной).

| Событие | Переход (guarded UPDATE в одной транзакции) |
|---|---|
| Выдача (`POST /api/world/resource-mint` по раунду) | upsert `in_raid`, `match_id` = комната ивента |
| Commit хопа A → B | `match_id A→B` при `state='in_raid' ∧ match_id=A`; строки нет, seq ≤ cap и ивент этого сервера → вставка сразу с `match_id=B`; конфликт → seq выкидывается, `hop_dropped`, алерт |
| Эвакуация (`applyExit`) | `in_raid → in_stash` при `match_id = report.matchId`; `owner = extracted_by = D`; `extracted_guild_id` = гильдия сессии, если D в ней и при выходе, иначе null |
| Смерть | разбитые → `destroyed` (`break`) |
| Конец комнаты (`applyEnd`) | все `in_raid ∧ match_id = комната` → `destroyed` (`mia` / `expire`) |
| Падение комнаты (void-orphans) | все `in_raid ∧ match_id = комната` → `void`; ивент этой комнаты → `VOID` |
| Рынок / склад гильдии / донат | `listed` / `guild_store` / `donated`; переход в `guild_store` навсегда ставит `clean = false` — такая единица очков не даёт (`GUILD_SEASON_RULES.md` §4.5, `DonatedUnit.clean`) |

- Вайп тайла ивента уничтожает только то, что лежит в его комнате; бочки, унесённые на T2 или T1, живут дальше. Падение
  комнаты ивента не трогает единицы в других комнатах и на складах.
- **Инвариант ивента:** `in_raid + in_stash + listed + guild_store + donated + destroyed + void = minted ≤ cap`, где
  `minted` = `count(*)` строк — отдельного счётчика нет.
- Объём: до ~30 тыс. единиц в сутки на полный сервер при полном `DAY_BUDGET_BP` (реально меньше), ≤ 3 млн за сезон.

### 9.10 Боссы, аирдропы, hot zones
- **Одно главное событие на цикл тайла:** ресурсный ивент, ивент-босс или ничего (§9.2). Босс выходит только по плану;
  в цикле не респаунится; сброс HP после 180 с без попаданий (`RES_PLAN.BOSS_RESET_MS`, как сейчас).
- **T1:** ресурсных ивентов и аирдропов нет; hot zones и поздний долив — как сейчас.
- В коде (WP-7, план §5 п. 243): комната тайла планирует аирдропы по тиру (`planTileAirdrops`, шанс и число из
  `LOOT_SOURCES.AIRDROPS` — один раз на цикл тайла от `lootSeed`): T1 — ни одного ящика (и расходников тоже), T2 — 0–1,
  T3 — 1, T4 — 1–2; в ящике одна пара оружие + броня (`rollAirdropCrate`) и 4 броска `SUPPLY_DROP_LOOT`.
  Steppe остаётся на 2–3 ящиках (`planSupplyDrops`). Ограничения тайла с ивентом (≤ 1, 3 000 px, окно) — WP-10.
- **Тайл с ресурсным ивентом:** аирдропов не больше одного, не ближе 3 000 px от двора и не в окне [старт − 2 мин;
  старт + 5 мин]; hot zones никогда во дворе и приостановлены, пока ивент `ACTIVE`.
- Ресурсные ивенты не тратят `CR_FLOW.EVENT_JUNK_CR` — хлама они не дают.

### 9.11 Что пишется (для очков и флагов)

| Что | Где |
|---|---|
| Раунды: время, `ctl`, стороны, держатели (user, guild, party, presence), выдачи | sim `EventLedger` → `POST /api/world/event-summary` на `DONE` |
| PvP-урон между сторонами во дворе + 800 px, секунды совместного присутствия | `EventLedger` → `world_event_participants` |
| Урон по Chemist на игрока, обнуления | `boss-fight.ts` |
| Каждая seq: выдача, `match_id`, цепочка `acq`, судьба | `resource_units`, `item_events` |

Флаги (`SOFT_ALLIANCE`, `AFK_HOLD`, `FEEDER`) и признак «оспорено» считает W на `DONE` — `GUILD_SEASON_RULES.md` P-4, §8.

### 9.12 Отказы

| Отказ | Что происходит |
|---|---|
| План не записан к `T0 − LATE_MS` | Цикл без ивента |
| План пришёл в комнату позже `startsAt − 60 с` | `skipped` → `void`, на карте ничего |
| Упала комната ивента | Ивент `VOID`; единицы в этой комнате → `void`; в других комнатах и на складах — не трогаются |
| Web недоступен при выдаче | Хост буферизует посты до 10 мин; хоп или эвакуация делают upsert единицы с проверками |
| Дубль seq (баг перехода) | PK и guard `match_id`: вторая копия отброшена, алерт severity 3 |
| Планировщик лежит | Ивентов нет, ничего не ломается; алерт на пустую очередь планов в прайм-тайм |

## 10. Лут и экономика

### 10.1 Принципы
1. **Награда растёт с риском и тиром тайла.** Лут с T2–T4 ещё надо донести до эвакуации.
2. **У тайл-цикла один бюджет торгуемого.** Из него списывается каждый торгуемый уникальный предмет: контейнеры,
   носильщики, аирдропы, сумки боссов, тайники. Бюджет растёт только от зачётных заходов игроков с реальной ставкой.
   Источников вне бюджета нет.
3. **Торгуемое — только за риск.** Созданный предмет, который первым поднял игрок без ставки, при выносе становится bound
   «Worn» (правило D21, расширенное на всё созданное).
4. **M/D = 0,8–0,95 на каждом тире:** RV созданного и вынесенного к RV уничтоженного. Регулятор смотрит на M/D, не на цены.
5. **CR не превращается в стоимость в SPOILS.** Ремонт за CR делает вещь bound; косметика за CR — только в категориях,
   которых нет в магазине; `evac_flare` bound.
6. **Очки гильдий не зависят от регулятора CR и не накручиваются передачей вещей** (`GUILD_SEASON_RULES.md` P-2, P-3).

### 10.2 Справочная стоимость (`RV`) и ставка (`STAKE`)
RV — мерка в центах по ценам магазина, не цена продажи. `REF_VALUE_CENTS` заменяет `SCRAP_CR`.

| Предмет | RV, ¢ |
|---|---|
| Оружие common | пистолет 50; SMG и дробовик 150; автомат и револьвер 250; снайперка 400 |
| LMG, арбалет | только с rare: 400 (epic 800, legendary 1 600) |
| Редкость к базе common | rare ×2, epic ×4, legendary ×8 |
| Броня L1 / L2 / L3 | 75 / 200 / 400 |
| Рюкзак L1 / L2 / L3 / L4 | 50 / 150 / 300 / 600 |

| Константа | Значение |
|---|---|
| `RV.AVG_MINT` | средний RV созданного предмета (по §10.6): T1 121, T2 227, T3 451, T4 665 ¢ |
| `STAKE.FULL` | типичный кит тира: T1 100, T2 400, T3 1 000, T4 1 800 ¢ |
| `STAKE.MIN_DUR` | 30 % |
| `STAKE.TRADABLE_MIN` | 0,5 — порог `s` для торгуемой находки (§10.8) |

**`stakeCentsOf(runtime)`** — одна функция для всех правил: Σ RV × прочность% надетого — оружия в слотах оружия, брони и
рюкзака — без bound, без FREE-кита, с прочностью ≥ `STAKE.MIN_DUR`. Вещи в рюкзаке не считаются; гость и бесплатный кит
дают 0. Используется: бюджет тайла (§10.5), ставка для ворот T3/T4 (§7.4), активная сессия (§5.1), ставка жертвы PvP и
трофея (`GUILD_SEASON_RULES.md` P-5, P-7).

### 10.3 Что убираем (решения 13.10)

| Что | Код | Данные (миграция) |
|---|---|---|
| Пул потерянного | `POOL`, `poolRelease*`, `bossFillPlan`, `poolEntry`, `takeTreasuryTax`, `DROP.POOL_MAX`; `lib/economy/pool.ts`; ветки pool и treasury в `applyExit`/`applyEnd`. `pool-place.ts` остаётся как механизм размещения (§10.5) | `lost_pool`, `treasury` → `destroyed` (`v2_pool_closed`) |
| Ящики iDos и пачка CR | `lib/idos/shop-rules.ts`, офферы `/api/idos/shop` | — |
| SOL-кит и escrow | `/api/stash/starter`, `STARTER_KIT`, `/api/onchain/*` | `onchain` → `destroyed` (`v2_devnet_closed`) |
| CR-рынок | `/api/market/*`, `lib/market/market.ts`, CR-поля `MARKET` | активные лоты → `cancelled` |
| Снаряжение за CR | `BOUND_OFFERS`, `/api/trader/bound`, вкладка в `trader-junker.tsx` | купленное остаётся у игроков |
| Скрытый UI | `LEGACY_ECONOMY_UI` | — |

- `lib/onchain/core.ts` не удаляется, а переезжает в `lib/prizes/nft.ts` — это код чеканки Metaplex Core для NFT-призов.
- **[Влад] Альфа-предметы:** миграция делает все `origin='alpha'` bound (red-team: 38 непривязанных альфа-предметов в
  7 складах, 21 у одного владельца); список пишется в лог миграции.

### 10.4 Контейнеры и хлам
`CR_FLOW.CONTAINER_ROLLS` [1, 2, 2, 2, 2] по тиру контейнера (с WP-3 его читает и Steppe: `CONTAINER.ROLLS` в `economy.ts` — реэкспорт книги). EV контейнера (хлам CR / расходники CR-экв.):

| Тир контейнера | T0 | T1 | T2 | T3 | T4 |
|---|---|---|---|---|---|
| EV | 11 / 1 | 34 / 9 | 58 / 5 | 171 / 7 | 218 / 7 |

| Константа | Значение |
|---|---|
| `CR_FLOW.JUNK_BONUS_CR` | второй бросок хлама у контейнеров T1/T2 на T1-тайле — пока не исчерпано 1 200 CR за тайл-цикл, на T2-тайле — 2 000 CR; дальше один бросок (17 / 27 CR) |
| Хлам за полную зачистку тайла | T1 ≈ 3 700, T2 ≈ 8 300, T3 ≈ 13 650, T4 ≈ 13 650 CR |

Число контейнеров — `TILE_SPOTS` (§6.4).

### 10.5 Единый бюджет торгуемого (`BUDGET`)

**Формула на тайл-цикл, в слотах:**
`B = min(CAP[t], max(0, min(BASE[t], q − 1)) + Σ PER_ARRIVAL[t] · s_i) · mint_mult[t]`

- `s_i = clamp(stakeCentsOf_i / STAKE.FULL[t], 0, 1)` — сервер считает по надетому дважды: в момент появления на тайле и
  через `BUDGET.CREDIT_AFTER_MS`; берётся меньшее. Для этого у каждой вещи в снимке лоадаута есть `bound`.
- **Зачётный заход:** сессия прожила на тайле ≥ `CREDIT_AFTER_MS`, и это первый кредит сессии на тир t (`creditedTiers` в
  `TransitSnapshot`) — второй тайл того же тира, обратный путь и переподключение дают 0.
- `q` — число зачётных заходов с `s ≥ STAKE.TRADABLE_MIN`. BASE работает только при `q ≥ 2` и не больше `q − 1`: одиночка или игроки без
  ставки BASE не получают.

| Тайл | BASE | PER_ARRIVAL | CAP | Норма зачётных заходов | Ср. `s` | Ожидаемо, слотов | RV за цикл |
|---|---|---|---|---|---|---|---|
| T1 | 1 | 0,3 | 6 | 18 | 0,5 | 3,7 | $4,5 |
| T2 | 2 | 0,9 | 14 | 16 | 0,6 | 10,6 | $24 |
| T3 | 2 | 1,2 | 14 | 12 | 0,6 | 10,6 | $48 |
| T4 | 2 | 1,4 | 12 | 8 | 0,7 | 9,8 | $65 |

| Константа | Значение |
|---|---|
| `BUDGET.CREDIT_AFTER_MS` | 3 мин на тайле |
| `BUDGET.PLACE_AFTER_MS` | 2 мин после зачёта |
| `BUDGET.PLACE_CLEAR_PX` / `RETRY_MS` | 1 500 px от живых людей / повтор 10 с |
| `BUDGET.REPLACE_AFTER_MS` | 5 мин: созданное, которое никто не открыл, переезжает в другую цель по тем же правилам (содержимое видно только при открытии), если ни у старой, ни у новой цели нет живого человека ближе `PLACE_CLEAR_PX` |
| `BUDGET.TAPER` | начисления умножаются на `clamp((wipeAt − 3 мин − t) / 12 мин, 0, 1)` |
| `BUDGET.TARGET_WEIGHT` | weapon_box 3, safe 3, toolbox 1,5, crate 1, pc 1, med_case 0,5, fridge и stash 0,25; × (тир + 1)²; × 4 в запертой комнате, когда её дверь открыта (пока заперта — не цель: комната окупает ключ тайником, §10.7); × 2 рядом с боссом; точки лута T2+ — 0,5; носильщики — мародёры T3/T4 (`NPC_CARRIER`) |
| `BUDGET.HARD_CAP_PER_ROOM` | 30 созданных предметов — аварийный предел (лог `mint_overflow`, стоп) |
| `BUDGET.LEGENDARY_PER_SERVER_DAY` | 12 — legendary только с `legendaryToken` от web, ≤ 1 на T4-комнату за цикл |
| `BUDGET.DAILY_TRADABLE_SOFT_CAP` | 40 торгуемых созданных предметов на игрока за UTC-сутки, дальше приходят bound **[Влад]** |

- **Инвариант (CI):** `PER_ARRIVAL · RV.AVG_MINT ≤ 0,55 · STAKE.FULL` на каждом тире (сейчас 36 / 204 / 541 / 931 при
  пределах 55 / 220 / 550 / 990): созданное за один заход меньше половины ставки.
- **Цена предмета в слотах:** `ceil(RV / RV.AVG_MINT[t])`, минимум 1 (легендарная винтовка на T4 — 4 слота, броня L3 — 1).
- **Кто берёт из бюджета.** Сначала **резервы** в момент события: запланированный аирдроп, сумка запланированного босса,
  тайник запертой комнаты (резерв ставится, когда на тайле появился ключ этого тайла, снимается, когда ключ использован
  или покинул тайл; на Steppe — §10.17). Не хватает на цену — редкость понижается по шагу; оружие, которое дорого и в
  низшей редкости своего типа, становится самым дорогим типом, что влезает (на T2 при одном слоте автомат, револьвер или
  снайперка — SMG или дробовик, выбор по прочности броска; пистолет — пол), прочность та же (`fitSlots`); нет и одного
  слота — Worn и хлам. **Размещение**
  берёт только `доступно − резерв`: через `PLACE_AFTER_MS` после зачёта, в нетронутые контейнеры по `TARGET_WEIGHT`;
  `FLOOR_GUN_CHANCE` = 0.
- Легендарка без токена падает как epic. Счёт токенов ведёт web — комнаты одного сервера живут на разных хостах; ключ
  счёта — сервер мира: на гексах `raids.world_id` по всем его хостам (`eu1-h1..h4`), на Steppe — `raids.server_id`
  (`GAME_SERVER_ID` деплоя) её собственных комнат (`world_id` пуст), §10.17. Токен получает только живая комната T4;
  пустой reopen — нет (WP-7, план §5 п. 247).
- Тип, редкость, прочность — из `rngFor(lootSeed, "mint:" + n)`; `lootSeed` — на (тайл, цикл).
- Жизнь слота: `planned → placed → picked(uid, mintClass) → extracted | in_snapshot | dropped → … | broken | mia | expired`.
  Слот, не размещённый до вайпа, не создаётся.
- **Низкий онлайн** (`lowpop60`): T2 с 4 зачётными заходами ≈ 4,2 слота на 3 игроко-часа ≈ $3,2/ч при норме $3,0/ч.

### 10.6 Таблицы редкости созданного (`MINT_TABLES`)

| Тир | Доля оружия | Редкость оружия | Снаряжение | Прочность |
|---|---|---|---|---|
| T1 | 0,75 | common 100 (`WEAPON_TYPES_LOW`) | L1 (броня 60 / рюкзак 40) | 50–90 % |
| T2 | 0,70 | common 75 / rare 25 | L1 60 / L2 40 | 60–95 % |
| T3 | 0,65 | rare 65 / epic 35 | L2 60 / L3 40 | 70–100 % |
| T4 | 0,65 | rare 35 / epic 50 / legendary 15 (с токеном) | броня L3 55 / рюкзак L3 30 / рюкзак L4 15 | 80–100 % |

### 10.7 Аирдропы, тайники, сумки боссов — внутри бюджета

| Тайл | Аирдропов | Оружие | Броня |
|---|---|---|---|
| T1 | нет | — | — |
| T2 | 1 с вероятностью 0,5 | rare 80 / epic 20 | L2 |
| T3 | 1 | rare 40 / epic 60 | L2 / L3 50/50 |
| T4 | 1–2 | epic 70 / legendary 30 | L3 |

Плюс 4 броска `SUPPLY_DROP_LOOT` (расходники, вне бюджета). Правила для тайла с ивентом — §9.10. Шанс и число — на цикл
тайла, не на ящик: каждый ящик — один аирдроп (§9.10, «В коде»).

- **Тайник запертой комнаты** (правило Влада 13.10 «комната окупает ключ»): оружие rare+ и броня или рюкзак на уровень
  выше, плюс 2 броска хлама и расходников (вне бюджета). На T3 — rare 30 / epic 70 без legendary **[Влад]**; legendary
  только на T4 и только с токеном. На T2 и T4 смесь оружия — как у сумки босса того же тира (rare 80 / epic 20 и
  epic 60 / legendary 40; по умолчанию WP-2, `LOOT_SOURCES.STASH`).
- **Ключи `key_t2..t4` с `ref = <tileKey>@<tileCycle>#<lockId>`:** открывают только **свою** запертую комнату **на том тайле, где
  найдены**. В коде (WP-5): тир ключа — тир тайла (`tierKeyDef`, `opens = tier:<n>`; имена Storeroom / Strongroom /
  Command room key), запертые комнаты тайла (`GEN.LOCKED_ROOMS`) берутся из зон тира ≥ 2, старший тир зоны первым.
  В коде (WP-7, план §5 п. 220, 244): ключ на комнату — `ref` = `<tileKey>@<tileCycle>#<lockId>` при выдаче (`Objectives.keyRef`:
  контейнеры зоны комнаты, мародёры её постов, босс), сверка `ref` при открытии и в `lockOfKey(def, ref)`. На T3/T4 у
  обеих комнат один def, но у каждой свой ключ: обе резервируют свой тайник и открываются только своим ключом; на T2
  одна комната (`ref` `<tileKey>@<tileCycle>#0`). Ключ с другого тайла ничего не открывает; ключ, пронесённый через
  ворота за вайп своего тайла и обратно (хопы WP-8), в следующем цикле тоже ничего не открывает. Objectives на тайлах включены, в
  `reopen_empty` — выключены.
  Ключ — хлам: при эвакуации продаётся автоматически, миграция старых ключей не нужна.
- **Сумки боссов** (хлам боссов не меняется): Warden (T2) — оружие rare 80 / epic 20 + броня L2; Foreman (T3) —
  rare 30 / epic 70 + снаряжение L3; Commander (T4) — epic 60 / legendary 40 + броня L3 50 / рюкзак L4 50.

### 10.8 «Worn» и класс находки
- **Полевые находки — вне бюджета:** шанс оружия на контейнер T1 0,06 / T2 0,06 / T3 0,04 (rare) / T4 0; брони или рюкзака
  L1 — T1 0,04 / T2 0,03; прочность 35–65 %. Вещь bound и не ремонтируется; UI `Worn · can't be sold`. `armor_1` из сумок
  мародёров — тоже Worn.
- **`mintClass` фиксируется при первом подборе человеком:** `tradable`, если у подобравшего `s` на этом тайле ≥
  `STAKE.TRADABLE_MIN`; иначе `worn` (редкость сохраняется, при выносе — bound). Класс хранится в леджере, едет в
  `TransitSnapshot` и больше не меняется; снятая с тела вещь сохраняет класс. Отряд в бесплатном ките, вычищающий
  контейнеры за игроками со ставкой, выносит только неторгуемое.

### 10.9 Только на T4
1. Legendary-оружие (с токеном).
2. `backpack_4` «Expedition pack», 20 слотов — вместимость, не боевая сила. `armor_4` в S1 нет **[Влад]**.
3. Хлам «cold wallet» (2 800 CR): Commander и сейфы T4.

Тест: ни в одной таблице ниже T4 нет rarity 3 и `backpack_4`.

### 10.10 CR: источники и регулятор (`CR_FLOW`)

| Константа | Значение |
|---|---|
| `CR_FLOW.EVENT_JUNK_CR` | 600 / 800 / 1 000 / 1 200 CR на тайл-цикл по тиру (сбросы, hot zones, поздний долив); заменяет скаляр `EVENT_BUDGET.JUNK_CR` (1 200) из `world-events.ts` |
| `CR_FLOW.LATE_REFILL` | с 15-й минуты, контейнеры T0–T2, ≤ 50 контейнеров и ≤ 250 CR на тайл-цикл (заменяет `LATE_REFILL` из `world-events.ts`) |
| `CR_FLOW.AUTOSELL.BAL_LO` / `BAL_HI` | 800 / 2 500 CR — коридор медианного баланса ветеранов для дневного регулятора |
| `CR_FLOW.AUTOSELL.MIN` | 0,25 (было 0,4 в `AUTOSELL` из `economy.ts`) — главный клапан после удаления `BOUND_OFFERS` |

Источники: контейнеры (§10.4), хлам NPC, `CR_FLOW.EVENT_JUNK_CR`, `CR_FLOW.LATE_REFILL`, жетоны (без изменений). Бесплатный
кит продаёт хлам ×0,5, как сейчас. Паёк базы — не больше 150 CR-экв. в день (`BASE.RATION.CR_EQ_MAX`,
`GUILD_SEASON_RULES.md` §4.4). С WP-3 вызовы Steppe читают книгу: старые имена в `economy.ts` / `world-events.ts` —
её реэкспорт (`HEX_WORLD_PLAN.md` WP-3, «Переход»; список `TRANSITION` пуст).

### 10.11 Стоки CR
- Расходники (`CONSUMABLES_CR` без изменений).
- **`evac_flare` «Evac flare»** — единственный предмет платной эвакуации T2: bound, продаётся у торговца за
  **800 CR + 400 CR за каждую следующую покупку тем же игроком в тот же UTC-день**; находится в контейнерах T3/T4 с шансом
  1,5 % и привязывается к нашедшему; списывается в начале канала; лимит на тайл — `EVAC.PAID_PER_CYCLE`. Первый выход
  окупается полутора рейдами на T2 и разгружает горлышко T1; конвейером не становится из-за роста цены и лимита.
  В коде (WP-7): «T3/T4» — тир тайла; бросок на контейнер при первом открытии (`sim/containers.ts` `rollsFlare`, свой
  поток сида лута, других бросков не сдвигает), вне бюджета торгуемого; пустой `reopen_empty` не бросает. Стек — как
  патроны (`EVAC_FLARE_STACK` = 5): стеки не торгуются, поэтому «bound» без отдельного флага.
- Ремонт (§10.12).
- **Косметика за CR — только категории, которых нет в магазине:** титулы у ника, спреи и баннеры в ленте убийств,
  2 500–5 000 CR **[Влад: список]**. Цвета ника и рамки за CR не продаются — это товар магазина. Покупается и надевается
  во вкладке Traders (WP-3); баннер рисуется CSS по `pattern` / `hex` / `hex2` (`lib/lobby/banner-style.ts`).
  Черновик каталога (`COSMETIC_LIST`, `grant: "cr"` в `economy.ts`; цены — `CR_FLOW.COSMETIC_CR`), ждёт утверждения Влада:

  | Вид | 2 500 CR | 5 000 CR |
  |---|---|---|
  | Титул | Salvager, Tinkerer | Road Warden, Dealmaker |
  | Спрей (арт в `public/sprites/sprays/`) | Skull Stencil, Bullseye | Loot King, Live Wire |
  | Баннер (CSS) | Hazard Tape, Rust Chevron | Field Split, Afterglow |

### 10.12 Стоки предметов (`ITEM_SINKS`)

| Сток | Правило |
|---|---|
| Смерть | каждая не-FREE уникальная вещь ломается с `BREAK_CHANCE_ON_DEATH` и **уничтожается**; остальное в теле |
| Тело и предметы на земле | через `CORPSE_EXPIRE_MS` (15 мин) и `GROUND_EXPIRE_MS` (10 мин) — уничтожены |
| MIA на вайпе тайла | всё, что с собой, уничтожено |
| Броня на 0 | уничтожена (как сейчас) |
| Износ оружия | `ITEM_SINKS.WEAPON_WEAR_PER_RAID` −3 % прочности за рейд, в котором стреляли; на 0 % — уничтожено |
| Ремонт за CR | `ITEM_SINKS.REPAIR_CR_PER_POINT`: оружие 4 / 8 / 14 / 24 по редкости, броня 1,5 / 2,5 / 4, рюкзак 1 / 2 / 3 за пункт. **Отремонтированная торгуемая вещь становится bound** (`Repairing makes this item yours only`). Worn не ремонтируется. `ITEM_SINKS.REPAIR_MAX_DECAY` 0,25 — максимум прочности падает на 25 % восстановленного |
| Рынок | выставить можно при прочности ≥ `ITEM_SINKS.LIST_MIN_DUR` 30 %; на карточке лота — прочность и максимум; комиссия `ITEM_SINKS.MARKET_FEE` 5 % |

Причины уничтожения — `item_events.reason`: `break | mia | expire | armor_zero | wear_zero`. Арбитраж «купил изношенное →
починил за CR → продал» закрыт привязкой.

### 10.13 Целевые доходы (проверяет симуляция, допуск ±25 %)
Норма населённости, игроко-часов на тайл за цикл: T1 12, T2 8, T3 6, T4 4; открывается 85 % контейнеров.

| За час на игрока | T1 | T2 | T3 | T4 |
|---|---|---|---|---|
| Найдено хлама, CR | 350 | 1 150 | 2 700 | 4 650 |
| Найдено торгуемого, шт. / RV | 0,31 / $0,37 | 1,33 / $3,0 | 1,77 / $8,0 | 2,45 / $16,3 |
| Полевые находки Worn, шт. | 0,75 | 0,6 | 0,3 | 0 |
| Шанс выноса соло / отряд | 0,70 / 0,80 | 0,50 / 0,65 | 0,30 / 0,50 | 0,15 / 0,40 |
| Вынесено хлама соло / отряд, CR | 245 / 280 | 575 / 750 | 810 / 1 350 | 700 / 1 860 |
| Вынесено торгуемого соло / отряд, RV | $0,26 / $0,30 | $1,5 / $1,95 | $2,4 / $4,0 | $2,45 / $6,5 |
| Расход CR | 150 | 500 | 1 000 | 1 400 |
| Кит под риском, RV | $0–1,75 | $5 | $15 | $25 |
| Потеря кита отрядом, $/ч | ≈ 0,4 | 1,6 | 4,5 | 7,2 |

**Коридоры:**
- T1: вынесенный CR / потраченный ≥ 1,5 (сейчас 1,87): новичок богатеет на CR и Worn, а не на торгуемом.
- Награда/риск = (вынесенное торгуемое + снятое с тел) / потерянный RV кита: T2 отряд 1,0–1,3, соло ≥ 0,7; T3 отряд
  0,9–1,2, соло ≤ 0,7; T4 отряд 0,9–1,3, соло ≤ 0,5.
- M/D 0,8–0,95 на каждом тире, в штуках и в RV.

### 10.14 Магазин против фарма
- **Критерии:** нетто-зарплата фарма (вынесенное − потерянное, медианный игрок) ≤ $1,5/ч на любом тире; собрать кит фармом:
  T2 ≥ 3 ч, T3 ≥ 6 ч; магазин не продаёт торгуемое rare+ оружие и ничего с T4.
- **[Влад] Raider kit.** Кит за $4 дешевле своих частей, а редкий SMG в нём противоречит «rare+ только из рейдов».
  По умолчанию — вещи кита bound (цена не меняется); альтернатива — цена ≥ 0,9 суммы частей (денежное решение).
- **`lock_raids`** уменьшается на 1 **за сессию** при финальном выходе: сумма ног ≥ 8 мин и ≥ 3 мин на тайле T2+. Хопы его
  не уменьшают.
- **[Влад] Защита курса для интентов** (магазин, пропуск, гильдия): cron пишет курс раз в минуту в
  `spoils_price_samples` (on-chain sqrtPrice пула DBC, запасной — Jupiter; `lib/spoils-pay/spot-price.ts`, тот же источник у
  спота); цена в `createIntent` = min(спот, TWAP 30 мин,
  TWAP 6 ч); при |спот / TWAP30 − 1| > 15 % или < 20 сэмплов за 30 мин новые интенты не создаются
  (`Token price is moving — try again in a few minutes`); срок интента 15 → 5 мин. Тест: спот ×2 и ×4 на 10 мин не
  уменьшает сумму в SPOILS ни у одного интента. Цена в SPOILS, которую показывает магазин (`GET /api/store`), считается
  тем же охранником, что и интент (`guardedQuote`), а пауза видна до нажатия Buy (`priceMoving`); пропуск и гильдия
  показывают цену в долларах, сумму в SPOILS — сам интент.
- **[Влад: сумма] Лимит открытых интентов в часы скачков.** Час скачка (`SHOP_GUARD.INTENT.JUMP_HOUR_MS`) — 60 мин после
  любого сэмпла, отошедшего от своего TWAP30 больше чем на `JUMP_MAX`. В такой час новый USD-интент не создаётся, если
  открытые (pending, не истёкшие) вместе с ним превысили бы `economy_params.intent_jump_cap_cents` (тот же текст
  `Token price is moving…`; проверка под advisory-локом). Сумма — Влада; по умолчанию 0 — лимита нет. Ставится вручную,
  как аварийный `mint_mult`, публично.

### 10.15 Регулятор `mint_mult` (`REGULATOR`)

| Константа | Значение |
|---|---|
| Окно | 7 дней, пересчёт раз в сутки в `economy-daily` |
| M_t / D_t | RV созданных предметов с `found_tier = t`, вынесенных в склад / RV уничтоженных торгуемых вещей класса t (вкл. вещи магазина) |
| Шаг | M/D > 0,95 → ×0,95; M/D < 0,8 → ×1,05; уничтожено < 50 вещей за окно → не двигается |
| Диапазон | 0,5–1,2 |

Значение уходит в ответ `raids/open`, как `autosellMult`; game server держит его в `RANGE`. Цены регулятор не учитывает
(индекс P2P/магазин — только тревога в /admin). Каждый шаг пишется в `economy_param_log` и публикуется на `/season` и
`/economy` в блоке `Economy changes` (`GET /api/economy/changes`, `lib/economy/changes.ts`): дата, параметр, было → стало,
M/D окна. Ручной правки нет; аварийная — только Влад, тоже публично (`reason = 'manual'`).

### 10.16 Происхождение, выход, дюп
- Commit хопа создаёт строки для созданных uid (§7.6). При выносе: `mint_class='worn'` → `bound=true`; сверх
  `DAILY_TRADABLE_SOFT_CAP` — bound.
- Один раз за сессию при финальном выходе: `lock_raids`, XP, правило 8 мин (по сумме `raid_legs`).
- Защита от дюпа: PK `items.id` = uid; хоп атомарно переносит `match_id`; ночные инварианты `mint_conservation` (создано по
  `match_id` ≤ отчитанного бюджета комнаты и ≤ `HARD_CAP_PER_ROOM`) и `transit_conservation`.
- Имена колонок во всех разделах: `found_by`, `found_entry_id`, `found_tier`, `found_at`, `found_world`, `mint_class`,
  `scored_at`, `clean`.

### 10.17 Состояние на Steppe (WP-3, совместимый релиз)
Сделано на текущей карте (вся Steppe — одна комната T2: `STEPPE_BUDGET`, ставка против `STAKE.FULL` T2; Radar — зона T4
для легендарок и `backpack_4`):
- **Бюджет комнаты на шард-цикл** (`apps/game-server/src/sim/mint.ts`): зачёт захода через `BUDGET.CREDIT_AFTER_MS`
  раз на сессию (вход `raid_entries`; повторный заход после смерти или выноса — новая сессия со своей ставкой,
  переподключение — та же; на Steppe один тир, поэтому `creditedTiers` не нужен),
  затухание `BUDGET.TAPER`, размещение через `BUDGET.PLACE_AFTER_MS` вдали от людей, повтор, переезд неоткрытого через
  `BUDGET.REPLACE_AFTER_MS`, аварийный предел, токен легендарки от `raids/open` (без токена та же вытяжка — epic).
  Цели размещения — контейнеры, носильщики и точки лута T2+ (`BUDGET.TARGET_LOOT_SPOT` × (тир + 1)², находка лежит на
  полу точки, один раз за цикл на точку).
- **Резервы:** сумка босса, объявленные аирдропы (`MintSystem.planDrop`) и тайник запертой комнаты — с момента, когда
  её ключ впервые лежит открыто для людей (выкатился из контейнера при первом открытии или остался в теле убитого
  NPC); резерв держится и после того, как ключ открыл дверь, до первого открытия первого контейнера комнаты (там
  тайник и создаётся), и снимается, если ключ ушёл с карты, а дверь заперта (вынесен, пропал с землёй или телом).
- **Находки:** класс при первом подъёме человеком, «Worn» и находки поля вне бюджета; хлам несёт отметку «найдено»
  (`sim/found.ts`: из контейнера, тела NPC, ящика, с пола карты — да; с тела человека и чужого сброса — нет; свой
  сброс, поднятый обратно, — да), строка выноса — `SettledItem.foundQty`, очки сезона считают только найденный хлам
  (GS P-2).
- **`backpack_4`** «Expedition pack» (20 слотов) — в клиенте и в книге; game server создаёт его, только когда клиенты
  на сборке №1 (env `LOOT_SHELL_BUILD=1`; какие предметы ждут сборку — `SHELL_BUILD_OF` в `alpha-loot.ts`), до того та же
  вытяжка — `backpack_3`.
- **web:** строки находок с `found_*`, мягкий дневной лимит, уничтожение вместо пула (`item_events.reason` по §10.12),
  ремонт с привязкой, минимальная прочность лота P2P, регулятор M/D с журналом `economy_param_log`, публичный блок
  «Economy changes» на `/season` и `/economy` (`GET /api/economy/changes`), защита курса интентов (цена — `sqrtPrice`
  пула DBC, запасной — Jupiter; крон образцов раз в минуту; магазин показывает ту же защищённую цену и паузу; лимит
  открытых интентов в час скачка — механизм без суммы), токены легендарок по серверу (`raids.server_id`), новость
  «Loot update» (старые посты про казну — в прошедшем времени), вещи Raider kit bound (и купленные до 033), инварианты
  `mint_conservation` и `closed_states`; старая экономика закрыта миграцией 033, старые маршруты отвечают 410 до
  сборки №1 (`docs/OPERATIONS.md`).
- **Лобби, вкладка Traders:** ремонт вещей склада (цена, новый максимум, «Then yours only» для торгуемой), CR-косметика —
  титулы, спреи и баннеры ленты убийств; купленное надевается там же (`users.spray`, `users.kill_banner`).

Правила по умолчанию (WP-3; Влад может поменять):
- **Запертая комната — не цель размещения, пока заперта.** Её контейнеры получают × `TARGET_LOCKED_MULT`, когда дверь
  открыта; точки лута внутри запертой комнаты — тоже не цели.
- **Резерв тайника — один на комнату бюджета сразу** (`BUDGET.STASH_RESERVES_PER_ROOM` = 1). У гекса одна запертая
  комната, а на Steppe их десять: десять резервов ключей, которыми никто не пользуется, съели бы размещение (мир-харнесс:
  потрачено 56 слотов из 85 вместо 84). Следующий ключ резервирует, когда первый тайник создан или его ключ ушёл.
- **Резерв тайника держится и после того, как ключ открыл дверь,** до первого открытия первого контейнера комнаты (там
  тайник и создаётся): иначе между отпиранием и открытием размещение забирало бы его слоты. Снимается, если ключ ушёл с
  карты, а дверь ещё заперта.
- **Легендарки считаются созданными, а не выданными токенами.** Токен комнаты, открытой в эти UTC-сутки, занимает место
  в `LEGENDARY_PER_SERVER_DAY`, пока комната может создать легендарку (идёт и её вайп был меньше 15 мин назад), и после
  конца — только если она её создала (`MatchEndReport.mint.legendary`). Комната без легендарки, аннулированная или
  без отчёта возвращает токен. Иначе первые 12 комнат после полуночи UTC забирали бы все токены (≈ 3 ч при 4 шардах).
- **Мягкий лимит — по нашедшему (`found_by`), кто бы ни вынес.** 41-я торгуемая находка нашедшего за UTC-сутки
  приходит bound и тогда, когда её вынес напарник: связка «игрок со ставкой подбирает, мулы выносят» лимит не обходит.
  Счёт — под advisory-локом на (сутки, нашедший), локи берутся по порядку.
- **Хлам без отметки «найдено» в очках не считается, но продаётся как раньше** (автопродажа, XP и задания — по всему
  вынесенному хламу).
- **Дорогое оружие понижается сначала по редкости, потом по типу** — до самого дорогого, что влезает (§10.5): иначе на
  T2 при последнем слоте каждый автомат, револьвер и снайперка становились пистолетом.

Что остаётся за другими пакетами (не упрощение WP-3):
- Спрей и баннер в самой ленте убийств рейда: `KillMsg` живёт в `protocol.ts`, который совместимый релиз не трогает
  (§0 плана), — рисует WP-14 вместе с лентой; выбор и хранение уже есть.
- `transit_conservation` и `foundBy` на стаках ресурсов: хопов и ресурсов на Steppe нет, это `lib/admin/invariants/transit.ts`
  WP-8 и книга `resource_units` WP-10 (отметка ресурса — `FOUND_TRACKED_CATS` в `sim/found.ts`).
- Список CR-косметики — черновик (4 титула, 4 спрея, 4 баннера, §10.11), утверждает Влад; сумма лимита интентов в час
  скачка — Влада (§10.14).
- Токены легендарок на гексах: ключ счёта — всегда `world_id` (WP-7: комнаты сервера мира открывают четыре хоста,
  у каждого свой `GAME_SERVER_ID`); счёт Steppe по `server_id` берёт только её комнаты (`world_id` пуст).
- Доход в час §10.13 — калибровка WP-18: в населении спеки вынос торгуемого в цели, потеря кита на час — нет из-за
  длины захода скриптов (`HEX_WORLD_PLAN.md` WP-3, WP-18).

Упрощения:
- M_t считает созданные из бюджета находки, вынесенные в склад (Worn тоже), без находок поля — бюджет их не создаёт и
  регулятор ими не управляет; D_t — уничтоженные неbound вещи (без закрытий миграции 033).
- Ключ «появился», когда он впервые лежит открыто для людей, а не когда его разложили по контейнерам или NPC при
  старте цикла: иначе резерв держали бы ключи, которые никто не найдёт.

**M/D — в коридоре при числах спеки.** Мир-харнесс (24 шард-цикла текущего кода, смерть отнимает кит, `--fresh-kit`
возвращает старое поведение): захват созданного 0,66, M/D харнесса 0,64 — не мерка регулятора (скриптовые люди гибнут
чаще нормы). Популяционная модель `scripts/econ/econ-sim.mjs` на этом стенде: base 0,86 (`mint_mult` 0,81–0,85, на
потолке 0 дней, 28-дневное M/D в коридоре 90–97 % дней), highdau 0,88, сценарии злоупотреблений 0,84–0,89, specmix
0,85–0,86. Ниже — только стресс: crash 0,70–0,74, малый онлайн 0,32–0,41, PvP по дизайну 0,60–0,69 (потолок 2,0 вернул
бы его в коридор — решение Влада, по умолчанию 1,2). Числа, сценарии и доходы в час — `HEX_WORLD_PLAN.md` WP-3.

## 11. Чат и лента мира

Сейчас есть только гильдейский чат (HTTP-опрос Postgres раз в 4 с, лимитер в памяти процесса). Нужен глобальный чат
сервера, чат отряда и лента событий — без SSE (iDos), без свободного текста в рейде.

### 11.1 Каналы (`CHAT`)

| Канал | Ключ | Пишет | Читает | Где | Хранение |
|---|---|---|---|---|---|
| Global | `g:<world>` | зарегистрированные по порогу (§11.4) | все, включая гостей | лобби | 7 дней |
| Guild | `guild:<guildId>` | участники | участники | лобби | 500 строк; удалённые офицером — 30 дней для админов |
| Party | `party:<partyId>` | отряд | отряд | лобби | 24 ч |
| Feed | `sys:<world>` | только W (из HMAC-событий хостов и задач W) | все | вкладка лобби и бегущая строка в рейде | 30 дней |
| Tile | без канала | комната тайла | игроки тайла | бегущая строка в рейде | не хранится |

- Global свой у каждого сервера; Guild общий для всех серверов (гильдия глобальна). Один Global на сервер, без языковых
  каналов **[Влад]**.
- **Строки Feed** (в `meta` — `guildId` и тег на момент события):

| kind | Текст | В Global |
|---|---|---|
| `boss_killed` | `[ABC] Rook killed the Warden on Ridgeback (T2)` | да |
| `event_announced` | `Oil pump on Red Mesa (T3) in 5:00` | нет |
| `event_done` | `[ABC] took the most barrels on Red Mesa` (после `DONE`) | да |
| `legendary_extracted` | `Rook extracted a legendary rifle` | нет |
| `base_level` | `[ABC] base reached level 3` | да |
| `season_top3` | `[XYZ] moved to #2 in Season 1` | да |
| `sector_closes` | `Sector C closes — low population` | нет |
| `server_opened` | `Server EU-2 is open` | все серверы (лента и Global каждого сервера, `allServers`) |

- Лимиты ленты: ≤ 1 строки в 10 с на сервер, одинаковые события склеиваются; в Global — ≤ 1 системной строки в 60 с.
  Вайпов, позиций и **живых** тегов держателей в ленте нет — тег появляется только по итогам, лента не работает как радар.
  `season_top3` — по итогам дня: раз в сутки по снимку доски (`season_board_daily`, cron `season-week-close`, WP-11
  `lib/season/top3-feed.ts`), гильдия, поднявшаяся на место 1–3.
  Настройка `Hide my name in the world feed` заменяет ник на `A raider`.
- **Tile:** `Oil pump starts in 1:00`, `Supply drop incoming`, `Boss is awake` (`CHAT.TILE_TICKER`, `tileTickerText`) — в
  батче `ev` самой комнаты, W не участвует. Куда идёт строка ленты, считает `feedChannels`.
- **Лента в рейде:** хост получает новые строки `sys:<world>` в ответе `assignment` (`feedAfter=<id>`) и рассылает их
  через `ev` людям своих комнат. Бегущая строка под пилюлей вайпа: 1 строка (на ПК 3), держится 4 с, в очереди ≤ 3,
  строки старше 10 с выбрасываются; выключатель `World feed in raid: On/Off`.

### 11.2 Транспорт: long-poll через fetch + Postgres LISTEN/NOTIFY
SSE не работает в iDos; комната чата на игровом сервере рвалась бы на вайпах и деплоях хостов; санкции и сессии живут на W.

1. `POST /api/chat/send`: INSERT в `chat_messages` и `pg_notify('spoils_chat', json ≤ 1 КБ)` в одной транзакции.
2. Каждый web-процесс держит отдельный `pg.Client` по прямому DSN `DATABASE_DIRECT_URL` (в обход PgBouncer:
   в transaction-режиме LISTEN не работает), слушает `spoils_chat` и `spoils_chat_ctl`, кладёт строки в кольцо на канал:
   100 строк, до 2 000 каналов, LRU, выселение после 10 мин простоя.
3. `GET /api/chat/poll`: есть строки новее `after` — ответ сразу; иначе ожидание до `wait` ≤ 25 с с коалесцированием 250 мс.

- **Один ожидающий poll на пользователя**, в том числе между процессами: новый poll гасит локальный старый
  (`{superseded:true}`) и шлёт `pg_notify('spoils_chat_ctl', {sup:userId})`; при гонке кратко допустимо 2 запроса.
- На процесс ≤ 5 000 ожидающих, сверх — `{retryInMs:5000}`.
- `after` старше хвоста кольца — чтение из БД с `limit 100`; пропущено больше — 50 новейших и `gap:true`.
- Обрыв LISTEN: кольца `stale`, poll читает из БД, переподключение с backoff 1–30 с, затем дочитка.
- Клиент: новый poll не раньше чем через 1 с после старта предыдущего (свёрнутый док на ПК — через
  `CHAT.POLL.CLIENT_FOLDED_GAP_MS`, 5 с; §11.7); ошибки — backoff 2–30 с; скрытая вкладка — abort;
  в рейде и при закрытом ящике poll не идёт; бейджи непрочитанного — полем `chat:{guild, party, mentions}` в существующем
  `/api/party`.
- Нагрузка на 500 игроков: ~250 открытых ящиков, в тишине ~10 запросов/с; при 1 строке/с в Global — до 250 ответов/с из
  памяти, ≤ 0,15 ядра. Long-poll 25 с меньше `proxy_read_timeout`.
- Несколько web-процессов работают без изменений: лимиты в БД, блоки и supersede синхронизируются через NOTIFY.

### 11.3 Лимиты и фильтр

| Канал | Символов | Пауза | В минуту |
|---|---|---|---|
| Global | 140 | 4 с | 8 |
| Guild | 200 | 2 с | 30 |
| Party | 200 | 1 с | 30 |

Проверка — один SELECT по `(user_id, created_at)`; превышение — 429 `chat_slow` с `Retry-After`. Verified ограничены так же;
без лимита — только админы.

**Фильтр** (`lib/chat/filter.ts`, по порядку):
1. NFC; вырезаются управляющие, zero-width (U+200B–200F, U+2060, U+FEFF) и bidi (U+202A–202E, U+2066–2069).
2. Пробелы схлопываются; пустая строка — `chat_empty`. Длина — в кодпоинтах.
3. Повторы одного символа — до 4; CAPS (≥ 12 букв и ≥ 70 % заглавных) → нижний регистр.
4. Ссылки (схема, `www.`, `t.me/`, `discord.gg`, домен с TLD из списка): в Global — `chat_link`; `spoils.gg/g/<TAG>` и
   `spoils.gg/season` разрешены и рисуются кнопками внутри приложения; в Guild и Party — некликабельный текст.
5. Адреса кошельков (base58 32–44, `0x…` 40) в Global — `chat_address`.
6. Мат — `maskProfanity` плюс конфьюзаблы латиница↔кириллица; жёсткий список в Global — `chat_blocked` и strike.
7. Не больше 2 `@Nick` на строку.
8. Тот же текст, что в одной из 3 последних строк за 120 с — `chat_repeat`.
9. Волна: одинаковый текст ≥ 20 символов от ≥ 3 аккаунтов за 10 мин — третья и следующие строки `shadow` + авто-жалоба `spam`.

**Ники.** Тот же фильтр — при регистрации, гостевом переименовании и нике из iDos (`name_filtered`). Запрещены корни
`admin, mod, staff, spoils, idos, support, official, system` после нормализации. Строки персонала получают серверный бейдж
`STAFF` (ставит только сервер по роли).

**Slow mode.** Авто, только Global, по L — строк за 60 с: L ≥ 30 → пауза 10 с, L ≥ 60 → 20 с; снимается, когда L < 20 держится
2 мин. Вручную админ ставит `slow_ms` 0–120 000 или `locked`. Режим приходит в poll (`Slow mode: 10s` над полем ввода, `slowModeLabel`).

### 11.4 Кто пишет в Global
`(аккаунт ≥ 24 ч И уровень ≥ 3) ИЛИ verified`, и нет активного `chat_mute`/`chat_ban` со scope `g` или `chat`. Иначе 403
`chat_locked_new` — `Global chat unlocks at level 3 and 24 h after sign-up (or with the Season Pass).` Гость видит
`Register to chat`.

### 11.5 Блоки, жалобы, санкции, апелляции
- **Block по `user_id`** (≤ 200): строки заблокированного вырезаются на сервере; кэш блоков сбрасывается по NOTIFY; блок
  запрещает приглашения в отряд и в друзья. Локальный mute по нику удаляется.
- **Report:** причины `Spam / Abuse / Scam / Cheating / Other`; ≤ 10 жалоб в час, одна на строку; на свои и системные строки
  нельзя; в жалобу копируется контекст ±10 строк.
- **Авто-действие по жалобам** — так, чтобы его нельзя было направить против соперников:
  - условие: ≥ 3 **разные группы** жалобщиков на строки одного автора за 15 мин; жалобщик — аккаунт ≥ 7 дней и уровень ≥ 5;
    группа — гильдия, все безгильдийцы — одна группа; аккаунты одного кластера (`GUILD_SEASON_RULES.md` §8.2) — один
    жалобщик; жалобщики с `reports_ignored` не считаются;
  - по умолчанию — **скрытие, не mute**: строки автора за 15 мин → `hidden` (видят автор и админы, остальным —
    `Hidden pending review`), группа поднимается в начало очереди;
  - mute на 30 мин в Global — только если среди жалобщиков ≥ 2 `trusted` (≥ 3 подтверждённых жалобы за 60 дней и
    ≤ 20 % отклонённых);
  - ≤ 1 авто-действия на автора за 24 ч, дальше решает только админ.
- **Strike:** 3 за 24 ч → авто-mute 1 ч; повторные авто-муты за 30 дней: 1 ч → 24 ч → 7 дней.
- **Жалобщик-абьюзер:** ≥ 10 отклонённых жалоб за 7 дней → `reports_ignored`.
- **Удаление офицером** в гильдии: строка `deleted`, участники видят `Removed by officer <Nick> · 2m`; текст хранится
  30 дней для админов (`CHAT.CHANNELS.guild.deletedKeepMs`), действие — в аудит.
- **Апелляция:** плашка `Muted until 18:40 · Appeal`; одна на санкцию, ≤ 500 символов (`<textarea>` + `Send`, без
  `<form>`); решение (`upheld` — санкция остаётся / `granted` — санкция снята; статусы `sanction_appeals` WP-13)
  приходит системной строкой только этому пользователю. Неизвестная или скрытая от игрока санкция — ошибка
  `no_sanction` («That restriction can't be found.»).
- Санкции — одна таблица `user_sanctions` на чат и сезон (`GUILD_SEASON_RULES.md` §8.4); проверяются в БД на каждой
  отправке. Отзыв Bearer-сессий — `users.session_epoch`.
- **`/admin/moderation`** (`withAdmin`): Reports, Appeals, Sanctions, Search (последние 200 строк игрока), Channels,
  Names, Stats. Каждое действие **и каждое открытие Search** — в `admin_audit`. Действия записи — по правилу прав админа
  (`GUILD_SEASON_RULES.md` §8.6); роль `mod` — во второй фазе **[Влад]**.

### 11.6 UI чата
- ПК: док слева внизу, свёрнутый 380 × 44 (последняя строка Global и бейджи; опрос не чаще раза в 5 с), развёрнутый
  380 × 420; `Enter` — ввод,
  `Esc` — закрыть; вкладки `Global · Guild · Party · Feed`.
- Телефон/TWA: пузырь в верхней панели; альбомная ориентация — ящик 340 px слева, портретная — полный экран; ввод прижат к
  низу и следует за `visualViewport`; цели касания ≥ 44 px, текст ≥ 13 px жирным основным шрифтом.
- Строка: `[TAG] Nick✓ text · 2m`; долгое нажатие — `Mention`, `Invite to party`, `Block`, `Report`, `Delete`; в DOM ≤ 150 строк.
- iDos: `<input enterKeyHint="send">` с Enter (без `isComposing`) и кнопкой `Send`, без внешних ссылок.
- Состояния ящика: `loading`, `live`, `reconnecting`, `offline`, `locked_new`, `muted(until)` с `Appeal`, `guest`.
- Гильдейский чат переезжает в `guild:<id>` (курсоры на максимум, жалобы — в `chat_reports`); `/api/guild/chat` остаётся
  обёрткой над новым кодом, пока жива старая оболочка.

### 11.7 Как сделано (WP-14 web, 14.10; ветка `wp-14-chat-web`, не влито, не выкачено)
Код — `apps/web/src/lib/chat/`, маршруты `app/api/chat/*`, `/admin/moderation`, док `components/menu/chat-dock.tsx`,
миграция `040_chat.sql`. Бегущая строка в рейде и ретранслятор ленты на хостах (`game/feed-ticker.ts`,
`world/feed-relay.ts`, замена старого гильдейского чата в `guild-panel.tsx`) — клиентская часть WP-14 в волне 5.
- **Курсор — ревизия, а не id.** У строки есть `id` (порядок показа) и `rev` из `chat_rev_seq`: новую ревизию берёт и
  вставка, и каждое изменение строки (скрыта, удалена, снова показана, склеена «×2»). Poll читает `rev > after` по каждому
  каналу, поэтому скрытие и удаление доходят до клиентов так же, как новая строка. Запись канала сначала берёт его
  advisory-lock — ревизии канала коммитятся по порядку, и кольцо каждого процесса остаётся непрерывным хвостом канала
  выше своего `floor` (курсор ниже — чтение из БД).
- **Один poll на все каналы аккаунта** (Global, Guild, Party, Feed) с курсором на канал: `after=g:eu1@123,sys:eu1@45`;
  `seen=<канал>@<id>` двигает курсор прочитанного (бейджи). Бейджи `/api/party` считают до `CHAT.UI.BADGE_CAP + 1` (бейдж
  «99+»); упоминания — только в каналах, которые аккаунт читает сейчас (Global своего сервера, своя гильдия со вступления,
  свой отряд со вступления): из ушедшей гильдии или отряда упоминание не прочитать, и бейдж не гас бы. Ответ несёт и состояние ввода каждого канала (`info`: можно ли
  писать и почему нет, медленный режим) — из кэшей процесса (`CHAT.CACHE.CHANNELS_MS`, `CHAT.CACHE.SETTINGS_MS`), без
  запросов к БД. Отправка проверяет санкции заново в БД.
- **Supersede между процессами** шлётся не на каждый poll, а не чаще раза за ожидание (`CHAT.POLL.WAIT_MAX_MS`) на аккаунт
  и процесс: при 1 строке/с иначе было бы ~250 NOTIFY в секунду. Цена — в гонке ждут два запроса (§11.2 это допускает).
  Пока LISTEN лежит, ждущий poll перечитывает БД раз в 3 с; после переподключения кольца дочитывают пропущенное одним
  запросом (`unnest` по каналам), кольцо, пропустившее больше `CHAT.POLL.DB_LIMIT`, заполняется заново. Неудачная дочитка —
  как обрыв (переподключение и дочитка заново), иначе кольца остались бы `stale` навсегда; чтение БД (заполнение кольца,
  дочитка), во время которого LISTEN оборвался, кольцо свежим не делает — в нём нет того, что пришло без NOTIFY.
  Строка длиннее `CHAT.NOTIFY_MAX_BYTES` приходит заглушкой: её кольцо перечитывает БД (дочитка по id дала бы окно, в
  котором более поздняя строка ушла бы клиенту раньше, и его курсор перешагнул бы длинную навсегда). Строка, пришедшая,
  пока первое чтение poll ждало БД, будит его сразу после постановки в ожидание (раньше — ждал до 25 с).
- **Отправка:** лимиты читаются под замком автора (`AUTHOR_LOCK_CLASS`), замок канала берётся только для вставки —
  отклонённая отправка не держит замок Global, общий для всех; страйки берут тот же замок автора (три жёстких слова
  разом всё равно дают mute). Перед БД — защита от скрипта (`CHAT.SEND_FLOOD`: 10 подряд, затем одна в 400 мс на
  аккаунт и процесс, сверх — 429 `rate_limited`), каналы она не ограничивает.
- **Без PgBouncer** (сейчас его нет) `DATABASE_DIRECT_URL` не нужен: LISTEN идёт по `DATABASE_URL`.
- **Сервер до WP-7 один:** `g:<world>` и `sys:<world>` берут `SPOILS_WORLD_ID` (по умолчанию `eu1`); `users.world_server`
  подставит WP-7 (`chatWorld`/`chatWorlds` в `lib/chat/channels.ts`).
- **Лента (`postFeed`, `lib/world/events.ts`):** строка внутри паузы ждёт в очереди (`state = queued`, невидима) и
  публикуется следующим сбросом — сам `postFeed`, опрос `assignment` (`feedSince`), poll чата этого мира (не чаще
  `CHAT.FEED_QUEUE.FLUSH_EVERY_MS` на процесс) или cron `chat-retention`; при публикации строка вставляется заново, чтобы
  встать по id туда, где появилась. Ждавшая дольше `CHAT.FEED_QUEUE.TTL_MS` (в Global — `CHAT.FEED_QUEUE.GLOBAL_TTL_MS`)
  выбрасывается. Склейка — в ждущую двойню или в последнюю строку канала, пока она внутри паузы (текст «… ×2»).
  `feedSince(world, after)` отдаёт хосту строки выше ревизии `after` (≤ `CHAT.FEED_PAGE`); `after < 0` — хост стартует:
  только курсор, без истории. Старая лента новостей (`worldEvents`, `/api/world/events`) остаётся для Steppe до гексов.
  **Производители:** пока пишет один — апгрейд базы гильдии (`upgradeBase` в `lib/guild/base.ts`, WP-12): после коммита
  `base_level` «[ABC] base reached level N» в ленту и Global сервера (`chatWorld`; с WP-7 — сервер того, кто апгрейдил); сбой
  ленты апгрейд не откатывает. `boss_killed`/`legendary_extracted` (WP-8), `event_*` (WP-10), `season_top3` (WP-11),
  `sector_closes`/`server_opened` (WP-7) подключат свои пакеты — сигнатура `FeedPost` для них готова.
- **Авто-скрытие по жалобам** скрывает строки автора за окно и ещё `CHAT.AUTO.HIDE_MS` его новых строк (санкция `chat_hide`,
  автор их видит) — иначе поток продолжался бы до админа, а второе авто-действие за сутки запрещено. Кластер жалобщиков —
  жадно по времени жалобы: аккаунт, прямо связанный с уже засчитанным, не считается (пары, без транзитивности; план §5
  п. 162).
  `reports_ignored` — на `CHAT.ABUSER.IGNORE_MS`. Решение апелляции системной строкой уходит из `/admin/moderation`;
  апелляция, решённая в `/admin/integrity`, строку не шлёт. Когда админ отклонил все жалобы авто-действия (в его окне не
  осталось открытой или подтверждённой), оно снимается целиком: `chat_hide` и mute в Global отзываются от имени админа
  (`admin_audit`), возвращаются все скрытые им строки, а не только те, на которые жаловались; правило «одно авто-действие
  за сутки» его по-прежнему считает. Удовлетворённая апелляция авто-скрытия тоже возвращает его строки.
  `/admin/moderation` снимает и решает апелляции только санкций чата (сезонные — в `/admin/integrity`, с флагом).
- **Страйки:** после авто-mute за страйки старые страйки не считаются заново (отсидевший начинает с нуля); эскалация
  `CHAT.STRIKE.MUTES_MS` — по числу таких mute за `CHAT.STRIKE.ESCALATE_WINDOW_MS`. Авто-mute за страйки и по жалобам — только
  Global (`user_sanctions.chat_scope = 'g'`, план §5 п. 159); жёсткий список — только слова без невинных совпадений (иначе
  страйк за «жидкость» или смех «kkkk»), остальное маскируется (п. 161). Лишние `@Nick` сверх `CHAT.FILTER.MENTIONS_MAX`
  остаются простым текстом (п. 163), строка длиннее лимита канала обрезается (п. 164).
- **Гильдия:** непрочитанное — строки после `max(курсор, guild_members.chat_seen_id)`; `chat_seen_id` теперь метка «новейшая
  строка канала при вступлении». Удалить строку может её автор (в любом канале, без подписи) и офицер или лидер (в
  гильдии, с подписью и строкой `admin_audit`). Системные строки гильдии (вступление, роли, отложенные действия, уровень
  базы WP-12) пишет `lib/guild/members.ts` через `postGuildSystem`; роспуск — `dropGuildChat`: строки, курсоры и настройки
  канала уходят, кроме удалённых строк — они, как в живой гильдии, видны админам `CHAT.CHANNELS.guild.deletedKeepMs` и
  потом уходят по `chat-retention` (§11.5). Живой код таблиц
  `guild_chat` / `guild_chat_reports` больше не трогает — это проверяет тест `lib/chat/legacy-guard.test.ts`.
- **Волна спама** (шаг 9 фильтра) — во всех каналах: Global, Guild и Party (в отличие от шагов 4–6, которые только для
  Global; план §5 п. 160).
- **Ники:** фильтр стоит в регистрации, во входе гостя с выбранным ником (`POST /api/auth/guest {nickname}` — для
  вернувшегося гостя это тоже переименование) и в переименовании гостя (`name_filtered`); ник из iDos, который фильтр не
  пропускает, становится `raider…`. Короткие корни (`mod`) — только целым словом ника, чтобы `Modest` прошёл. Вкладка «Ники» в
  `/admin/moderation` показывает старые ники, которые фильтр не пропустил бы, и сбрасывает их (`name_reset`, сессии
  аккаунта завершаются).
- **Док:** на ПК свёрнутый док тоже опрашивает (он показывает последнюю строку Global), но новый опрос начинает не чаще
  раза в `CHAT.POLL.CLIENT_FOLDED_GAP_MS` (5 с; план §5 п. 154): в оживлённом Global его строка запаздывает до 5 с, в тихом
  новая строка будит ждущий опрос сразу; разворот обрывает это ожидание и опрашивает сразу (пауза 1 с между стартами
  остаётся). Развёрнутый док получает каждую строку. На телефоне — только открытый ящик; в рейде и на скрытой вкладке —
  никогда. `superseded` (аккаунт открыл чат в другом окне) ставит опрос на паузу
  до фокуса или касания. Состояние `offline` — устройство говорит, что сети нет, или `CHAT.POLL.CLIENT_OFFLINE_AFTER`
  сетевых ошибок подряд; опрос продолжается, событие браузера `online` повторяет его сразу, `offline` обрывает ждущий
  запрос; первый опрос после ошибки отвечает сразу (`wait=0`), так что `live` видно, как только сервер ответил. Ответ 401 —
  отдельное состояние `signed out` («Sign in again to chat»). Вкладка Feed появляется, когда в ленте есть строка (на Steppe
  её пишет пока только апгрейд базы гильдии). Текст, бейджи (в том числе `STAFF`) и подпись медленного режима — 13 px.
- **Блоки в доке:** шестерёнка в шапке — `Chat settings`: «Hide my name in the world feed» и список заблокированных
  (`GET /api/chat/blocks`) с `Unblock`. Без списка блок был бы навсегда: строки заблокированного вырезает сервер, и до его
  меню строки уже не добраться. `Block` сразу убирает его строки со всех вкладок, `Unblock` перечитывает вкладки (курсоры
  уже за его строками).
- **040 можно запускать повторно:** каждая перенесённая строка `guild_chat` / `guild_chat_reports` получает отметку
  `moved_at` в том же операторе, что её копирует; следующий запуск копирует только неотмеченные (то, что старый web успел
  записать после первого запуска). Ни строка, которую новый чат обрезал или удалил, ни распущенная гильдия не
  возвращаются (копируются только живые гильдии), курсоры не двигаются. Запуск при живом web блокирует запись старого web
  в `guild_chat` на время копирования, берёт advisory-lock каналов, куда пишет (как `lockChannels`), и шлёт
  `spoils_chat_ctl {rings: "reset"}` — процессы сбрасывают кольца и читают БД.
- **Нагрузка** (`scripts/load/chat-poll.mjs`, 1 строка/с в Global, 60 с, локально, два web-процесса на одной БД):
  - без Next.js (настоящие хаб, кольцо, LISTEN и отправка за голым HTTP-сервером), 500 клиентов: доставка p50 0,52 с,
    p95 0,98 с, p99 1,0 с; CPU 0,05 ядра на процесс;
  - через Next.js (`--next`: `next start` продакшн-сборки, middleware, Bearer-сессия iron-session у каждого клиента,
    `caller()` с проверкой эпохи сессии, настоящие `GET /api/chat/poll` и `POST /api/chat/send`; CPU — за время отправки):
    - **500 игроков на ПК по модели §11.2** (`--clients 500 --folded 250`: 250 развёрнутых доков, 250 свёрнутых) — ~300
      опросов/с, **CPU 0,18–0,22 ядра на процесс (норма < 0,30)**, доставка в развёрнутые доки p50 0,65–0,75 с, p95
      0,89–0,98 с, p99 ≤ 1,01 с, доставлено 100 %, отправка p50 9–11 мс; в свёрнутые — p95 4,4 с (по замыслу: опрос раз в
      5 с);
    - все 500 доков развёрнуты (худший случай, не модель) — ~500 опросов/с, CPU 0,30–0,37 ядра на процесс, p95 0,86–0,92 с.
  - Каждая строка Global — ответ и новый запрос у каждого развёрнутого дока, так что CPU растёт с числом развёрнутых доков
    (~1,2–1,3 мс CPU на опрос), а не с чатом. Профиль процесса через Next.js (`--prof`): код чата (маршрут и хаб) — ~13 %
    занятого CPU, middleware — ~10 %, WebCrypto iron-session (`importKey`/`deriveBits` на каждый запрос) — ~8 %, загрузка
    компонентов и манифестов Next в каждом запросе к маршруту — ~13 %, остальное — HTTP Node и сам Next. Запас при росте
    онлайна — третий web-процесс (работает без настройки, WP-17).

## 12. Карта мира, выбор сервера, UI рейда

### 12.1 Данные карты мира
Статика тайлов (координаты, тир, имя, соседи, вид выхода) — из shared `hexLayout(layoutId)` и `worldMetaFile(layoutId)`
(`world-s1a.ts`), в сеть не передаётся.

`GET /api/world/hex?server=` — публичный, без данных пользователя; мемо в процессе 3 с, `Cache-Control: public,
s-maxage=5`, `proxy_cache` в nginx (ключ без cookie и `Authorization`). В коде (WP-7): мемо хранит только
существующие серверы и не больше 32 записей (выдуманный id не копится); `deploy/nginx/spoils.conf` — зона
`world_hex` и `location = /api/world/hex`: ключ `$host$uri$is_args$args`, наверх не уходят ни cookie, ни
`Authorization`, `Set-Cookie` не кэшируется и не отдаётся, 404 неизвестного id кэшируется те же 5 с (e2e —
`deploy/scripts/nginx-colyseus.e2e.test.mjs`).

```ts
type WorldHexDto = {
  serverId: string; layoutId: string; protocolV: number; serverTime: number;
  level: 0|1|2|3; players: number; capacity: number;
  tiles: Array<{
    k: string; open: boolean; closesAfterWipe: boolean; reopenEmpty: boolean;
    cyc: number; wipeAt: number;               // мс сервера
    entry: "open"|"closing"|"closed"|null;     // только T1
    load: 0|1|2|3|4; full: boolean;
    evac?: { left: number; max: number };      // T2: остаток платных выходов
    events: Array<{ kind: string; state: "planned"|"active"|"done"; startsAt: number; endsAt: number; left?: 0|1|2|3|4|5 }>;
    boss?: { kind: string; state: "alive"|"dead" };
  }>;
};
```

- **Часы лобби:** `skew = serverTime − Date.now()` на каждом ответе; все таймеры лобби идут по `Date.now() + skew`.
- **`load`** — корзины от `SEAT.CAP` тайла: 0 пусто / < 15 % `Quiet` / < 40 % `Active` / < 70 % `Busy` / иначе `Packed`.
  Точных чисел и чужих тегов на карте нет **[Влад]**.
- **`left`** — остаток капа ивента корзинами: `ceil(5 × (cap − minted) / cap)`. Внутри тайла HUD показывает `142/300`.
- `GET /api/world/hex/me` (`no-store`, только пока открыта карта): `{here?:{k, wipeAt, state}, party:[{nick, k|null}],
  guild: Record<k, number>}`.

### 12.2 Лобби
- Панель `world` в `LOBBY_PANELS`, клавиша `M`; карточка мира становится мини-превью с кнопкой `Open map`.
- **Глобальную карту из лобби может открыть любой** (Влад 14.10): гость, новичок до первой эвакуации, игрок без
  гильдии и без пропуска — смотреть карту, таймеры, ивенты и загрузку можно всегда, без входа в рейд. Ограничения
  касаются только выбора тайла для высадки (`Drop here`, явный выбор в PLAY), а не просмотра.
- SVG до 30 гексов (flat-top, как игровая зона тайла: сторона гекса на карте = край тайла с теми же воротами), таймеры
  раз в 1 с, цвет по тиру из `TIER_COLORS`; центр — неигровой `Camp`; края `rim` — без перехода, ворота — штрих на общей
  стороне двух гексов.
- На гексе: тир, таймер, точки загрузки, иконка ивента с таймером или полоской `left`, пин `You`, инициалы отряда, бейдж
  числа гильдийцев; ≤ 5 мин до вайпа — красная рамка (без пульса при `prefers-reduced-motion`); закрытый вход на T1
  заштрихован; `sealed` — серый.
- Лист тайла: имя, тир, вайп и следующий вайп; `Entry open · closes in 4:10`; загрузка словом; ивенты
  (`Oil pump · in 3:20` / `Oil pump · live` с полоской / `Done`); босс; соседи; выход (`2 extracts` / `Paid evac (Evac flare)` /
  `No extract`); `Drop here` только на T1.
- PLAY: по умолчанию `PLAY · Auto`; явный выбор `PLAY · Mill Creek (T1)`; участник отряда видит `Leader: Mill Creek`.
  Новичок до первой эвакуации выбора не видит.
- Снаряжение на тайле при ≤ 5 мин до вайпа: красный баннер `Your raider is on Red Mesa (T3) — wipes in 4:10. Rejoin`.
- Устаревшая оболочка (`protocolV` или хэш раскладки) — вместо PLAY `Update required`, тикет не тратится.
  В коде (WP-7, план §5 п. 245): `PROTOCOL_WORLD_DIGESTS` в `protocol.ts` привязывает к каждой `PROTOCOL_V` дайджесты
  мира (`worldMetaFile(layout).worldDigest`); `protocol.test.ts` падает, если карты сменились без поднятия
  `PROTOCOL_V`, — поэтому проверка версии в hex join (426) покрывает и хэш раскладки. Дополнительно тело join может нести
  `worldDigest`: чужой дайджест — тоже 426 до любых блокировок.

### 12.3 Рейд: переход без перезагрузки
- **`GameRenderer.switchRoom(room, map)` уже в v1:** `Application`, текстуры и атласы переиспользуются; пересобираются
  слои карты (набор `buildMap`), туман и системы. Повторное создание WebGL-контекста на каждом хопе роняет вкладку iOS
  в iframe. При окончательном уничтожении — явный `WEBGL_lose_context`.
- Синглтоны модулей (`camera`, `hud-commands`, `hud-panels`, `notice-lanes`, `world-events-marks`, `haptics`) сбрасываются;
  `hudStore` живёт; `writeLastRaidSeen` не вызывается; карточка `DEPLOYING` не показывается — вместо неё `Crossing…`.
- Запасной путь — dispose + `startBattle`, как при переподключении; безопасен, потому что щит ждёт `READY`.
- Цель на Seeker — хоп ≤ 1,5 с (замер до фиксации чисел канала и щита, WP-6).
- Новые системы `gates` (зоны, кольцо канала, подписи из `BattleState.gates`) и `wipeEscape` (стрелка); `C2S.READY`.
- Оверлей `M` получает вкладки `Tile | World` (на телефоне — тап по миникарте, цели 44 px); вкладка World — тот же
  `<HexMap>`, `/api/world/hex` опрашивается раз в 15 с только пока вкладка открыта.

### 12.4 Предупреждения о вайпе и стрелка
`T = TILE.CYCLE_MS − clockMs` по часам комнаты, пороги `TILE.WARN_AT_S`.

| Состояние | Вход | UI |
|---|---|---|
| `calm` | выше первого порога | пилюля `Wipe 23:14` |
| `warn10` | ≤ 10:00 | янтарная, тост `Wipe in 10 min`; у новичков уже стрелка |
| `warn5` | ≤ 5:00 | тост `Wipe in 5 min — reach a gate or an extract`, стрелка с расстоянием, вибрация |
| `warn3` | ≤ 3:00 | красная, баннер `Wipe in 2:59 — get out`; ворота **сюда** закрыты |
| `warn1` | ≤ 1:00 | `WIPE IN 1:00 — EVERYTHING ON YOU WILL BE LOST`, пульс краёв 1 Гц (не при reduce-motion) |
| `final` | ≤ 0:10 | отсчёт 10…1 |
| `mia` | 0 | исход `Wiped — MIA` |

**Цель стрелки** — раз в 1 с, `ETA = dist × 1,25 / RUN_SPEED`, побеждает минимальный ETA:
- ворота: данные не протухли, `st` open/warn, нет личного запрета, `destWipeS − now − ETA ≥ GATE.CLOSE_MS + 30 с`;
- эвакуация: взведена и разрешена маской, `closeAt − clockMs ≥ ETA + 15 с`;
- платная эвакуация T2: у игрока есть `evac_flare`, то же условие.

Кандидатов нет — стрелка красная, `No safe exit`, ведёт к воротам с наибольшим остатком. На T3/T4 пилюля эвакуации —
`No extract on this tile — use a gate`.

### 12.5 Выбор сервера (только лобби)
- `GET /api/world/servers` — публичный, `s-maxage=10`: `[{id, name, region, players, capacity, status:
  open|full|starting|draining|maintenance}]`. `GET /api/world/servers/me`: `{selected, pinned?:{serverId, reason:
  in_raid|party}, home?, guildmates, friends}`. `POST /api/world/server {serverId}`.
- Строка сервера: имя, регион, `412/500` с полосой, `Guild 7 · Friends 2`, статус, бейджи `Home` и `Recommended` (§5.3).
  Подсказка у `Home`: `Event resources count for points only on your guild's home server`.
- Подвал: `A new server opens when every server is 90% full.` Пинг в v1 не показываем (все серверы на одном VPS).

### 12.6 Личные лидерборды
Доски `Level`, `Kills`, `NPC` остаются; период `This map` → `Today` (`map` → `day`; пока жива старая оболочка, `period=map`
принимается как `day`). Гильдейские и сезонные доски — `GUILD_SEASON_RULES.md` §6.

## 13. Анти-абуз мира
Анти-абуз очков, аккаунтов и призов — `GUILD_SEASON_RULES.md` §8. Здесь — механики мира.

| Абуз | Защита |
|---|---|
| Забить тайл ивента своими людьми или альтами | Квота стороны `SEAT.SIDE_SHARE`, `SEAT.RIVAL_EXTRA`, ставка `GATE.KIT_CENTS`, тела без клиента не держат место (`SEAT.IDLE_SEAT_MS`) |
| Кемпинг ворот | Щит прибытия до действия, случайная точка из 16, укрытия коридора, Gate watch |
| Уход от боя через ворота | `GATE.COMBAT_LOCK_MS`, урон сбрасывает канал, инвентарь заморожен, игрок виден |
| Пинг-понг через ворота | `GATE.COOLDOWN_MS`, `GATE.MAX_ARRIVALS`, `HOP.RESERVE_PER_MIN` и пауза после отмен, паркованные индексы, `creditedTiers` (бюджет не растёт) |
| Свежий лут пересозданием комнаты | Один экземпляр на цикл, сон вместо пересоздания, `reopen_empty` после краха |
| Крах ради отката | void возвращает только снаряжение входа; находки теряются; `reopen_empty` |
| Дюп через переход | Протокол §7.6: commit — единственная точка движения, `itemsHash`, PK uid и (event_id, seq), `transit_conservation` |
| Бегство от вайпа в последний момент | `GATE.CLOSE_MS`, `GATE.LAST_START_MS`, `HOP.COMMIT_MIN_LEFT_MS`; не дошёл — MIA |
| Фарм на бесплатном ките | `ENTRY.FREE_KIT_LIMIT`, `mintClass` (§10.8), BASE бюджета только при `q ≥ 2` |
| Ферма легендарок | `legendaryToken`, `LEGENDARY_PER_SERVER_DAY` |
| Зерг на ивенте | Квота стороны в ивенте и в местах, раунды ≤ `perRoundUnits(cap)` (`OIL.PER_ROUND_DIV`) |
| Вечный `CONTESTED` бесплатными альтами | `OIL.CONTEST_MIN`: спор только от держателя уровня ≥ 5 со ставкой |
| Договорной «спор» союзников ради ×1,0 | `GUILD_SEASON_RULES.md` A-15 `SPARRING` |
| Купить исход ивента за CR | Граната на свалке ускоряет, но не завершает разбор |
| Отключение под огнём | Как сейчас: в бою тело видно и уязвимо, вне боя — укрытие на 180 с |
| Спам и травля в чате | §11.3–§11.5 |

**Реплеи:** пишутся только когда в комнате есть люди или идёт хоп; чанки на диске (`REPLAY_DIR`), в БД индекс; хранение
60 дней (решение 11.10: 60–90); закрепление (`replay_pins`) — `GUILD_SEASON_RULES.md` §8.5; тревога на 70 % дискового
бюджета; до запуска — замер объёма за сутки на стенде. Оценка по SCALING: 1,6–4,5 ГБ в сутки на полный сервер, то есть
100–270 ГБ за 60 дней — больше текущего диска (80 ГБ). **[Влад, деньги]** по замеру WP-18: отдельный том под реплеи
нужного размера или хранение короче 60 дней для незакреплённых. Аварийное правило до решения: при 85 % бюджета удаляются
самые старые **незакреплённые** реплеи, закреплённые (улики) не трогаются никогда; каждое такое удаление — алерт и строка
в `admin_audit`.
**Сделано (WP-13, 14.10, ветка `wp-13-integrity`):** game server не отправляет чанк, в котором на карте не было ни одного
человека (финальный — если вход был; шард без входов реплея не оставляет: `world/replay-upload.ts` `uploadWorthy`); хоп
добавит WP-8. Web с env `REPLAY_DIR` пишет чанк файлом `<REPLAY_DIR>/<match>/<seq>.bin` (атомарно), строка
`replay_chunks` — индекс (`data` null); без него — по-старому в базе. Хранение незакреплённых — `INTEGRITY.REPLAYS.RETENTION_DAYS`
(60, было 90); бюджет — env `REPLAY_DISK_BUDGET_GB`; тревога с `INTEGRITY.REPLAYS.DISK_ALERT`, аварийное удаление с
`INTEGRITY.REPLAYS.DISK_PURGE` — только от бюджета (`lib/integrity/replay-pins.ts`, cron `replays-retention`). Без бюджета
считается заполненность всего тома `REPLAY_DIR` — только тревога, без удаления: база, логи и образы на том же диске
держали бы его выше черты, и правило стёрло бы все незакреплённые реплеи впустую. Каждое удаление — строка `admin_audit` и
строка алерта (сообщения до ~1 800 знаков). Закрепления — `GUILD_SEASON_RULES.md` §8.11.
**Деплой (WP-17, ветка `wp-17-infra-prep`):** в compose диск включается бюджетом — `REPLAY_DIR=/data/replays` (общий том
двух web-контейнеров) задаётся только вместе с `REPLAY_DISK_BUDGET_GB`; без бюджета чанки остаются в базе. Preflight web
в production не пускает `REPLAY_DIR` без бюджета (`OPERATIONS.md` «Реплеи на диске»).

## 14. Данные, схема, API (сводка)
Миграции и их номера — `HEX_WORLD_PLAN.md`. Здесь — что появляется.

**Таблицы мира:** `world_servers`, `world_tiles`, `world_tile_open` (публичный changelog открытости), `room_heartbeats`
(unlogged), `seat_claims`, `raid_legs`, `raid_kills`, `raid_hops`, `tile_evac_uses`; колонки `raids` (`world_id`,
`tile_key`, `tile_cycle`, `layout_id`, `map_hash`, `host_path`, `reopen`, `reopen_empty`, `protocol_v`, `site_kind`),
`raid_entries` (`world_id`, `tile_key`, `leg_no`, `party_id`, `guild_id`, `free_kit`), `items` (`found_*`, `mint_class`,
`scored_at`, `clean`), `users.world_server`, `guilds.home_server_id`. **Ивенты:** `world_events`, `resource_units`,
`world_event_participants`. **Лут:** `spoils_price_samples`, `economy_param_log`. **Чат:** `chat_messages`, `chat_cursors`,
`user_blocks`, `chat_reports`, `chat_channel_settings`, `sanction_appeals`.

**Схема Colyseus** (только корневые поля, меняется **один раз** для всех 7 ивентов):
- `BattleState`: `tile` string, `gates` string, `siteKind` uint8, `evacLeft` uint8; `WorldEvent`: `kind` 3–9, `ctl` uint8,
  `prog` uint8, `minted` uint16, `cap` uint16, `holder` string, `aux` string.
- `SelfState`: `gateFlags` uint8, `gateReadyAt` uint32, `shieldUntil` uint32, `load` uint8.
- Протокол: `C2S.GATE {slot, mapHash}`, `C2S.READY`, `S2C.TRANSIT`, `CLOSE_CODES.TRANSIT = 4106`; `ev`:
  `{t:"gate", slot, deny, have?, need?, waitMs?}`, `{t:"res", def, qty}`, `{t:"res_full"}`, `{t:"res_quota"}`, строки Tile и Feed.
- JoinTicket: поля `worldId`, `tileKey`, `hopId`, `protoV` дописываются в конец; старые тикеты валидны.

**API:**

| Маршрут | Кто | Что |
|---|---|---|
| `GET /api/world/hex`, `/hex/me` | клиент | карта мира (§12.1) |
| `GET /api/world/servers`, `/servers/me`, `POST /api/world/server` | клиент | серверы (§12.5) |
| `POST /api/world/join` | клиент | `{server, tile|"auto", rejoinOnly?}` → тикет, `mapId`, `mapHash`, `protocolV` |
| `GET /api/party/where` | клиент | тайлы напарников в рейде |
| `GET /api/client-config` | клиент | `{features:{chat, territory, events:[…]}, rulesVersion, protocolV}`, `s-maxage=60` |
| `GET /api/world/assignment`, `POST /api/world/heartbeat` | хост (HMAC) | §5.4 |
| `POST /api/raids/open` | хост (HMAC) | + `worldId`, `tileKey`, `layoutId`, `mapId`, `mapHash`, `siteKind`, `reopen`, `protocolV`; ответ + `plan`, `mintMult`, `legendaryToken` |
| `POST /api/raids/hop/{reserve,commit,abort,arrive}` | хост (HMAC) | §7.6 |
| `POST /api/world/resource-mint`, `/event-summary`, `/event` | хост (HMAC) | §9 |
| `GET /api/world/events/<id>` | все | итог ивента и раскрытый сид |
| `POST /api/trader/repair` | клиент | `{itemId, requestId}` → ремонт за CR, торгуемая вещь становится bound (§10.12) |
| `GET`, `POST /api/trader/cosmetic` | клиент | каталог CR-косметики; `{id, requestId}` → покупка за CR (§10.11) |
| `POST /api/quests/equip` | клиент | надеть титул / цвет / рамку / скин / спрей / баннер (`null` — снять) |
| `GET /api/economy/changes` | все | журнал `economy_param_log` и текущие `mint_mult`, автопродажа (§10.15) |
| `GET /api/cron/spoils-price` | крон (раз в минуту) | образец цены SPOILS: пул DBC, запасной — Jupiter (§10.14) |
| `GET /api/chat/poll`, `POST /api/chat/{send,report,block,unblock,delete,appeal,settings}`, `GET /api/chat/blocks` | клиент | §11 (`settings` — `Hide my name in the world feed`) |
| `GET`, `POST /api/admin/moderation` | админ | §11.5: чтение — все админы, запись — `INTEGRITY_WRITERS` |
| `GET /api/cron/chat-retention` | крон (раз в час) | хранение §11.1, сброс очереди ленты |

`ShardOpenRequest` и `EntryRequest` — `.strict()`: **web выкатывается первым**.

Сделано в WP-7 сверх таблицы: `GET`/`POST /api/admin/world/level` (ручная правка уровня, §4.2; то же —
`apps/web/scripts/world-level.ts`), таблица `world_metrics` (метрики §7.4 и §8.6), `POST /api/world/evac` (хост, HMAC: начало платного канала T2, §8.1; `useId` канала — повтор засчитывается один раз), `GET`/`POST
/api/trader/flare` (цена и покупка `evac_flare`, §10.11), `POST /api/guild/home-server` (GS §5.6), cron
`world-event-plan` (раз в минуту: выборка заполненности, аварийное повышение, новые серверы и `draining`, протухшие брони,
затем планировщик WP-10), таблица `world_fill_samples` (выборки мира), `PROTOCOL_V` в `protocol.ts`, `kind = 'tile'` у
строк `raids` комнат гексов.

## 15. Выкатка и сборки оболочки
- **Два класса релизов.** Совместимый (хэш, схема и `protocolV` не меняются) — blue/green по тайлам: поднимаются
  `h1b..h4b`, каждый тайл на своём вайпе открывает новую комнату на green; за ≤ 46 мин переезжают все; ворота между blue и
  green работают (`deploy/scripts/bluegreen.sh release`). Ломающий (схема, хэш, протокол, раскладка) — окно
  обслуживания (`deploy/scripts/maintenance.sh`).
  - Окно хранится в `economy_params.maintenance` = `{at, bannerFrom, lobbyCloseAt, note}`; запись и отмена — в
    `admin_audit`.
  - **Читателя ключа в web пока нет** (ни в `hex-world`, ни в `main`): баннер и закрытие лобби ниже — предложение
    (`HEX_WORLD_PLAN.md` §5 п. 111, 112, ждёт Влада). По предложению web читает ключ в `lib/maintenance/window.ts` (фазы
    `announced` / `closing` / `deploying`), отдаёт его в `GET /api/maintenance`, а `POST /api/world/join` с
    `lobbyCloseAt` до `cancel` пускает только rejoin и админов; код — локальная ветка `wp-17-maintenance-web` от `main`,
    не влит. `maintenance.sh schedule` отказывает, если работающий web ключ не отдаёт (`--without-reader` — только
    объявление).

  Шаги окна (кто читает фазу в мире гексов — предложение, `HEX_WORLD_PLAN.md` §5 п. 115):
  1. за 24 ч баннер на `/play` и в оболочке (`MAINTENANCE.BANNER_BEFORE_MS`; по предложению —
     `components/maintenance-banner.tsx`) и в ленте (WP-14);
  2. за 55 мин вход из лобби закрывается (`MAINTENANCE.LOBBY_CLOSE_BEFORE_MS` = цикл тайла + `TILE.LOBBY_ENTRY_CLOSE_MS`):
     свежий вход получает 503 `maintenance`. Всем в рейде — `Maintenance in 45:00 — leave through T1`
     (`maintenanceLabel`, WP-9);
  3. ворота только в тайл кольцом ниже или T1↔T1 (`drain`, подпись ворот `Maintenance — only toward T1`, WP-8);
  4. тайлы после своего вайпа не открываются (WP-7) — за ≤ 45 мин мир пустеет. В коде: цикл, чей прогрев попадает в
     `closing`, назначение не открывает, в `deploying` — снова открывает (`lib/world/assignment.ts`); hex join отвечает
     503 `maintenance` всем, кроме админов (смоук: открытый сервер, у которого в списке статус `maintenance`, для админа
     открыт); список серверов в `closing` / `deploying` показывает `maintenance`, выбор такого сервера — отказ.
     Тесты — `hex-world.test.ts`, блок «maintenance in the hex world»;
  5. выкатка: web → хосты новой сборки на **другом** цвете (прошлый релиз остаётся в своём образе и в
     `spoils-game:previous`) → смоук под админом (лобби для остальных закрыто до `cancel`, тайлы новой сборки
     открываются) → переключение оболочки, загруженной заранее с `deploy=false` → `maintenance.sh cancel`.

  Откат до переключения оболочки — прошлые образы web и хостов. Первое окно (Steppe → гексы) откатывает
  `bluegreen.sh rollback-steppe`: `spoils-web:steppe` и `spoils-game:steppe`; миграции не откатываются (`OPERATIONS.md`).
- Миграции — только расширяющие, отдельным шагом **до** деплоя и до закрытия лобби окна, `SET lock_timeout = '2s'`
  (`deploy/scripts/migrate.sh`);
  никакого `drizzle-kit push --force` по живым `raids`, `raid_entries`, `items`: сервис `migrate` применяет только
  расширяющий diff и отказывается от разрушающего (`apps/web/scripts/db-migrate.ts`). `raids.protocol_v`: лобби и ворота отправляют
  клиента только в комнаты его версии.
- **Бюджет оболочки iDos на S1 — 3 сборки по ~21–23 МБ, нужна свободная квота ≥ 70 МБ (удаляет только Влад):**
  1. мир из гексов, ворота, карта мира, клиентский код всех 7 ивентов, чат и Territory — под флагами `client-config`;
  2. резерв на исправление;
  3. финал сезона.
- Порядок и пакеты работ — `HEX_WORLD_PLAN.md`.
