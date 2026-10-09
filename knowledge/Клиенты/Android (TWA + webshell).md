# Android / Seeker

Решение 04.10: мобилка = веб-игра в обёртке, **не** React Native (Seeker: 109 FPS, touch→frame 7 мс).

- **webshell/** — Solana Mobile `webshell` CLI (нативный WebView). Нужен, чтобы MWA-интенты `solana-wallet:` доходили до Phantom/Solflare/Seed Vault (TWA их ломает). `patch-android.sh`: landscape, без pull-to-refresh, скрытые бары, VIBRATE.
- **twa/** — Bubblewrap TWA, пакет `app.spoils.twa`, старт `/play`.
- APK раздаётся с `spoils.gg/spoils.apk` (nginx, не в git).
- Seeker-плюшки: бесплатный скин за SGT или любой SKR → [[Токены и mainnet]].

⚠️ Противоречие: корневой README говорит «webshell — основной», `webshell/README.md` — «TWA основной». См. [[Открытые вопросы]].
