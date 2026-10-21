# Android / Seeker

Решение 04.10: мобилка = веб-игра в обёртке, **не** React Native (Seeker: 109 FPS, touch→frame 7 мс).

- **webshell/** — Solana Mobile `webshell` CLI (нативный WebView). Нужен, чтобы MWA-интенты `solana-wallet:` доходили до Phantom/Solflare/Seed Vault (TWA их ломает). `patch-android.sh`: landscape, без pull-to-refresh, скрытые бары, VIBRATE.
- **twa/** — Bubblewrap TWA, пакет `app.spoils.twa`, старт `/play`.
- **Сборка для Solana dApp Store = webshell** (13.10): applicationId **`gg.spoils.app`** (листинг создан с ним, менять нельзя), targetSdk 37. Ключ `~/keys/spoils-dappstore.jks` (alias `spoils`), пароль только в macOS Keychain, item `spoils-dappstore-keystore`. ⚠️ Потеря ключа или пароля = обновления листинга невозможны; держать офлайн-бэкап. Команды — `webshell/README.md`.
- APK раздаётся с `spoils.gg/spoils.apk` (nginx, не в git).
- Seeker-плюшки: бесплатный скин за SGT или любой SKR → [[Токены и mainnet]].

⚠️ Противоречие: корневой README говорит «webshell — основной», `webshell/README.md` — «TWA основной». См. [[Открытые вопросы]].

## Версии в dApp Store

| Версия | versionCode | Статус | Что |
|---|---|---|---|
| 0.3.0 | 3 | ✅ Live с 14.10 (заявка 13.10) | первая публикация |
| 0.4.0 | 4 | 🟡 собрана 21.10, **не отправлена** | только номер версии; вход кошельком — на стороне веба |

APK 0.4.0: `dist-mobile/spoils-0.4.0-release.apk` (2,3 МБ, подписан тем же ключом, SHA-256 сертификата `4a2cdd28…3f31` — как у 0.3.0). Обновления игры приходят с веб-деплоем сами; новый APK (versionCode+1, тот же ключ, ревью) нужен только при смене обёртки: иконка, имя, URL, разрешения, ориентация, версия webshell.

### Что сделать Владу, чтобы опубликовать 0.4.0
1. Выкатить веб с входом кошельком (миграция 043 до веба) — без этого новая версия ничего нового не покажет.
2. Проверить APK на Seeker: `adb install -r dist-mobile/spoils-0.4.0-release.apk` (ставится поверх 0.3.0 — тот же ключ и id) → Connect Seeker wallet → Seed Vault → вход.
3. Publisher Portal Solana Mobile (тот же аккаунт, что для 0.3.0; инструкция — docs.solanamobile.com/dapp-store) → приложение SPOILS → новая версия → загрузить APK, release notes (EN: «Sign in and sign up with your Seeker wallet (Seed Vault). Email stays as an option.»), отправить на ревью.
4. После одобрения — положить тот же файл на `spoils.gg/spoils.apk` (`docs/OPERATIONS.md` → «Android APK download»).

## Вход на Seeker (21.10)

Решение Влада 21.10 ([[Решения Влада]]): Seeker-игроки входят и регистрируются **кошельком** (Seed Vault через Mobile Wallet Adapter, Sign-In With Solana), без iDos.

- В APK / на Seeker главная кнопка — **«Connect Seeker wallet»**: один тап → Seed Vault → подпись (не транзакция) → вход; новый кошелёк = новый аккаунт, сразу окно выбора ника. Email — вторым вариантом («Or use email»), гость — тоже. Блок «код из iDos» в APK скрыт.
- Как веб понимает, что он в APK: `apps/web/src/lib/app-client.ts` — UA webshell `Solana Mobile Web Shell`, модель Seeker/Saga в UA или в cookie-подсказке `sp_pf`, display-mode TWA. Те же признаки, что у аналитики платформ.
- На spoils.gg в браузере — «Sign in with wallet» рядом с email (Phantom, Solflare, Backpack). Внутри iDos — без изменений, вход через iDos.
- Сервер: `/api/auth/wallet/nonce` → `/api/auth/wallet` (+ `/api/auth/wallet/nickname`), таблица `wallet_login_nonces`, колонка `users.nickname_pick_until` (миграция 043). Один кошелёк = один аккаунт; аккаунт кошелька не может отвязать кошелёк, пока не добавит email. Подробно — `docs/OPERATIONS.md` → «Вход: email, кошелёк Solana (SIWS), iDos».
- Seeker-перк (SGT/SKR) проверяется сразу после входа: кошелёк уже привязан к аккаунту.
- Скриншоты: `docs/screens/wallet-login/`.

## Производительность (21.10)
Отзыв с Seeker «лагает после того, как поиграешь» → разбор клиента: `docs/perf/2026-10-21-lag.md`.
- Главное: со второго рейда рендерер мог нарисовать Степь вместо гекс-тайла (гонка с первым состоянием комнаты) → откаты позиции весь рейд; ошибка при выходе из рейда оставляла старую комнату подключённой; вся сцена Pixi перестраивалась каждый кадр. Исправлено (ветка не выкачена).
- **Battery saver** (Audio settings, `extract.power.v1`): на экранах ≥ 100 Гц рисуем 60 FPS. По умолчанию включён на Android (Seeker, webshell, TWA). `?fps=max` — выключить для замера.
- `?perf=1` — FPS / p95 кадра на экране; замер долгой сессии на стенде — `scripts/perf/long-session.mjs`.

### Слабые ПК (21.10, все клиенты, не только Android)
Жалоба: старый моноблок на Core 2 Duo «жутко лагает» — Chrome рисует WebGL без видеокарты (SwiftShader, процессором).
- Настройка **Graphics: Auto / High / Low** в том же окне, что Battery saver (`extract.gfx.v1`, `game/gfx-quality.ts`). Low: разрешение 1 (без GPU — 0,75), без сглаживания, туман-RT 1/3 экрана, без декоративных частиц (пыльца, светлячки, птицы), меньше капель дождя. Видимость (туман войны, линия взгляда, погодный туман, ночь) одинакова на High и Low. Сглаживание меняется со следующего рейда, остальное сразу.
- Auto: старт High; p95 кадра > 25 мс 10 с подряд в рейде → Low навсегда на устройстве + тост. Рендерер SwiftShader / Microsoft Basic Render Driver / llvmpipe → сразу Low и карточка «браузер рисует без видеокарты» с инструкцией (Chrome → Settings → System → Use graphics acceleration; драйверы).
- Замеры и цифры: `docs/perf/2026-10-21-lag.md` → «Слабые ПК»; стенд — `scripts/perf/weak-pc.mjs`.

