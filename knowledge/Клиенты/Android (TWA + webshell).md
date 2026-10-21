# Android / Seeker

Решение 04.10: мобилка = веб-игра в обёртке, **не** React Native (Seeker: 109 FPS, touch→frame 7 мс).

- **webshell/** — Solana Mobile `webshell` CLI (нативный WebView). Нужен, чтобы MWA-интенты `solana-wallet:` доходили до Phantom/Solflare/Seed Vault (TWA их ломает). `patch-android.sh`: landscape, без pull-to-refresh, скрытые бары, VIBRATE.
- **twa/** — Bubblewrap TWA, пакет `app.spoils.twa`, старт `/play`.
- **Сборка для Solana dApp Store = webshell** (13.10): applicationId **`gg.spoils.app`** (листинг создан с ним, менять нельзя), 0.3.0 / versionCode 3, targetSdk 37. Ключ `~/keys/spoils-dappstore.jks` (alias `spoils`), пароль только в macOS Keychain, item `spoils-dappstore-keystore`. ⚠️ Потеря ключа или пароля = обновления листинга невозможны; держать офлайн-бэкап. Команды — `webshell/README.md`, APK → `dist-mobile/spoils-0.3.0-release.apk`.
- APK раздаётся с `spoils.gg/spoils.apk` (nginx, не в git).
- Seeker-плюшки: бесплатный скин за SGT или любой SKR → [[Токены и mainnet]].

⚠️ Противоречие: корневой README говорит «webshell — основной», `webshell/README.md` — «TWA основной». См. [[Открытые вопросы]].

- **dApp Store**: ✅ **одобрено 14.10**, v0.3.0 Live, листинг Published (заявка 13.10), APK также на `spoils.gg/spoils.apk`. Обновления игры приходят с веб-деплоем сами; новый APK (versionCode+1, тот же ключ, ревью) нужен только при смене обёртки: иконка, имя, URL, разрешения, ориентация, версия webshell.

## Производительность (21.10)
Отзыв с Seeker «лагает после того, как поиграешь» → разбор клиента: `docs/perf/2026-10-21-lag.md`.
- Главное: со второго рейда рендерер мог нарисовать Степь вместо гекс-тайла (гонка с первым состоянием комнаты) → откаты позиции весь рейд; ошибка при выходе из рейда оставляла старую комнату подключённой; вся сцена Pixi перестраивалась каждый кадр. Исправлено (ветка не выкачена).
- **Battery saver** (Audio settings, `extract.power.v1`): на экранах ≥ 100 Гц рисуем 60 FPS. По умолчанию включён на Android (Seeker, webshell, TWA). `?fps=max` — выключить для замера.
- `?perf=1` — FPS / p95 кадра на экране; замер долгой сессии на стенде — `scripts/perf/long-session.mjs`.

