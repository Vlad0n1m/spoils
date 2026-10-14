# Ассеты мира из гексов — стиль и промпты

Генерация: `node scripts/gen-image.mjs --prompt "…" --out art/hex/raw/<name>.png --size 1024x1024 --quality high --ref apps/web/public/sprites/chest_legendary.png`
(OpenAI Images API, ключ `OPENAI_API_KEY` в `.env`). Кредиты кончились → не останавливаться, дописать промпт в
`art/prompts-pending.md` (путь, размер, промпт) и сгенерировать позже.

Codex CLI (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`, вход через ChatGPT) в режиме `codex exec`
встроенного `image_gen` не даёт (проверено 14.10) — только в интерактивном приложении; запасной путь Codex тот же API.

## Общий стиль (вставлять в каждый промпт)
premium mobile game look: thick black outlines, bold saturated colors, chunky toy-like proportions, soft cel shading,
3/4 top-down view, isolated object centered on a pure solid black background (для бленда `lighten` / маски), no text.
Палитра SPOILS: лайм `#CCFF00` как акцент, тёмный `#0b0f14`, ржавый красный, сталь, песок.

## Эталон
- `raw/oil-pump-icon.png` — иконка ивента «нефтекачалка» для карты мира (14.10). Промпт:
  «cartoon oil pumpjack (oil derrick pump) game icon for a top-down extraction shooter world map, style of a premium
  mobile game: thick black outlines, bold saturated colors (rust red, black, steel grey, lime green accents), chunky
  toy-like proportions, soft cel shading, 3/4 top-down view, small patch of desert sand under it, isolated object
  centered on a pure solid black background, no text»

## Нужны (заполняет агент ассетов по HW §9, §12)
- Иконки ивентов для карты мира: нефть, вода (вентили), конвой (грузовик), металлолом, электроника, банк (золото), лаборатория (сыворотка).
- Предметы-ресурсы: бочка нефти, канистра воды, ящик провизии, металлолом, электроника, слиток, сыворотка (в стиле `public/sprites`).
- Гексы-подложки карты мира по тирам T1–T4 и лагерь в центре.
- Ворота-полукруг на краю тайла (декаль на земле), двор нефтекачалки (песок, ограда, насос сверху-вниз для рендера в рейде).
