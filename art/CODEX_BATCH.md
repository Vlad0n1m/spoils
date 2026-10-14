# Догенерировать ассеты в приложении Codex (через подписку ChatGPT)

> **15.10: не нужно.** Кредиты API пополнены, вся очередь сгенерирована через `scripts/gen-image.mjs` (см. `art/hex/MANIFEST.md`).

Почему так: встроенный `image_gen` Codex работает только в живой сессии приложения. Из `codex exec` и своего app-server
он модели не выдаётся (проверено 14.10, см. память `image-gen-codex`). API-ключ проекта упёрся в кредиты.

## Что сделать (2 минуты)
1. Открой приложение Codex (ChatGPT → Codex), новый тред, папка проекта:
   `/Users/vlad/Projects/idosgamessol/.claude/worktrees/wp-art`
2. Вставь сообщение ниже целиком и отправь. Codex сам сделает все картинки по очереди и разложит файлы.
3. Напиши мне «готово» — я посмотрю превью, перегенерирую неудачные и подключу в игру.

## Сообщение для Codex (копировать отсюда)

```
Use your built-in image_gen tool (NOT the API/CLI fallback, no OPENAI_API_KEY) to generate every image listed in
art/prompts-pending.md in this folder, one image_gen call per entry, in the listed order.

For each entry:
- Use the entry's "промпт" text as the prompt verbatim. Attach the entry's reference images (рефы) as image inputs
  so the style matches: thick black outlines, bold saturated colors, chunky toy-like proportions, cel shading.
- Square image. Background: if image_gen supports transparency, ask for a transparent background; otherwise keep the
  pure solid black background from the prompt.
- Copy the generated file from $CODEX_HOME/generated_images/... to the entry's "путь" (art/hex/raw/<name>.png),
  overwriting if it exists.
- Make a preview: sips -s format jpeg -s formatOptions 75 -Z 256 art/hex/raw/<name>.png --out art/hex/preview/<name>.jpg
- Look at the preview. If it clearly breaks the style (no black outlines, text or letters in the image, wrong view,
  photo-realistic), regenerate once.
- In art/hex/MANIFEST.md set the entry's status to "ok (codex app)" or "regenerated (codex app)"; note transparency.

Do not edit any game code. When all entries are done, delete the finished entries from art/prompts-pending.md,
then run: git add art && git commit -m "Art: hex world assets generated in the Codex app" (do not push).
Finally list the files you created.
```

## Очередь (27): см. `art/prompts-pending.md`
Ивенты: event-scrap, event-electronics, event-gold, event-serum, event-boss · ресурсы: res-water, res-supply,
res-scrap, res-electronics, res-gold, res-serum, item-evac-flare, key-t2, key-t3, key-t4, перегенерация res-oil-barrel ·
гексы: hex-t1…hex-t4, hex-camp · рейд: gate-decal, yard-oil, prop-pumpjack-top · база: base-l1, base-l3, base-l5, base-l8.
