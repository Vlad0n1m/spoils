<!--
Карта кода «guild-season» — разведка 14.10.2026 по коду `main` на HEAD 7568884 (до WP-1), шаг «read:guild-season»
плана мира из гексов. Текст сохранён дословно (английский оригинал), без правок: на §5 «Gaps and abuse vectors»
ссылается критерий «Готово, когда» пакета WP-1 (`docs/HEX_WORLD_PLAN.md`, пробелы 1–5, 8, 10), а таблица WP-1
там сверяет каждый пробел с тестом. Номера строк и числа — как в коде на тот момент; что изменилось с тех пор, см.
статус WP-1 и WP-11 (движок очков v1: `lib/season/{award,board,week-close}.ts`, пробел 12 — новые источники и коды без миграции схемы журнала) в плане и `docs/GUILD_SEASON_RULES.md` §3.1. Пометки «Позже:» под пунктами — дописаны после разведки, исходный
текст не тронут.
-->

# Guilds and Season 1: code map as of 14.10 (HEAD 7568884)

## 1. Key files
| Area | Path |
|---|---|
| Shared constants | `packages/shared/src/guild.ts` (`GUILD`), `season.ts` (`SEASON`, `extractPoints`, `capPoints`, `seasonWeek`, `seasonDay`), `store.ts` (`STORE`, `STORE_PRODUCTS`), `constants.ts:233` `pickWorldShard` |
| Guild service | `apps/web/src/lib/guild/guild.ts` (membership, actions, `foundGuild`, `grantGuildCreate`, `guildmatesOnShards`), `rules.ts` (pure decisions + `ChatLimiter` + error table), `create-pay.ts` (SPOILS founding order), `chat.ts`, `name-filter.ts`, `route.ts`, `menu.ts` |
| Season | `apps/web/src/lib/season/points.ts` (award + board), `config.ts` (env), `season.ts` (DTOs, `SEASON_RULES`), `pass.ts`, `verified.ts`, `pool-balance.ts`, `seed.ts` |
| Payment rails | `apps/web/src/lib/spoils-pay/ledger.ts` (intents, `recordPayment`, `runGrant`, `seasonPool`), `rules.ts` (splits, USD→SPOILS), `grants.ts` (`GRANT_HANDLERS`), `verify.ts` (on-chain proof), `config.ts`, `admin.ts` (read-only) |
| Store / P2P | `apps/web/src/lib/store/{store,grant}.ts`, `apps/web/src/lib/p2p/{market,grant}.ts` |
| Points hook | `apps/web/src/lib/inventory/raids.ts:454` (`applyExit` → `awardSeasonPointsForExit`, live raids, registered users only). Called from `app/api/raids/exit/route.ts`, which takes an HMAC-signed report from the game server |
| Guild tag in raid | `lib/inventory/world.ts:276` `guildTagOf` at admission → game-server `net/web-api.ts:252` → `world/directory.ts:630` → `sim/match.ts:633` `Player.guild` (`schema.ts:119` `@type("string") guild`) → kill feed `sim/death.ts:113`, recap. Client `game/renderer.ts:1691` shows a green tag for a guildmate outside the party. |
| Shard preference | `lib/lobby/join.ts:260-266`: solo join only, more than one shard, `guildmatesOnShards` |
| Migrations | 028 (guild tables, chat, reports, cooldowns, party_requests), 029 (spoils_intents, payments, splits, season_pool), 030 (guild_create_orders, season_passes, season_points, season_guild_weeks), 031 (spoils_listings, `pass_unlocks.source` gets 'store') |

## 2. Exact numbers enforced in code
**GUILD:** 20 members max (leader included); $10 to found (`CREATE_USD_CENTS` 1000); name 3–24; tag `^[A-Z0-9]{2,4}$`; description ≤200; invite TTL 24 h; ≤5 open join requests per player; 12 h cooldown after leave or kick; a disbanded guild's tag is held 7 days. Chat: ≤200 chars per line, the newest 200 lines kept per guild, 1 message per 2 s and 30 per minute per player, client polls every 4 s.

**SEASON:**
- Pass $5.
- Extract: 5 points, plus 1 per 100 CR of loot, loot part capped at 25. So 5–30 points per extract, and only for exit `extract` with `onMapMs ≥ XP.MIN_ONMAP_MS` (8 min).
- Boss: 30 per kill, at most 16 counted per exit (a bug guard).
- PvP: 10 per ranked kill of a player who is in another live guild at that moment.
- Verified daily bonus: 5 per verified member per UTC day.
- Weekly cap: 2,500 per guild per UTC week (starts Monday). It covers extract, boss and PvP; the verified bonus sits outside it.
- Public board: top 100.

**Ranked PvP** (`raids.ts:589` `recordPvpKills`): victim is level ≥5 (`PVP_VICTIM_MIN_LEVEL`), victim account is ≥72 h old, at most 2 ranked kills per (killer, victim) pair in 24 h, party mates are excluded at the sim level.

**Pay rails:**
- Intent TTL 15 min, plus a 10 min grace once payment has started.
- Price = USD converted to SPOILS at the live Jupiter price, rounded up to a 1,000 SPOILS step (minimum 1,000).
- Default split 5000/5000 bps (owner/pool); the rounding remainder goes to the owner.
- P2P fee 500 bps, itself split 250/250 owner/pool; seller gets 95%.
- `MAX_SPLITS` 4.
- Pool shown to players = on-chain pool wallet balance + (owed − moved), cached 60 s. Seed: 1,000,000 SPOILS.

**Store / P2P:** store sells tiers ≤3 only; bought gear carries a trade lock of 3 raids (`lock_raids`); no daily purchase limits. P2P has `MARKET.MAX_ACTIVE_LISTINGS`, listings live 7 days, reservations get a 5 min grace.

**World (still in force):** `CYCLE_MS` 45 min, `CAPACITY` 24 per shard, `MAX_SHARDS` 4, `MAX_ENTRIES_PER_CYCLE` 4, `MIN_EXPOSURE_MS` 8 min, party ≤4.

## 3. Data flow
- **Founding:**
  1. `POST /api/guild/create` → `startGuildCreate`. It takes the user lock and advisory locks on name and tag, checks not in a guild and no cooldown, then checks name/tag are free (including the 7-day hold and live orders).
  2. It writes a `guild_create_orders` row plus an intent with reason `guild_create`.
  3. After payment, `runGrant` → `grantGuildCreate` → `foundGuild`. This purges any expired tag row; the founder becomes leader with join mode `request`.
  4. If the grant fails (e.g. the payer joined another guild meanwhile), the intent stays `paid` and is retried only by `settlePaidGuildCreates` on `GET /api/guild`.
- **Pass:** `startPassPurchase` (advisory lock per user, refuses after season end) → intent `season_pass` → `grantSeasonPass` inserts a `season_passes` row. A second paid intent throws `already_has_pass` and stays `paid` on record for a refund.
- **Points:** `applyExit`, inside its transaction:
  1. `liveGuildOf(user)` at **exit time**.
  2. `awardPoints` per source: upsert and `FOR UPDATE` the `season_guild_weeks` row, apply `capPoints`, insert `season_points` (unique on `(source, ref_id)`; ref = `entryId`, or `season:day:user` for the verified bonus), then add to `points` (capped sources) or `bonus` (uncapped).
  3. Rows over the cap are still written, with `points=0` and `raw_points` kept.
- **Board:** sum of `points + bonus` over `season_guild_weeks`, live guilds only, `rank()` by points desc, display tie-break `created_at`, then `tag`. Members' personal contribution = `sum(season_points.points)` per user in that guild, former members included.
- **Season config:** env `SPOILS_SEASON_ID` (default `s1`), `SPOILS_SEASON_END`, `SPOILS_SEASON_NAME`. There is no season start date, and no season start/end check anywhere except `seasonOpen`.

## 4. Invariants that hold
- One guild per player (`guild_members` PK `user_id`); one leader per guild (partial unique index). Every mutation takes the guild row lock `FOR UPDATE` plus user locks.
- Kick rules: the leader kicks anyone, an officer kicks plain members only. Only the leader promotes or demotes. If the leader leaves, the oldest officer takes over, else the oldest member; the last member out disbands the guild.
- Disband deletes members, invites, requests and chat. The `guilds` row keeps `disbanded_at`. `season_points` and `season_guild_weeks` have **no FK** to guilds, so they survive.
- Points are idempotent per (source, ref). The weekly cap is serialized by the guild-week row lock. `CHECK points ≥ 0 AND raw_points ≥ points`.
- Payments: a signature or iDos ref is unique; one non-duplicate payment per intent; `runGrant` uses a row lock, a status guard and a savepoint. A grant failure leaves the intent `paid` with `grant_error`.
- Account merge (`lib/account/merge.ts:285-413`) rewrites `season_points` onto the primary account and moves the pass if the primary has none.
- Anti-abuse in text: profanity root list (EN, RU-latin, RU-cyrillic, leetspeak normalised); tag blocklist; chat words masked; names and tags refused. The `socialLimiter` token bucket applies to guild action POSTs; chat has its own `ChatLimiter`. Both limiters are **in process memory**.

## 5. Gaps and abuse vectors in the current code
1. **The cap saturates the board.** 2,500 / 30 ≈ 84 max-value extracts a week, about 4 per member for a guild of 20. Active guilds all hit the cap, so ranking among them comes down to the uncapped **verified bonus**: number of passes × days played. That makes the top-3 effectively bought with passes.
2. **The verified daily bonus fires on any exit** (`dead`, `mia`, `timeout`) of any length, including a free-kit raid. "Played a raid" is effectively "entered once".
3. **PvP points have no per-killer daily cap.** `XP.PVP_DAILY_MAX` (10) limits only XP; season PvP takes all `rankedVictims`. A feeder guild of level-5 alts gives 20×20×2 = 800 ranked kills a day, so the weekly cap can be filled in hours. Free-kit victims lose nothing.
4. **Loot points can be relayed between players.** `foundGearCr` counts any extracted unique that is not in your own loadout (`raids.ts:309`), so guildmates or alts can drop and pick up the same high-value item each raid to max the +25. Whether store-locked gear can be dropped in raid: not checked.
5. **Boss points count even if the killer dies**; there is no extract check for boss or PvP. Credit goes to the last hit only (`sim/death.ts:58`).
6. **The cap makes personal contribution first-come.** Once the guild hits the cap, later members' raids are credited 0, which distorts any prize split by contribution.
7. **No prize or payout logic in code.** There is no minimum tenure, no "member at season end" rule, no minimum raids or level, and no tie handling for the top 3. Contribution of non-verified or departed members, and its effect on the denominator, is undefined. A pass bought on the last day makes a player eligible for contribution earned all season. A leader can kick members or **disband**, which removes the guild from the board (`disbanded_at is null` filter) because the rows have no FK.
8. **Guild changes during a raid.** Points go to the guild at exit time, while the tag is a snapshot at admission. A guildless player can join a guild mid-raid and credit it.
9. **The shard preference packs guildmates onto one shard** (soft, after capacity). Guildmates outside the party are not allies, but this helps soft-teaming. It becomes meaningless once players choose the server in the lobby.
10. **`retryGrants` has no caller** (no cron or admin route). A paid store, p2p or pass intent with `grant_error` waits for a manual fix; only guild_create self-retries.
11. **No global chat exists.** Guild chat is HTTP polling Postgres every 4 s per open tab, lobby only, with a per-process limiter. At ~500 players per server this needs a push transport (a Colyseus lobby room or SSE). Whether the web runs more than one process, which would weaken the in-memory limiters: **unknown**.
12. **Adding a points source is a migration.** `season_points_source CHECK` lists exactly 4 sources, alongside the `SeasonPointSource` union, `cappedSource`, `SEASON_RULES`, the DTO and the UI.
13. **No guild base, storage, resources, contracts, weekly prize or territory** in code. These are only in `knowledge/` and `docs/GUILDS.md` layers 2–4.
    > Позже: база гильдии, её склад, паёк, общий склад, рекруты, история членства и отложенные кики/роспуск — WP-12
    > (`lib/guild/{base,ration,storage,members,holders}.ts`, миграция 038, `GUILD_SEASON_RULES.md` §5.9; ветка
    > `wp-12-guild-base`). Ресурсы и донат — WP-10, призы — WP-16; контракты, недельный приз и территория — по-прежнему нет.

## 6. Risks for the hex world (tiles as separate rooms)
- **The entry model is one room per entry.** `raid_entries` (match_id), `raid_exits` and the exit report are all per match. `onMapMs = report.atMs − enteredAtMs` per room drives the 8-min extract rule (XP and points) and `lockRaidsDelta`. With tile transitions, either one entry has to be carried across rooms (time on map accumulated, inventory handed off) or per-tile entries would break the 8-min rule and the `entryId` refs. Extraction only on T1 means a T3 haul is always valued on the final T1 exit, which is fine only if `foundGearCr` and `haulCr` survive the handoff.
- **The global cycle grid is baked in.** `worldCycleAt`, `cycle_id` on raids, entries and pvp_kills, `MAX_ENTRIES_PER_CYCLE`, and the `map` leaderboard period (`lib/world/leaderboards.ts`) all assume one 45-min grid. Staggered per-tile wipes break them.
    > Позже (WP-15, 15.10): период досок `map` заменён на `day` (сутки UTC, `lbPeriod`; `period=map` читается как `day`);
    > доска гильдий v1 и личная доска `Season` — `components/season/guild-board.tsx`, `lib/season/players.ts` (GS §6.9).
- **Ranked PvP relies on `pvp_kills` per entry and match.** Cross-tile kills are fine only if reports carry victims per room.
- **The tag must ride every admission.** It comes from `EntryResponse.guild` at each room admission.
- **Points policy for tiers is open.** Any tier weighting (T3/T4 loot, events) or a new "donate" source needs a decision on whether it counts against the weekly cap. Donation points must come only from resources the member extracted personally (`knowledge` rule), so resources need provenance, e.g. an `origin` field and `item_events`.
- **iDos shell rebuild.** Map or schema changes need a new shell build within the ~250 MB build quota.

## 7. Extension points
- `awardPoints(tx, {source, refId, raw, …})` is generic; new sources only need the union, cap flag and CHECK migration.
- `GRANT_HANDLERS` lets a new SPOILS spend plug in by reason prefix.
- `Membership.joinedAt` is available for tenure gates (ration ≥24 h, prize ≥14 d).
- `season_points.raw_points` already records what was lost to the cap.
- `verifiedSql` / `hasPass` cover prize eligibility.
- `guildmatesOnShards` / `pickWorldShard` would be replaced by server selection in the lobby.
- `Player.guild` schema field and `GUILD_TAG_RE` validation on the game server.
