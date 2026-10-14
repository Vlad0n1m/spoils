// Economy population simulation, loot v2 (docs/HEX_WORLD.md §10, HEX_WORLD_PLAN WP-3 / WP-18): N players over
// D days on the Steppe — one always-live map a cycle (WORLD.CYCLE_MS), each map living WORLD.MAP_MS, entry
// closing WORLD.ENTRY_CLOSE_MS before its wipe — fed by the loot-yield harness (apps/game-server/src/sim/econ/
// loot-yield.bench.ts) JSON outputs: single-human raid records (sampled per entry by strategy:kit) and, when
// present, the world harness (`--world` runs, yield-world*.json) for the junk stock, the share of budget mints
// that get extracted and how the gear on dead humans ends.
//
//   pnpm --filter @extract/shared build      # the sim imports the real rules from packages/shared/dist
//   T=apps/game-server/node_modules/.bin/tsx; B=apps/game-server/src/sim/econ/loot-yield.bench.ts; O=/tmp/extract-econ
//   for s in rat poi full; do for k in starter free hunter; do $T $B --strategy $s --kit $k --seeds 20 --tag $k --out $O; done; done
//   for b in foreman commander warden; do for k in starter hunter free; do $T $B --strategy boss --boss-target $b --kit $k --seeds 15 --tag $b-$k --out $O; done; done
//   $T $B --humans 6 --seeds 10 --tag pvp --out $O            # PvP calibration (multi-human lobbies)
//   $T $B --world --cycles 4 --users 36 --tag v2 --out $O     # world harness: junk stock, mint capture, corpse fates
//   node scripts/econ/econ-sim.mjs --data $O [--world FILE|DIR] [--scenario base|lowdau|highdau|altfarm|afkbot|tagtour|cheaprisk|crash|noexpiry|all]
//        [--days 90] [--seed 7] [--json out.json] [--csv DIR] [--pvp-source harness|design]
//        [--set '{"STEPPE_BUDGET.CAP":30}']   (lever study: dotted paths into the shared exports)
//        [--map-stock CR] [--corpse-loot P] [--place-capture P] [--boss-mult M] [--mia 0.03] [--xp-aware [P]] [--no-expiry]
//        [--peak-mult M] [--night-mult M] [--no-regulator] [--mint-mult M] [--free-kit-autosell M] [--pvp-loot L]
//        [--spender-share P] [--spend-max CENTS] [--store-p P] [--raider-share P] [--repair-p P] [--list-p P] [--buy-p P]
//        [--alt-day D] [--alt-n N] [--dump-players FILE] [--noise-floor] [--strict-bench]
//   --seed 7,11 runs every scenario once per seed and ends with a summary table (scenario × seed).
//   --noise-floor adds, per run, the same run with mint_mult frozen at its mean: the 7-day in-band share a perfect
//   multiplier would reach (the window's sampling noise). A bench thinner than the header's warns (BENCH_MIN).
//
// Every yield-*.json in --data with `records` is read; records are bucketed by strategy:kit (boss hunters also
// by target). PvE buckets use single-human records only (lobby.humans === 1); multi-human lobby records only
// calibrate PvP. A missing bucket falls back (kit → starter → any kit; full → poi) with a warning.
//
// Loot v2 model (the shared rules come from packages/shared/dist, so the sim cannot drift):
// - time: CYCLES_PER_DAY maps a day; entry 0:20–ENTRY close (35 % in the first 5 minutes), the wipe at MAP_MS.
//   Daily sessions per player = Poisson(rate), each to a cycle by an hour-of-day profile (× 2.5 at 19–23 UTC,
//   × 0.4 at 03–09); ≤ WORLD.CAPACITY humans on the map, re-entry 40 % after a death, 20 % after an extract;
// - per entry a single-human record of its strategy:kit is sampled; the map's junk stock shrinks as the cycle
//   goes (the late-joiner curve: an entry takes its record's junk × the stock left);
// - kit: the best gear the player owns (weapon, armor, backpack; Worn and bound gear too). A spender may buy gear in the SPOILS
//   store (--store-p, once a day while they hold no tradable stake): the Raider kit (bound) or a tradable starter
//   set at store prices (STORE.LOCK_RAIDS lock); otherwise the free kit. The CR traders sell no gear (loot v2);
// - the room's tradable budget (HW §10.5): an entry alive BUDGET.CREDIT_AFTER_MS on the map is credited once (one entry =
//   one session; a re-entry after a death or an extract is a new session) at its stake (stakeCentsOf of the equipped
//   unbound gear, against STAKE.FULL[STEPPE_BUDGET.TIER]);
//   B = budgetSlots(steppeBudgetParams(), credits, mint_mult, MAP_MS) (q rule, taper, CAP). Mints are placed
//   BUDGET.PLACE_AFTER_MS after each credit from what is free, rolled by the real rollMint over the placement
//   weights of the map's containers (a still-locked room is no target) and priced by fitSlots; the event boss's
//   bag (rollBossBag) is paid from what is free when it dies. A placed mint is extracted with the world
//   harness's capture × the human-minutes left on the map after it, by an extractor picked by overlap; the rest is
//   never created. Its class is the extractor's stake (mintClassFor); a Worn one and the 41st tradable find of the
//   player's UTC day (BUDGET.DAILY_TRADABLE_SOFT_CAP) arrive bound. Worn field finds (LOOT_SOURCES.FIELD_FINDS) per
//   container opened, always bound;
// - death: every non-FREE unique breaks with BREAK_CHANCE_ON_DEATH (destroyed); the rest stays in the body: the PvP
//   killer, else another human (--corpse-loot), else it expires (destroyed). MIA: everything carried is destroyed.
//   Extract: an armor loses 10–45 points, a weapon that fired ITEM_SINKS.WEAPON_WEAR_PER_RAID; at 0 destroyed. A
//   worn-down weapon or armor may be repaired for CR (repairQuote, --repair-p): it becomes bound;
// - the regulator (HW §10.15): M = RV of the budget mints extracted, D = RV of the tradable items destroyed, over
//   REGULATOR.WINDOW_DAYS; mint_mult = regulatorStep(mint_mult, M, D, destroyed count) once a day;
// - CR: faucet = junk autosell (basic gear × FREE_KIT.AUTOSELL_MULT) + dog tags; sinks = consumables, repairs, CR
//   cosmetics (crCosmetics); daily autosell regulator nextAutosellMult on the veterans' median;
// - the P2P market in SPOILS (money in USD cents at store prices): spare tradable gear (durability ≥
//   ITEM_SINKS.LIST_MIN_DUR, lock spent) is listed at its RV × durability × the price index; spenders buy upgrades;
//   MARKET.FEE_BPS fee. The game pays nobody: money only moves buyer → seller (−fee) and buyer → store;
// - XP per exit with the real xpForExit (daily grind, first extract of the day, ranked PvP) → levels.
// Scenarios: base, lowdau (150 DAU), highdau (3 000), altfarm (300 free-kit alts churning 4 entries a session
// from day 10: their finds are Worn), afkbot (5 % of entries idle to the wipe), tagtour (10 % free-kit late
// entries that only collect tags), cheaprisk (300 alts with one common 50 % unique: below STAKE.TRADABLE_MIN),
// crash (arrivals drop at day 30), noexpiry (bodies stay to the wipe), specmix (the population §10.13 assumes: every
// player keeps a tradable store kit, so credited s is near §10.5's 0.6 — the check of the per-hour targets).
// KPIs per hour: of all entries and of staked entries (s ≥ STAKE.TRADABLE_MIN; §10.13 is written for a player with the kit),
// and §10.13's chain factor by factor (the "§10.13 factors" table: found tradable $/h, the share carried out, minutes per
// staked entry, staked deaths per hour, the kit at risk, the share of a dead kit destroyed) — WP-18's calibration inputs.

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync, statSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const shared = await import(resolve(here, "../../packages/shared/dist/index.js"));
const {
  BOSSES, BOSS_KINDS, CONSUMABLES_CR, MARKET, FREE_KIT, WORLD, XP, DOG_TAG, STORE, BUDGET, STAKE, ITEM_SINKS, REGULATOR,
  INCOME_TARGETS, LOOT_SOURCES, MINT_TABLES, STEPPE_BUDGET, BREAK_CHANCE_ON_DEATH,
  xpForExit, nextAutosellMult, levelForXp, dogTagCr, bossEventOf, generateMap, lockOfContainer, lockedRooms, itemDef, pickWeighted,
  steppeBudgetParams, budgetSlots, stakeCentsOf, stakeShare, mintClassFor, rollMint, mintTableTier, fitSlots, slotPrice,
  rvCents, rollBossBag, regulatorStep, repairQuote, crCosmetics, storeProduct,
} = shared;

// ---------------------------------------------------------------- CLI
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const flag = (n) => argv.includes(`--${n}`);
for (const gone of ["k", "kit-daily-max", "kit-buy-p", "kit-rebuy-p", "sim-per-minor", "no-kits", "no-bound-shop", "cr-kit", "no-primary", "prim-day", "prim-target", "prim-fixed", "prim-mult"]) {
  if (flag(gone)) console.warn(`[econ-sim] --${gone} is gone with loot v2 (no pool, no SOL kit, no CR gear, no primary sales); ignored`);
}
// --set: lever study, dotted paths into the shared exports (mutable objects; the real rules read them).
const SET = arg("set") ? JSON.parse(arg("set")) : null;
if (SET) for (const [path, value] of Object.entries(SET)) {
  const parts = path.split(".");
  let o = shared[parts[0]];
  for (const k of parts.slice(1, -1)) o = o?.[k];
  if (!o || typeof o !== "object") throw new Error(`--set path not found: ${path}`);
  o[parts.at(-1)] = value;
}
const DATA = resolve(arg("data", join(tmpdir(), "extract-econ")));
const DAYS = Number(arg("days", 90));
/** --seed 7 or --seed 7,11,13: each scenario runs once per seed; several seeds print a summary over them. */
const SEEDS = String(arg("seed", "7")).split(",").map(Number).filter(Number.isFinite);
let SEED = SEEDS[0] ?? 7;
// --xp-aware [P]: share P of players who never extract before XP.MIN_ONMAP_MS (they wait for the extract XP).
const XP_AWARE = flag("xp-aware") ? (Number.isFinite(Number(arg("xp-aware"))) ? Number(arg("xp-aware")) : 1) : 0;
const OPTS = { regulator: !flag("no-regulator"), expiry: !flag("no-expiry"), xpAware: XP_AWARE };
const MINT_MULT0 = Number(arg("mint-mult", 1));
const FREE_KIT_AUTOSELL = Number(arg("free-kit-autosell", FREE_KIT.AUTOSELL_MULT ?? 1));
/** Money (SPOILS, counted in USD cents at the store's prices): share of players who spend, and how much at most. */
const SPENDER_SHARE = Number(arg("spender-share", 0.3));
const SPEND_MAX = Number(arg("spend-max", 2000));
/** A weaponless spender buys store gear with STORE_P; RAIDER_SHARE of those take the bound Raider kit. */
const STORE_P = Number(arg("store-p", 0.5));
const RAIDER_SHARE = Number(arg("raider-share", 0.5));
/** After an extract: a weapon below REPAIR_BELOW % or an armor below it is repaired with REPAIR_P when CR allow. */
const REPAIR_P = Number(arg("repair-p", 0.3));
const REPAIR_BELOW = 40;
/** CR cosmetics: a player with ≥ COSMETIC_RESERVE CR beyond the price buys one with COSMETIC_P a day. */
const COSMETIC_P = Number(arg("cosmetic-p", 0.03));
const COSMETIC_RESERVE = 1500;
const PVP_LOOT_HAUL = Number(arg("pvp-loot", 0.5));
const MARKET_LIST_P = Number(arg("list-p", 0.3));
const MARKET_BUY_P = Number(arg("buy-p", 0.25));
const SENS = { junk: Number(arg("junk-mult", 1)), found: Number(arg("found-mult", 1)), rate: Number(arg("rate-mult", 1)), lambda: Number(arg("lambda-mult", 1)) };
const MIA_RATE = Number(arg("mia", 0.03));
const PEAK = 2.5 * Number(arg("peak-mult", 1));
const NIGHT = 0.4 * Number(arg("night-mult", 1));
const PVP_SOURCE = arg("pvp-source", "harness");
/** PvP layer (design v5 CONFIG I). λ = encounters per entry with 23 other humans on the map. */
const PVP = {
  LAMBDA_FULL_LOBBY: { rat: 0.4, poi: 1.2, t34: 2.0, boss: 2.0, full: 1.6, alt: 0.4 },
  POWER: { free: 0, starter: 1, hunter: 2 },
  SKILL_SD: 0.8, K: 1.2, LOOT_IF_EXTRACT: Number(arg("loot-if-extract", 0.7)), FIGHT_CONS_CR: Number(arg("fight-cons", 80)),
};
const MIN = 60_000;
const TIER = STEPPE_BUDGET.TIER;
const CYCLE_MIN = WORLD.CYCLE_MS / MIN;
const WIPE_MIN = WORLD.MAP_MS / MIN;
const OPEN_MIN = 1 / 3;
const CLOSE_MIN = (WORLD.MAP_MS - WORLD.ENTRY_CLOSE_MS) / MIN;
const ARM_MIN = WORLD.EXTRACT_ARM_MS / MIN;
const CORPSE_MIN = (WORLD.CORPSE_EXPIRE_MS ?? 900_000) / MIN;
const CREDIT_MIN = BUDGET.CREDIT_AFTER_MS / MIN;
const PLACE_MIN = BUDGET.PLACE_AFTER_MS / MIN;
const CYCLES_PER_DAY = Math.round(86_400_000 / WORLD.CYCLE_MS);
const BREAK = BREAK_CHANCE_ON_DEATH;
const PARAMS = steppeBudgetParams();

// ---------------------------------------------------------------- harness data (single-human records)
const files = existsSync(DATA) ? readdirSync(DATA).filter((f) => /^yield-.*\.json$/.test(f)) : [];
if (!files.length) throw new Error(`no harness outputs (yield-*.json) in ${DATA} — run loot-yield.bench.ts first (see the header)`);
const PVE = new Map();
const LOBBY = [];
const worldFiles = [];
let legacy = 0;
for (const f of files) {
  const j = JSON.parse(readFileSync(join(DATA, f), "utf8"));
  if (j.mode === "world") { worldFiles.push(j); continue; }
  for (const r of j.records ?? []) {
    if (!r.lobby) { legacy++; continue; }
    if (r.lobby.humans > 1) { LOBBY.push(r); continue; }
    if (r.kit === "pistol") continue; // the SOL kit's loadout (gone with loot v2)
    const keys = [`${r.strategy}:${r.kit}`];
    if (r.strategy === "boss" && r.hunt?.kind) keys.push(`boss:${r.hunt.kind}:${r.kit}`);
    for (const k of keys) { if (!PVE.has(k)) PVE.set(k, []); PVE.get(k).push(r); }
  }
}
if (legacy) console.warn(`[econ-sim] skipped ${legacy} pre-v5 records (no lobby field)`);
const WORLD_ARG = arg("world");
if (WORLD_ARG) {
  const p = resolve(WORLD_ARG);
  const list = statSync(p).isDirectory() ? readdirSync(p).filter((f) => /^yield-world.*\.json$/.test(f)).map((f) => join(p, f)) : [p];
  for (const f of list) worldFiles.push(JSON.parse(readFileSync(f, "utf8")));
}
const warned = new Set();
function bucket(strategy, kit, target = null) {
  const tries = [];
  const strategies = strategy === "full" ? ["full", "poi"] : [strategy];
  for (const s of strategies) for (const k of [kit, "starter", "free", "hunter"]) { if (target) tries.push(`boss:${target}:${k}`); tries.push(`${s}:${k}`); }
  for (const t of tries) {
    const rs = PVE.get(t);
    if (rs?.length) {
      const want = target ? `boss:${target}:${kit}` : `${strategy}:${kit}`;
      if (t !== want && !warned.has(want)) { warned.add(want); console.warn(`[econ-sim] no records for ${want}; using ${t}`); }
      return rs;
    }
  }
  throw new Error(`[econ-sim] no harness records for ${strategy}:${kit}${target ? ` (target ${target})` : ""}; have: ${[...PVE.keys()].join(", ")}`);
}
/** Boss-hunt records of a target, stratified by whether that boss spawned in the record. */
function bossRecords(kind, kit, spawned) {
  const all = bucket("boss", kit, kind);
  const s = all.filter((r) => r.bosses.some((b) => b.kind === kind) === spawned);
  return s.length ? s : all;
}
/** Per-attempt kill rate of a boss kind by kit: share of its hunt records (boss spawned) where the hunter killed it. */
function bossBand(kind, kit) {
  const rs = bossRecords(kind, kit, true);
  return rs.filter((r) => r.bosses.some((b) => b.kind === kind && b.fate === "human")).length / Math.max(1, rs.length);
}
const TYPES = ["rat", "poi", "boss", "full", "alt"];
const STRAT_OF = { rat: "rat", poi: "poi", boss: "boss", full: "full", alt: "full" };
/** Harness PvP calibration: per strategy, deaths by humans and PvP kills per raid, scaled to a full map. */
function pvpCalibration() {
  const by = {};
  for (const r of LOBBY) {
    const o = (by[r.strategy] ??= { raids: 0, deaths: 0, kills: 0, scale: 0 });
    o.raids++; o.deaths += r.pvp.died ? 1 : 0; o.kills += r.pvp.kills; o.scale += (r.lobby.humans - 1) / 23;
  }
  for (const o of Object.values(by)) o.lambdaFull = o.scale > 0 ? +((o.deaths + o.kills) / o.scale).toFixed(3) : 0;
  return by;
}
const PVP_CAL = pvpCalibration();
if (PVP_SOURCE === "harness") {
  const DESIGN = { ...PVP.LAMBDA_FULL_LOBBY };
  if (PVP_CAL.poi?.raids >= 10) PVP.LAMBDA_FULL_LOBBY.t34 = +(PVP_CAL.poi.lambdaFull * DESIGN.t34 / DESIGN.poi).toFixed(3);
  for (const t of TYPES) {
    const c = PVP_CAL[STRAT_OF[t]] ?? (t === "alt" ? PVP_CAL.rat : null);
    if (c && c.raids >= 10) PVP.LAMBDA_FULL_LOBBY[t] = c.lambdaFull;
  }
}

// ---------------------------------------------------------------- world harness calibration
/**
 * From yield-world*.json (world harness): the map's junk stock per shard-cycle (junk extracted), the share of the
 * room's budget mints any human extracted (loot v2: shards[].mint.fate.extracted / minted), and how the surviving
 * uniques on dead humans ended (looted by another human vs expired / left). Absent → defaults (stated in the report).
 */
function worldCalibration() {
  const cal = { src: "default", shards: 0, stock: 26_000, placeCapture: 0.5, corpseLoot: 0.6, harness: null };
  const shards = worldFiles.flatMap((j) => j.shards ?? []);
  const entries = worldFiles.flatMap((j) => j.entries ?? []);
  if (!shards.length) return cal;
  cal.src = "world harness";
  cal.shards = shards.length;
  const junk = shards.map((s) => entries.filter((e) => e.seed === s.seed && e.cycle === s.cycle).reduce((a, e) => a + e.junkCr, 0));
  cal.stock = Math.round(junk.reduce((a, b) => a + b, 0) / junk.length);
  const minted = shards.reduce((n, s) => n + (s.mint?.minted ?? 0), 0);
  const extracted = shards.reduce((n, s) => n + (s.mint?.fate?.extracted ?? 0), 0);
  if (minted > 0) cal.placeCapture = +(extracted / minted).toFixed(3);
  const cu = {};
  for (const s of shards) for (const [k, v] of Object.entries(s.corpseUniques ?? {})) cu[k] = (cu[k] ?? 0) + v;
  const fin = (cu.looted ?? 0) + (cu.expired ?? 0) + (cu.left ?? 0);
  if (fin > 0) cal.corpseLoot = +((cu.looted ?? 0) / fin).toFixed(3);
  // Boss events: kills by attempts made while the boss lived vs the single-hunter bands for the same kinds / kits.
  let obs = 0, exp = 0, att = 0;
  for (const s of shards) {
    if (!s.bossEvent) continue;
    const killAt = s.boss.killedAtMin < 0 ? Infinity : s.boss.killedAtMin;
    for (const e of entries) {
      if (e.seed !== s.seed || e.cycle !== s.cycle || e.strategy !== "boss") continue;
      if (!(e.attempt ?? e.enterMin < killAt)) continue;
      att++; obs += e.hunt?.killed ? 1 : 0; exp += bossBand(s.bossEvent, e.kit === "pistol" ? "starter" : e.kit);
    }
  }
  if (exp > 0) { cal.bossMult = +(obs / exp).toFixed(2); cal.bossAttempts = att; cal.bossKills = obs; cal.bossExpected = +exp.toFixed(2); }
  // Human-minutes on the map after a placement at the harness density: the capture reference.
  cal.humanMinRef = +(entries.filter((e) => e.exit === "extract").reduce((a, e) => a + e.onMapMin, 0) / shards.length / 2).toFixed(1);
  cal.harness = worldFiles[0]?.summary ?? null;
  return cal;
}
const WCAL = worldCalibration();
const MAP_STOCK = Number(arg("map-stock", WCAL.stock));
const PLACE_CAPTURE = Number(arg("place-capture", WCAL.placeCapture));
const CORPSE_LOOT = Number(arg("corpse-loot", WCAL.corpseLoot));
const HUMAN_MIN_REF = WCAL.humanMinRef ?? 150;
const BOSS_MULT = Number(arg("boss-mult", WCAL.bossMult ?? 1));
const BAND = new Map();
const bandOf = (kind, kit) => { const k = `${kind}:${kit}`; if (!BAND.has(k)) BAND.set(k, bossBand(kind, kit)); return BAND.get(k); };

// ---------------------------------------------------------------- map (the real generator): placement tiers
const MAP = generateMap("steppe");
/**
 * Mint table tiers of the placement targets, weighted as pool-place.ts does: containers (a locked room is no target)
 * and the T2+ loot spots (BUDGET.TARGET_LOOT_SPOT, never inside a locked room).
 */
const TARGET_TIERS = (() => {
  const w = new Map();
  const locks = lockedRooms(MAP);
  const inLock = (x, y) => locks.some((l) => x >= l.room.x && x <= l.room.x + l.room.w && y >= l.room.y && y <= l.room.y + l.room.h);
  MAP.containers.forEach((c, idx) => {
    if (lockOfContainer(MAP, idx)) return;
    const t = mintTableTier(c.tier);
    w.set(t, (w.get(t) ?? 0) + BUDGET.TARGET_WEIGHT[c.kind] * (c.tier + 1) * (c.tier + 1));
  });
  for (const l of MAP.lootSpots) {
    if (l.tier < 2 || inLock(l.x, l.y)) continue;
    const t = mintTableTier(l.tier);
    w.set(t, (w.get(t) ?? 0) + BUDGET.TARGET_LOOT_SPOT * (l.tier + 1) * (l.tier + 1));
  }
  return [...w].map(([tier, weight]) => ({ tier, weight }));
})();

// ---------------------------------------------------------------- rng
let seed = SEED;
function rnd() { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }
const chance = (p) => rnd() < p;
const pick = (a) => a[Math.floor(rnd() * a.length)];
function poisson(l) { if (l <= 0) return 0; const L = Math.exp(-l); let k = 0, p = 1; do { k++; p *= rnd(); } while (p > L); return k - 1; }
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function gauss() { const u = Math.max(1e-12, rnd()); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * rnd()); }
const med = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
const pctl = (a, q) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const logistic = (x) => 1 / (1 + Math.exp(-x));
/** The seeded test hash for bossEventOf (the game server uses an HMAC of its world secret). */
function testHash(label) { let h = 0x811c9dc5 ^ SEED; for (let i = 0; i < label.length; i++) { h ^= label.charCodeAt(i); h = Math.imul(h, 0x01000193); } return h >>> 0; }
const hourW = (h) => (h >= 19 && h < 23 ? PEAK : h >= 3 && h < 9 ? NIGHT : 1);
const CYCLE_W = Array.from({ length: CYCLES_PER_DAY }, (_, c) => hourW(Math.floor(((c + 0.5) * CYCLE_MIN) / 60) % 24));
const CYCLE_W_SUM = CYCLE_W.reduce((a, b) => a + b, 0);
const isPeak = (c) => { const h = Math.floor(((c + 0.5) * CYCLE_MIN) / 60) % 24; return h >= 19 && h < 23; };
function pickCycle(uniform) {
  if (uniform) return Math.floor(rnd() * CYCLES_PER_DAY);
  let roll = rnd() * CYCLE_W_SUM;
  for (let c = 0; c < CYCLES_PER_DAY; c++) { roll -= CYCLE_W[c]; if (roll <= 0) return c; }
  return CYCLES_PER_DAY - 1;
}
const entryMinute = () => (chance(0.35) ? OPEN_MIN + rnd() * (5 - OPEN_MIN) : 5 + rnd() * (CLOSE_MIN - 5 - 0.05));

// ---------------------------------------------------------------- items (DB view: def, rarity, dur %, max %, bound, lock)
let uid = 0;
const mk = (def, r = 0, dur = 100, o = {}) => ({ id: ++uid, def, r, dur, max: 100, bound: false, lock: 0, ...o });
const catOf = (it) => itemDef(it.def)?.cat;
const rvOf = (it) => rvCents(it.def, it.r);
/** Market reference: RV × durability (cents). */
const refPrice = (it) => Math.round((rvOf(it) * Math.max(0, it.dur)) / 100);
const armorLevel = (it) => Number(/^armor_(\d)$/.exec(it.def)?.[1] ?? 0);
const stakeOf = (lo) => stakeCentsOf(lo.map((it) => ({ def: it.def, rarity: it.r, durPct: it.dur, bound: it.bound })));
/** The bench kit whose records an entry with this loadout samples. */
function kitOf(lo) {
  const w = lo.find((it) => catOf(it) === "weapon");
  if (!w) return "free";
  const a = lo.find((it) => catOf(it) === "armor");
  return w.r >= 1 && a && armorLevel(a) >= 2 ? "hunter" : "starter";
}
function seedPiece(i) {
  const s = i % 3;
  if (s === 0) return mk(rnd() < 0.5 ? "rifle" : "smg", rnd() < 0.25 ? 1 : 0, Math.round(55 + rnd() * 45));
  if (s === 1) return mk(rnd() < 0.2 ? "armor_2" : "armor_1", 0, Math.round(55 + rnd() * 45));
  return mk(rnd() < 0.15 ? "backpack_2" : "backpack_1", 0, Math.round(55 + rnd() * 45));
}
/** Store gear (shared STORE_PRODUCTS prices): the bound Raider kit, or a tradable starter set under STORE.LOCK_RAIDS. */
function storeKit(raider) {
  if (raider) {
    const p = storeProduct("raider_kit");
    return { cents: p.usdCents, items: p.items.map((g) => mk(g.def, g.rarity, 100, { bound: true })) };
  }
  const ids = ["rifle", "armor_1", "backpack_1"];
  const cents = ids.reduce((a, id) => a + storeProduct(id).usdCents, 0);
  return { cents, items: ids.map((id) => { const g = storeProduct(id).items[0]; return mk(g.def, g.rarity, 100, { lock: STORE.LOCK_RAIDS }); }) };
}
const C = CONSUMABLES_CR;
const KIT_CR = { starter: 3 * C.ammo_light.cr + 3 * C.bandage.cr + C.medkit.cr, hunter: 6 * C.ammo_light.cr + 3 * C.bandage.cr + 2 * C.medkit.cr, free: 0 };
const COSMETICS_CR = crCosmetics().map((c) => c.cr);
const FIELD = LOOT_SOURCES.FIELD_FINDS;
/** Worn field finds of `n` containers of tier `t` (bound, never repaired). */
function fieldFinds(t, n) {
  const out = [];
  const tier = mintTableTier(t);
  if (t < 1) return out;
  for (let i = 0; i < n; i++) {
    const dur = FIELD.DUR[0] + Math.floor(rnd() * (FIELD.DUR[1] - FIELD.DUR[0] + 1));
    if (chance(FIELD.WEAPON_CHANCE[tier] ?? 0)) out.push(mk(pickWeighted(rnd, MINT_TABLES.WEAPON_TYPES_LOW).weapon, FIELD.WEAPON_RARITY[tier] ?? 0, dur, { bound: true, worn: true, field: true }));
    else if (chance(FIELD.GEAR_L1_CHANCE[tier] ?? 0)) out.push(mk(rnd() < 0.5 ? "armor_1" : "backpack_1", 0, dur, { bound: true, worn: true, field: true }));
  }
  return out;
}

// ---------------------------------------------------------------- scenarios
const MIX = { rat: 0.3, poi: 0.4, boss: 0.15, full: 0.15 };
const ALT_DAY = Number(arg("alt-day", 10));
const ALT_N = Number(arg("alt-n", 300));
const SCEN = {
  base: { scale: 1 },
  lowdau: { dau: 150 },
  highdau: { dau: 3000 },
  altfarm: { scale: 1, alts: { kind: "farm", day: ALT_DAY, n: ALT_N } },
  afkbot: { scale: 1, bots: { kind: "afk", share: 0.05 } },
  tagtour: { scale: 1, bots: { kind: "tag", share: 0.10 } },
  cheaprisk: { scale: 1, alts: { kind: "cheap", day: ALT_DAY, n: ALT_N } },
  crash: { scale: 1, crashDay: 30 },
  noexpiry: { scale: 1, noExpiry: true },
  // The population §10.13 / §10.5 assume on a T2 room (credited s ≈ 0.6): every player buys a tradable kit from the
  // SPOILS store when it has none (no bound Raider kit) — the check that the income targets hold for a staked player.
  specmix: { scale: 1, spend: { share: 1, storeP: 1, raider: 0 } },
};
const arrivalsOf = (day, scale, crashDay) =>
  crashDay !== undefined && day >= crashDay ? Math.round(8 * scale) : Math.round((day === 0 ? 300 : 120 * Math.exp(-day / 25) + 35) * scale);
function meanDau(scale) {
  let s = 12345;
  const r = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const lives = [];
  let sum = 0, n = 0;
  for (let day = 0; day < DAYS; day++) {
    for (let i = 0; i < arrivalsOf(day, scale); i++) lives.push([day, Math.max(2, -Math.log(Math.max(1e-9, r())) * 14)]);
    if (day >= 14) { sum += lives.filter(([j, l]) => day - j < l).length; n++; }
  }
  return n ? sum / n : 1;
}

/** One scenario run. `o.seed` (default the first --seed), `o.regulator` false = mint_mult frozen at `o.mintMult0`. */
function run(name, o = {}) {
  SEED = o.seed ?? SEEDS[0] ?? 7;
  const sc = SCEN[name];
  seed = SEED;
  uid = 0;
  const expiryOn = OPTS.expiry && !sc.noExpiry;
  const scale = sc.dau ? sc.dau / meanDau(1) : sc.scale;
  const players = [];
  let nextId = 1;
  let overhang = [];
  let autosellMult = 1;
  let mintMult = o.mintMult0 ?? MINT_MULT0;
  let prevActive = new Set();
  let startIdx = null;
  let moneyStart = 0;
  const store = { cents: 0, kits: 0, raider: 0 };
  const tot = {
    minted: 0, mintedSlots: 0, captured: 0, capturedWorn: 0, softCapped: 0, bossBag: 0, bossBagOut: 0, field: 0, mintedRv: 0, destroyedRv: 0, destroyed: 0,
    destroyedBy: { break: 0, expire: 0, mia: 0, wear_zero: 0, armor_zero: 0, wipe: 0 }, repairs: 0, cosmetics: 0,
    bossKills: 0, bossEvents: 0, deaths: { pvp: 0, npc: 0 }, mia: 0, entries: 0, joins: 0, worldFull: 0, firstFull: 0, gaveUp: 0,
    corpseLooted: 0, corpseExpired: 0, corpseLeft: 0, credits: 0, budget: 0, onMapH: 0, hardCap: 0,
  };
  /** Per day: M, D (RV cents), destroyed count — the regulator's window. */
  const mdDays = [];
  const rows = [];
  const entryLog = []; // [minute bucket, crRaw, kit, kind, extracted, tagCr, onMap, xp]
  const peakHumans = [];
  const allHumans = [];
  const tagTourAll = [];
  const weekly = [];

  function newPlayer(day, kind = null) {
    const r = rnd();
    const type = kind ? "alt" : r < MIX.rat ? "rat" : r < MIX.rat + MIX.poi ? "poi" : r < MIX.rat + MIX.poi + MIX.boss ? "boss" : "full";
    const p = {
      id: nextId++, joined: day, kind, type, life: kind ? 999 : Math.max(2, -Math.log(Math.max(1e-9, rnd())) * 14),
      rate: (kind === "farm" || kind === "cheap" ? 6 : kind ? 4 : Math.exp(Math.log(2.2) + 0.6 * (rnd() * 2 - 1))) * (kind ? 1 : SENS.rate),
      cr: 1000, cons: 0, xp: 0, lvl: 1, items: [], money: kind ? 0 : chance(sc.spend?.share ?? SPENDER_SHARE) ? Math.round((sc.spend ? 0.5 + 0.5 * rnd() : rnd()) * SPEND_MAX) : 0,
      raids: 0, lastRaid: -99, entries: 0, xpAware: !kind && chance(XP_AWARE), l5At: 0, l10At: 0, dayKey: -1, dayGrind: 0, dayFirst: false, dayPvp: 0,
      dayFinds: 0, dayXp: 0, weekXp: 0, weekKills: 0, weekNpc: 0,
    };
    moneyStart += p.money;
    // cheaprisk: one common unique at 50 % durability (a stake far below STAKE.TRADABLE_MIN).
    if (kind === "cheap") p.items.push(mk("backpack_1", 0, 50));
    return p;
  }
  const dayOf = (p, day) => {
    if (p.dayKey === day) return;
    p.dayKey = day; p.dayGrind = 0; p.dayFirst = false; p.dayPvp = 0; p.dayXp = 0; p.dayFinds = 0;
  };
  /** An item leaves the game: D when it was a tradable row (HW §10.15); `e` = the entry that carried it (kit loss of a staked entry). */
  const destroy = (it, why, d, e = null) => {
    if (!it.bound) {
      d.D += rvOf(it); d.Dn++; tot.destroyedRv += rvOf(it); tot.destroyed++;
      if (e && e.s >= STAKE.TRADABLE_MIN) d.Dstaked += rvOf(it);
    }
    tot.destroyedBy[why] = (tot.destroyedBy[why] ?? 0) + 1;
  };

  // ------------------------------------------------------------ one map
  function runCycle(day, c, sessions, d) {
    const g = day * CYCLES_PER_DAY + c;
    const bossKind = bossEventOf(100_000 + g, testHash);
    if (bossKind) { d.bossEvents++; tot.bossEvents++; }
    const boss = { kind: bossKind, alive: !!bossKind, killer: null, killAt: Infinity };
    const ents = [];
    const onMap = new Set();
    const cyc = new Map(); // player → { entries, credited }
    const carryOut = [];
    const q = [];
    const push = (ev) => { let i = q.length; while (i > 0 && q[i - 1].t > ev.t) i--; q.splice(i, 0, ev); };
    for (const s of sessions) push({ t: s.t, type: "arrive", p: s.p, first: true, tries: s.tries ?? 0 });
    /** Junk stock left (fraction) at time t: taken = Σ earlier extracts' take × progress. */
    const stockLeft = (t) => {
      let taken = 0;
      for (const e of ents) if (e.exit === "extract" && e.t0 < t) taken += e.take * Math.min(1, (t - e.t0) / Math.max(0.01, e.t1 - e.t0));
      return Math.max(0, 1 - taken / MAP_STOCK);
    };

    function admit(p, t, first, tries) {
      dayOf(p, day);
      tot.joins++; d.joins++;
      let cs = cyc.get(p);
      if (!cs) { cs = { entries: 0 }; cyc.set(p, cs); }
      if (cs.entries >= WORLD.MAX_ENTRIES_PER_CYCLE || t >= CLOSE_MIN) return;
      const humans = [...onMap].filter((e) => e.t1 > t).length;
      if (humans >= WORLD.CAPACITY) {
        tot.worldFull++; d.worldFull++;
        if (first) { tot.firstFull++; if (tries < 2) carryOut.push({ p, tries: tries + 1 }); else tot.gaveUp++; }
        return;
      }
      cs.entries++;
      p.raids++; p.entries++; p.lastRaid = day;
      tot.entries++; d.entries++;
      allHumans.push(humans);
      if (isPeak(c)) peakHumans.push(humans);
      const kind = p.kind;
      const bestBy = (k, ok) => p.items.filter((it) => catOf(it) === k && it.dur > 0 && ok(it)).sort((a, b) => rvOf(b) * b.dur - rvOf(a) * a.dur)[0];
      const best = (k) => bestBy(k, () => true);
      const bestT = (k) => bestBy(k, (it) => !it.bound);
      const SLOTS = ["weapon", "armor", "backpack"];
      const tradableStake = () => stakeShare(stakeOf(SLOTS.map(bestT).filter(Boolean)), TIER) >= STAKE.TRADABLE_MIN;
      // Store gear (once a day, spenders): no weapon at all → a kit (the Raider kit bound, or a tradable starter
      // set); a weapon but no tradable stake → sometimes a tradable starter set (finds need a stake, HW §10.8).
      if (!kind && p.money > 0 && p.storeDay !== day) {
        const noWeapon = !best("weapon");
        const storeP = sc.spend?.storeP ?? STORE_P;
        if (noWeapon ? chance(storeP) : !tradableStake() && chance(storeP / 2)) {
          p.storeDay = day;
          const sk = storeKit(noWeapon && chance(sc.spend?.raider ?? RAIDER_SHARE));
          if (p.money >= sk.cents) {
            p.money -= sk.cents; store.cents += sk.cents; store.kits++; d.storeCents += sk.cents; d.storeKits++;
            if (sk.items[0].bound) store.raider++;
            p.items.push(...sk.items);
            p.cons += KIT_CR.hunter;
          }
        }
      }
      // The loadout: the best gear per slot; with a tradable stake on hand, its tradable pieces first.
      const useT = tradableStake();
      const pickSlot = (k) => (useT ? bestT(k) : null) ?? best(k);
      const lo = [];
      if (kind === "cheap") {
        const it = p.items[0];
        if (it) { lo.push(it); p.items.splice(0, 1); }
      } else if (!kind) {
        const w = pickSlot("weapon");
        const kitCr = w ? KIT_CR[kitOf([w, pickSlot("armor")].filter(Boolean))] : 0;
        if (w && p.cr + p.cons >= kitCr * 0.5 && chance(0.85)) {
          for (const k of SLOTS) { const it = pickSlot(k); if (it) { lo.push(it); p.items.splice(p.items.indexOf(it), 1); } }
          const fromStock = Math.min(p.cons, kitCr); p.cons -= fromStock;
          const buy = Math.min(p.cr, kitCr - fromStock); p.cr -= buy; d.consBought += buy;
          d.geared++;
        }
      }
      const kit = kitOf(lo);
      if (kit === "free") d.freeKitRaids++;
      const stake = stakeOf(lo);
      const s = stakeShare(stake, TIER);
      // Record (strategy:kit); boss maps: boss-type entries are attempts.
      let rec, attempt = false, attemptKills = false;
      if (kind === "afk") rec = null;
      else if (kind === "tag") rec = pick(bucket("rat", "free"));
      else if (kind === "farm" || kind === "cheap") rec = pick(bucket("full", "free"));
      else if (p.type === "boss" && boss.kind && boss.alive) {
        attempt = true;
        const kills = chance(Math.min(0.95, bandOf(boss.kind, kit) * BOSS_MULT));
        const rs = bossRecords(boss.kind, kit, true);
        const fit = rs.filter((x) => x.bosses.some((b) => b.kind === boss.kind && b.fate === "human") === kills);
        rec = pick(fit.length ? fit : rs);
        attemptKills = kills;
      }
      else if (p.type === "boss" && boss.kind) rec = pick(bossRecords(boss.kind, kit, false));
      else if (p.type === "boss") rec = pick(bossRecords(pick(BOSS_KINDS.filter((k) => BOSSES[k].enabled)), kit, false));
      else rec = pick(bucket(STRAT_OF[p.type], kit));
      const r = stockLeft(t);
      const e = {
        p, kit, lo, t0: t, t1: t, exit: "extract", killedBy: "", rec, r, take: 0, gain: [], tags: [], kills: [], fights: 0, winner: null,
        stake, s, ver: 0, kind, attempt, bossKill: false, humans, junk: 0, consFound: 0, consOut: 0, containers: 0, byTier: {}, mar: 0, grd: 0, fired: false,
      };
      const left = WIPE_MIN - 0.5 - t;
      if (kind === "afk") { e.exit = "mia"; e.t1 = WIPE_MIN; }
      else {
        // On-map time: alts churn (out after 8–9 min for the extract XP), taggers search a few minutes, the rest
        // follow their record, cut toward the arm on a stripped map (r), and leave by the last call before the wipe.
        let dur0;
        const alt = kind === "farm" || kind === "cheap";
        if (alt) dur0 = Math.min(rec.minutes, 9);
        else if (kind === "tag") dur0 = Math.max(ARM_MIN + 0.2, Math.min(rec.minutes, 6));
        else if (attemptKills) dur0 = Math.max(rec.minutes, (rec.bosses.find((b) => b.kind === boss.kind)?.atMin ?? 0) + 0.5);
        else dur0 = rec.exit === "extract" ? Math.max(ARM_MIN + 0.2, ARM_MIN + 0.2 + (rec.minutes - ARM_MIN - 0.2) * r) : rec.minutes;
        if (p.xpAware && rec.exit === "extract" && dur0 < XP.MIN_ONMAP_MS / MIN) dur0 = XP.MIN_ONMAP_MS / MIN + 0.1;
        const dur = Math.min(dur0, left);
        const trunc = dur / Math.max(0.01, dur0);
        e.t1 = t + dur;
        e.exit = rec.exit === "dead" && trunc >= 1 ? "dead" : "extract";
        if (e.exit === "dead") e.killedBy = "npc";
        if (!kind && chance(MIA_RATE)) { e.exit = "mia"; e.t1 = WIPE_MIN; }
        const share = (alt ? Math.min(1, dur0 / Math.max(0.01, rec.minutes)) : 1) * trunc;
        e.junk = kind === "tag" ? 0 : rec.haul.junkCr * SENS.junk * r * share;
        e.take = e.junk;
        e.consFound = rec.cons.foundCr * SENS.found * r * share;
        e.consOut = rec.haul.consumables.cr * SENS.found * r * share;
        e.containers = Math.round((rec.containers?.total ?? 0) * r * share);
        for (const [k, v] of Object.entries(rec.containers?.byTier ?? {})) e.byTier[Number(k.slice(1))] = Math.round(v * r * share);
        e.mar = rec.killsBy?.marauder ?? 0;
        e.grd = rec.killsBy?.guard ?? 0;
        e.fired = (rec.dealt?.rounds ?? 0) > 0 || rec.cons.usedCr > 0;
        d.found += e.consFound; d.used += rec.cons.usedCr;
        d.npcKills += e.mar + e.grd;
      }
      // Boss attempt: the first sampled kill takes the boss.
      if (attempt && rec && boss.alive) {
        const f = rec.bosses.find((b) => b.kind === boss.kind);
        if (attemptKills && e.exit !== "mia") {
          const at = t + Math.max(0.5, f?.atMin ?? 0);
          if (at <= e.t1 && at < boss.killAt) { boss.alive = false; boss.killAt = at; boss.killer = e; e.bossKill = true; }
        }
        d.attempts++;
      }
      // PvP: encounters with humans on the map now.
      const others = [...onMap].filter((o) => o.t1 > t);
      const lamType = p.type === "poi" && (rec?.containers?.byTier?.T3 || rec?.containers?.byTier?.T4) ? "t34" : p.type;
      const k = kind === "afk" ? 0 : poisson((PVP.LAMBDA_FULL_LOBBY[lamType] ?? 0.4) * SENS.lambda * others.length / 23);
      for (let i = 0; i < k && others.length; i++) {
        const o = pick(others);
        const te = t + rnd() * Math.max(0.1, Math.min(e.t1, o.t1) - t);
        if (te >= e.t1 || te >= o.t1 || e.exit === "dead" && e.t1 <= te) continue;
        const pa = PVP.POWER[e.kit] + (p.lvl >= 10 ? 0.3 : 0) - (kind === "afk" ? 9 : 0);
        const pb = PVP.POWER[o.kit] + (o.p.lvl >= 10 ? 0.3 : 0) - (o.kind === "afk" ? 9 : 0);
        const eWins = chance(logistic(PVP.K * (pa - pb + gauss() * PVP.SKILL_SD)));
        const [w, l] = eWins ? [e, o] : [o, e];
        w.fights++; l.fights++; d.fights++;
        const lJunk = l.junk * Math.min(1, (te - l.t0) / Math.max(0.01, l.t1 - l.t0));
        w.junk += lJunk * PVP_LOOT_HAUL * PVP.LOOT_IF_EXTRACT;
        l.exit = "dead"; l.killedBy = "human"; l.winner = w; l.t1 = te; l.junk = 0; l.take = 0; l.ver++;
        w.kills.push({ lvl: l.p.lvl, ageDays: day - l.p.joined });
        if (boss.killer === l && boss.killAt > te) { boss.alive = true; boss.killAt = Infinity; boss.killer = null; l.bossKill = false; }
        if (l === o) push({ t: o.t1, type: "exit", e: o, ver: o.ver });
      }
      ents.push(e);
      onMap.add(e);
      push({ t: e.t1, type: "exit", e, ver: e.ver });
    }

    function exitOf(e) {
      onMap.delete(e);
      const p = e.p;
      const pr = e.kind === "farm" || e.kind === "cheap" ? 1 : e.kind ? 0 : e.exit === "dead" ? 0.4 : e.exit === "extract" ? 0.2 : 0;
      if (chance(pr)) { const t = e.t1 + 1 + rnd(); if (t < CLOSE_MIN) push({ t, type: "arrive", p, first: false, tries: 0 }); }
    }

    while (q.length) {
      const ev = q.shift();
      if (ev.type === "arrive") admit(ev.p, ev.t, ev.first, ev.tries);
      else if (ev.type === "exit" && ev.ver === ev.e.ver && onMap.has(ev.e)) exitOf(ev.e);
    }

    // ---- the room's budget (every entry's timing is final now): credits, placement, the boss bag
    // One credit per session (entry): the game server's MintSystem keys it by entry id (sim/mint.ts).
    const credits = [];
    for (const e of [...ents].sort((a, b) => a.t0 - b.t0)) {
      const tc = e.t0 + CREDIT_MIN;
      if (e.kind === "afk" ? false : e.t1 < tc) continue;
      credits.push({ stakeCents: e.stake, atMs: tc * MIN, tc });
    }
    tot.credits += credits.length; d.credits += credits.length;
    for (const c of credits) d.creditS += stakeShare(c.stakeCents, TIER);
    const budgetAt = (t) => budgetSlots(PARAMS, credits.filter((x) => x.tc + PLACE_MIN <= t), mintMult, WORLD.MAP_MS);
    let spent = 0, minted = 0;
    const placed = [];
    const mint = (u, t, src) => {
      const it = mk(u.def, u.rarity, u.dur ?? 100, { src });
      spent += slotPrice(rvCents(u.def, u.rarity), TIER); minted++;
      tot.minted++; tot.mintedSlots += slotPrice(rvCents(u.def, u.rarity), TIER); d.minted++; d.placedRv += rvCents(u.def, u.rarity);
      return { it, t };
    };
    const capped = () => { if (minted >= BUDGET.HARD_CAP_PER_ROOM) { tot.hardCap++; return true; } return false; };
    const times = [...new Set(credits.map((x) => x.tc + PLACE_MIN))].filter((t) => t < WIPE_MIN).sort((a, b) => a - b);
    const bagAt = boss.killer ? boss.killAt : Infinity;
    let bagDone = !boss.kind || !boss.killer;
    const placeAt = (t) => {
      let free = Math.floor(budgetAt(t) + 1e-9) - spent;
      while (free >= 1 && !capped()) {
        const u = fitSlots(rollMint(rnd, pickWeighted(rnd, TARGET_TIERS).tier, false), free, TIER);
        if (!u) break;
        const m = mint(u, t, "mint");
        placed.push(m);
        free -= slotPrice(rvCents(u.def, u.rarity), TIER);
      }
    };
    for (const t of times) {
      if (!bagDone && bagAt <= t) bagDone = bossBag(bagAt);
      placeAt(t);
    }
    if (!bagDone) bagDone = bossBag(bagAt);
    function bossBag(t) {
      // The event boss's bag from what is free at its death (rollBossBag, stepped down by fitSlots).
      let free = Math.max(0, Math.floor(budgetSlots(PARAMS, credits.filter((x) => x.tc + PLACE_MIN <= t), mintMult, WORLD.MAP_MS) + 1e-9) - spent);
      for (const u0 of rollBossBag(rnd, boss.kind, false)) {
        const u = capped() ? null : fitSlots(u0, free, TIER);
        if (!u) continue;
        const m = mint(u, t, "bag");
        tot.bossBag++;
        free -= slotPrice(rvCents(u.def, u.rarity), TIER);
        if (boss.killer.exit === "extract") { boss.killer.gain.push(m.it); tot.bossBagOut++; }
      }
      return true;
    }
    tot.budget += budgetSlots(PARAMS, credits, mintMult, WORLD.MAP_MS);
    // Placed mints: extracted with the harness capture × the human-minutes left after placement, by overlap.
    const extractors = ents.filter((e) => e.exit === "extract");
    const humanMinAfter = (tp) => extractors.reduce((a, e) => a + Math.max(0, e.t1 - Math.max(e.t0, tp)), 0);
    for (const m of placed) {
      const hm = humanMinAfter(m.t);
      if (!(hm > 0 && chance(PLACE_CAPTURE * Math.min(1, hm / HUMAN_MIN_REF)))) continue;
      let roll = rnd() * hm;
      let captor = extractors[0];
      for (const x of extractors) { roll -= Math.max(0, x.t1 - Math.max(x.t0, m.t)); if (roll <= 0) { captor = x; break; } }
      captor.gain.push(m.it);
    }
    if (boss.kind && boss.killer) { d.bossKills++; tot.bossKills++; }
    // Bodies (A6): the PvP killer, another human, taggers, else expiry (destroyed) or the wipe (destroyed).
    const taggers = ents.filter((e) => e.kind === "tag" && e.exit === "extract");
    for (const e of ents) {
      if (e.exit !== "dead") continue;
      const items = [];
      for (const it of e.lo) {
        if (chance(BREAK)) destroy(it, "break", d, e);
        else items.push(it);
      }
      e.lo = []; e.gain = [];
      let looter = null, killerLoot = false;
      if (e.winner && e.winner.exit === "extract" && chance(PVP.LOOT_IF_EXTRACT)) { looter = e.winner; killerLoot = true; }
      else if (chance(CORPSE_LOOT)) {
        const cand = extractors.filter((x) => x !== e && x.kind !== "tag" && x.t1 > e.t1 && x.t0 < e.t1 + CORPSE_MIN);
        if (cand.length) looter = pick(cand);
      }
      if (!looter) { const tg = taggers.filter((x) => x.t1 > e.t1 && x.t0 < e.t1 + CORPSE_MIN); if (tg.length && chance(0.6)) looter = pick(tg); }
      if (looter) {
        tot.corpseLooted++;
        looter.tags.push({ lvl: e.p.lvl, full: killerLoot });
        looter.gain.push(...items.map((it) => Object.assign(it, { looted: true })));
      } else if (expiryOn && e.t1 + CORPSE_MIN <= WIPE_MIN) {
        tot.corpseExpired++;
        for (const it of items) destroy(it, "expire", d, e);
      } else {
        tot.corpseLeft++;
        for (const it of items) destroy(it, "wipe", d, e);
      }
      if (e.killedBy === "human") { d.pvpDeaths++; tot.deaths.pvp++; } else { d.npcDeaths++; tot.deaths.npc++; }
    }
    // Outcomes per entry.
    for (const e of ents) {
      const p = e.p;
      const ranked = e.kills.filter((k) => k.lvl >= XP.PVP_VICTIM_MIN_LEVEL && k.ageDays * 86_400_000 >= XP.PVP_VICTIM_MIN_AGE_MS).length;
      const paidPvp = Math.max(0, Math.min(ranked, XP.PVP_DAILY_MAX - p.dayPvp));
      p.dayPvp += paidPvp;
      p.weekKills += ranked;
      const exitType = e.exit;
      const onMapMs = (e.t1 - e.t0) * MIN;
      tot.onMapH += onMapMs / 3_600_000; d.onMapH += onMapMs / 3_600_000;
      if (e.s >= STAKE.TRADABLE_MIN) {
        d.onMapHstaked += onMapMs / 3_600_000; d.stakedEntries++; d.stakedKitRv += e.stake;
        if (exitType !== "extract") d.stakedDeaths++;
      }
      const freeKit = e.kit === "free";
      const junkPaid = exitType === "extract" ? e.junk * (freeKit ? FREE_KIT_AUTOSELL : 1) : 0;
      const tagCr = exitType === "extract" ? e.tags.reduce((a, tg) => a + dogTagCr(tg.lvl) * (tg.full ? 1 : DOG_TAG.NON_KILLER_MULT), 0) : 0;
      const xp = e.kind === "afk" ? { total: 0, grind: 0 } : xpForExit({
        exit: exitType, onMapMs, haulCr: Math.round(junkPaid * autosellMult), containers: e.containers, marauders: e.mar, guards: e.grd,
        bosses: e.bossKill ? 1 : 0, rankedPvp: paidPvp, grindToday: p.dayGrind, firstExtractToday: !p.dayFirst,
      });
      p.dayGrind += xp.grind;
      if (exitType === "extract" && onMapMs >= XP.MIN_ONMAP_MS) p.dayFirst = true;
      p.xp += xp.total; p.dayXp += xp.total; p.weekXp += xp.total; p.weekNpc += e.mar + e.grd + (e.bossKill ? 1 : 0);
      const lvl0 = p.lvl;
      p.lvl = levelForXp(p.xp);
      if (lvl0 < 5 && p.lvl >= 5 && !p.l5At) p.l5At = p.entries;
      if (lvl0 < 10 && p.lvl >= 10 && !p.l10At) p.l10At = p.entries;
      d.used += e.fights * PVP.FIGHT_CONS_CR;
      const crRaw = junkPaid + tagCr;
      entryLog.push([Math.floor(e.t0 / 5) * 5, Math.round(crRaw), e.kit, e.kind ?? p.type, exitType === "extract" ? 1 : 0, Math.round(tagCr), +(onMapMs / MIN).toFixed(1), xp.total]);
      if (exitType === "extract") {
        d.extracts++;
        const cr = Math.round((junkPaid + tagCr) * autosellMult);
        p.cr += cr; d.junkCr += cr; d.tagCr += Math.round(tagCr * autosellMult); d.junkOut += junkPaid;
        if (e.kind === "farm" || e.kind === "cheap") { d.altCr += cr; d.altRaids++; }
        if (e.kind === "tag") tagTourAll.push(Math.round(tagCr));
        p.cons += Math.max(0, e.consOut - e.fights * PVP.FIGHT_CONS_CR);
        d.foundExt += e.consFound;
        for (const it of e.lo) {
          const cat = catOf(it);
          if (cat === "armor") it.dur -= 10 + rnd() * 35;
          else if (cat === "weapon" && e.fired) it.dur -= ITEM_SINKS.WEAPON_WEAR_PER_RAID * 100;
          if (it.lock > 0) it.lock--;
          if (it.dur <= 0) { destroy(it, cat === "armor" ? "armor_zero" : "wear_zero", d, e); continue; }
          // A worn-down weapon or armor, repaired for CR (it becomes bound; Worn finds never).
          if ((cat === "weapon" || cat === "armor") && !it.worn && it.dur < REPAIR_BELOW && chance(REPAIR_P)) {
            const qq = repairQuote(it.def, it.r, it.dur, it.max);
            if (qq && p.cr >= qq.cr + KIT_CR.starter) {
              p.cr -= qq.cr; d.repairCr += qq.cr; tot.repairs++;
              it.dur = it.max = qq.maxAfter; it.bound = true;
            }
          }
          p.items.push(it);
        }
        // Finds: budget mints by the extractor's stake class; the daily soft cap; Worn field finds.
        for (const it of e.gain) {
          if (it.src === "mint" || it.src === "bag") {
            d.M += rvOf(it); tot.mintedRv += rvOf(it); tot.captured++;
            if (mintClassFor(e.s) === "worn") { it.bound = true; it.worn = true; tot.capturedWorn++; }
            else {
              p.dayFinds++;
              if (p.dayFinds > BUDGET.DAILY_TRADABLE_SOFT_CAP) { it.bound = true; tot.softCapped++; }
              else d.Mtradable += rvOf(it);
            }
            delete it.src;
          }
          p.items.push(it);
          if (e.kind && !it.bound) d.altTradable++;
        }
        for (const [t, n] of Object.entries(e.byTier)) {
          const ff = fieldFinds(Number(t), n);
          tot.field += ff.length;
          p.items.push(...ff);
        }
      } else if (exitType === "mia") {
        tot.mia++; d.mia++;
        for (const it of [...e.lo, ...e.gain]) if (!it.src) destroy(it, "mia", d, e);
        if (e.kind === "afk") d.botXp.push(0);
      }
      if (e.kind === "farm" || e.kind === "cheap") d.altEntries++;
    }
    return carryOut;
  }

  for (let day = 0; day < DAYS; day++) {
    const arrivals = arrivalsOf(day, scale, sc.crashDay);
    for (let i = 0; i < arrivals; i++) players.push(newPlayer(day));
    if (sc.alts && day === sc.alts.day) for (let i = 0; i < sc.alts.n; i++) players.push(newPlayer(day, sc.alts.kind));
    if (sc.bots && day === 0) {
      const n = Math.round((sc.bots.share / (1 - sc.bots.share)) * meanDau(scale) * 2.2 * 1.3 / 4);
      for (let i = 0; i < n; i++) players.push(newPlayer(day, sc.bots.kind));
    }
    const crashMul = sc.crashDay !== undefined && day >= sc.crashDay ? 0.6 : 1;
    const active = players.filter((p) => day - p.joined < p.life * crashMul);
    const activeSet = new Set(active);
    // A player who stops dumps spare tradable gear on the market (35 % of those who can sell).
    for (const p of prevActive) if (!activeSet.has(p) && !p.kind && p.lvl >= MARKET.SELL_UNLOCK_LEVEL && chance(0.35)) {
      const keep = []; for (const it of p.items) { if (it.lock > 0 || it.bound || it.dur < ITEM_SINKS.LIST_MIN_DUR * 100) keep.push(it); else overhang.push({ it, s: p }); } p.items = keep;
    }
    prevActive = activeSet;
    const humansActive = active.filter((p) => !p.kind);
    const dau = humansActive.length;
    const byCycle = Array.from({ length: CYCLES_PER_DAY }, () => []);
    for (const p of active) {
      const n = poisson(p.rate);
      const used = new Set();
      for (let i = 0; i < n; i++) {
        let c = pickCycle(!!p.kind);
        for (let k = 0; k < 4 && used.has(c); k++) c = pickCycle(!!p.kind);
        if (used.has(c)) continue;
        used.add(c);
        byCycle[c].push({ p, t: p.kind === "tag" ? 25 + rnd() * (CLOSE_MIN - 25 - 0.1) : entryMinute() });
      }
    }
    const d = {
      entries: 0, joins: 0, worldFull: 0, junkCr: 0, junkOut: 0, tagCr: 0, consBought: 0, repairCr: 0, cosmeticCr: 0, found: 0, used: 0, extracts: 0,
      credits: 0, minted: 0, M: 0, Mtradable: 0, D: 0, Dn: 0, onMapH: 0, storeCents: 0, storeKits: 0,
      Dstaked: 0, onMapHstaked: 0, stakedEntries: 0, creditS: 0, placedRv: 0, stakedDeaths: 0, stakedKitRv: 0,
      bossKills: 0, bossEvents: 0, attempts: 0, geared: 0, altCr: 0, altRaids: 0, altEntries: 0, altTradable: 0, pvpDeaths: 0, npcDeaths: 0, mia: 0,
      fights: 0, npcKills: 0, foundExt: 0, freeKitRaids: 0, p2p: 0, p2pCents: 0, botXp: [],
    };
    let carry = [];
    for (let c = 0; c < CYCLES_PER_DAY; c++) {
      const sessions = [...byCycle[c], ...carry.map((x) => ({ p: x.p, t: OPEN_MIN + rnd() * 4, tries: x.tries }))];
      carry = runCycle(day, c, sessions, d);
    }
    tot.gaveUp += carry.length;
    // CR cosmetics (the CR sink in place of the gear traders).
    for (const p of humansActive) {
      if (p.lastRaid !== day || !COSMETICS_CR.length || !chance(COSMETIC_P)) continue;
      const price = pick(COSMETICS_CR);
      if (p.cr >= price + COSMETIC_RESERVE) { p.cr -= price; d.cosmeticCr += price; tot.cosmetics++; }
    }
    const altXp = active.filter((p) => (p.kind === "farm" || p.kind === "cheap") && p.lastRaid === day).map((p) => p.dayXp);
    const botXp = active.filter((p) => p.kind === "afk" && p.lastRaid === day).map((p) => p.dayXp);
    const humanXp = humansActive.filter((p) => p.lastRaid === day).map((p) => p.dayXp);
    if (day % 7 === 6) {
      const hs = players.filter((p) => !p.kind);
      const all = players.filter((p) => p.weekKills > 0 || p.weekNpc > 0);
      weekly.push({
        week: (day + 1) / 7, topKills: pctl(all.map((p) => p.weekKills), 0.999), topNpc: pctl(all.map((p) => p.weekNpc), 0.999),
        topLevel: [...players].sort((a, b) => b.xp - a.xp).slice(0, 10).map((p) => `${p.kind ?? p.type}:L${p.lvl}`).join(" "),
        humansL5: hs.filter((p) => p.lvl >= 5).length,
      });
      for (const p of players) { p.weekKills = 0; p.weekNpc = 0; p.weekXp = 0; }
    }

    // P2P market in SPOILS (USD cents): spare tradable gear at RV × durability × the price index; spenders buy upgrades.
    const tradable = active.reduce((a, p) => a + (p.kind ? 0 : p.items.filter((i) => !i.bound).length), 0);
    const perActive = tradable / Math.max(1, dau);
    const priceIdx = Math.pow(2 / Math.max(0.3, perActive), 0.8);
    let trades = 0;
    if (day >= 3) {
      if (startIdx === null) startIdx = priceIdx;
      const book = [];
      for (const o of overhang) book.push({ it: o.it, s: o.s, dump: true, price: Math.max(1, Math.round(refPrice(o.it) * priceIdx * 0.9)) });
      for (const sl of active) {
        if (sl.kind || sl.lvl < MARKET.SELL_UNLOCK_LEVEL) continue;
        for (const k of ["weapon", "armor", "backpack"]) {
          const mine = sl.items.filter((i) => catOf(i) === k).sort((x, y) => rvOf(y) * y.dur - rvOf(x) * x.dur);
          for (const it of mine.slice(1)) {
            if (it.bound || it.lock > 0 || it.dur < ITEM_SINKS.LIST_MIN_DUR * 100 || !chance(MARKET_LIST_P)) continue;
            book.push({ it, s: sl, price: Math.max(1, Math.round(refPrice(it) * priceIdx * (0.9 + 0.2 * rnd()))) });
          }
        }
      }
      book.sort((x, y) => x.price - y.price);
      for (const b of shuffle(active.filter((p) => !p.kind && p.money > 0))) {
        if (!chance(MARKET_BUY_P)) continue;
        const bestRv = (k) => b.items.reduce((m, i) => (catOf(i) === k ? Math.max(m, rvOf(i)) : m), -1);
        const l = book.find((x) => !x.sold && x.s !== b && rvOf(x.it) > bestRv(catOf(x.it)) && x.price <= b.money);
        if (!l) continue;
        l.sold = true;
        b.money -= l.price;
        const fee = Math.ceil(l.price * MARKET.FEE_BPS / 10_000);
        l.s.money += l.price - fee;
        l.s.earned = (l.s.earned ?? 0) + l.price - fee;
        d.p2p++; d.p2pCents += l.price; d.p2pFee = (d.p2pFee ?? 0) + fee;
        if (!l.dump) l.s.items.splice(l.s.items.indexOf(l.it), 1);
        b.items.push(l.it); trades++;
      }
      const soldSet = new Set(book.filter((x) => x.sold).map((x) => x.it));
      overhang = overhang.filter((o) => !soldSet.has(o.it));
    }
    // The daily regulators: autosell on the veterans' median CR; mint_mult on the 7-day M / D.
    const vets = active.filter((p) => !p.kind && day - p.joined >= 7 && day - p.lastRaid <= 7).map((p) => p.cr);
    const vetMed = med(vets);
    if (OPTS.regulator) autosellMult = nextAutosellMult(autosellMult, vetMed, vets.length);
    mdDays.push({ M: d.M, D: d.D, Dn: d.Dn });
    const win = mdDays.slice(-REGULATOR.WINDOW_DAYS);
    const wM = win.reduce((a, x) => a + x.M, 0), wD = win.reduce((a, x) => a + x.D, 0), wDn = win.reduce((a, x) => a + x.Dn, 0);
    const mdWin = wD > 0 ? wM / wD : null;
    const multUsed = mintMult;
    if (OPTS.regulator && o.regulator !== false) mintMult = regulatorStep(mintMult, wM, wD, wDn);
    const crs = humansActive.map((p) => p.cr);
    const deaths = d.pvpDeaths + d.npcDeaths;
    const sink = d.consBought + d.repairCr + d.cosmeticCr;
    rows.push({
      day, dau, entries: d.entries, joins: d.joins, worldFull: +(d.worldFull / Math.max(1, d.joins)).toFixed(3), mia: +(d.mia / Math.max(1, d.entries)).toFixed(3),
      geared: +(d.geared / Math.max(1, d.entries)).toFixed(2), ext: +(d.extracts / Math.max(1, d.entries)).toFixed(2),
      itemsPerActive: +perActive.toFixed(2), priceIdx: +priceIdx.toFixed(2), priceVsStart: startIdx ? +(priceIdx / startIdx).toFixed(2) : null,
      trades, p2p: d.p2p, p2pCents: d.p2pCents, p2pFee: d.p2pFee ?? 0, storeCents: d.storeCents, storeKits: d.storeKits,
      credits: d.credits, minted: d.minted, M: Math.round(d.M), D: Math.round(d.D), Dn: d.Dn, mdDay: d.D > 0 ? +(d.M / d.D).toFixed(3) : null,
      md7: mdWin === null ? null : +mdWin.toFixed(3), mintMult: multUsed, onMapH: +d.onMapH.toFixed(1),
      onMapHstaked: +d.onMapHstaked.toFixed(2), Dstaked: Math.round(d.Dstaked), stakedEntries: d.stakedEntries, creditS: d.credits ? +(d.creditS / d.credits).toFixed(3) : 0,
      placedRv: Math.round(d.placedRv), stakedDeaths: d.stakedDeaths, stakedKitRv: Math.round(d.stakedKitRv),
      md28: (() => { const w = mdDays.slice(-28); const D = w.reduce((a, x) => a + x.D, 0); return D > 0 ? +(w.reduce((a, x) => a + x.M, 0) / D).toFixed(3) : null; })(),
      bossEvents: d.bossEvents, bossKills: d.bossKills, attempts: d.attempts,
      crMed: Math.round(med(crs)), crP99: Math.round(pctl(crs, 0.99)), vetMed: Math.round(vetMed), mult: +autosellMult.toFixed(2),
      faucet: d.junkCr, tags: d.tagCr, junkOut: Math.round(d.junkOut), Mtradable: Math.round(d.Mtradable), sink, faucetSink: +(d.junkCr / Math.max(1, sink)).toFixed(2),
      consFound: Math.round(d.found), consUsed: Math.round(d.used), foundUsed: +(d.found / Math.max(1, d.used)).toFixed(2), consBought: d.consBought,
      repairCr: d.repairCr, cosmeticCr: d.cosmeticCr,
      foundUsedExt: +(d.foundExt / Math.max(1, d.used)).toFixed(2), freeKitShare: +(d.freeKitRaids / Math.max(1, d.entries)).toFixed(2),
      pvpDeaths: d.pvpDeaths, npcDeaths: d.npcDeaths, pvpShare: +(d.pvpDeaths / Math.max(1, deaths)).toFixed(2), fights: d.fights, npcKills: d.npcKills,
      altCr: d.altCr, altEntries: d.altEntries, altCrPerEntry: d.altRaids ? Math.round(d.altCr / d.altRaids) : 0, altTradable: d.altTradable,
      altXpMed: med(altXp), altXpMax: pctl(altXp, 1), botXpMax: pctl(botXp, 1), humanXpMed: med(humanXp),
    });
  }
  // Money is only moved, never paid out: Σ players + the store's takings + the market fees = what players started with.
  const moneyNow = players.reduce((a, p) => a + p.money, 0) + store.cents + rows.reduce((a, x) => a + x.p2pFee, 0);
  if (arg("dump-players")) writeFileSync(arg("dump-players"), JSON.stringify(players.filter((p) => !p.kind).map((p) => ({ type: p.type, money: p.money, entries: p.entries, lvl: p.lvl, items: p.items.filter((i) => !i.bound).map((i) => refPrice(i)), life: p.life, earned: p.earned ?? 0 }))));
  const humansAll = players.filter((p) => !p.kind);
  return {
    name, seed: SEED, scale: +scale.toFixed(3), rows, tot, weekly, store,
    moneyConserved: moneyNow === moneyStart,
    kpi: kpis(rows, entryLog, peakHumans, allHumans, humansAll, players, tot, store, tagTourAll),
  };
}

/** The KPIs of one run (from day 14 unless noted): the regulator, income per player-hour against §10.13, CR, levels. */
function kpis(rows, log, peakHumans, allHumans, humans, players, tot, store, tagTour) {
  const from14 = rows.filter((x) => x.day >= 14);
  const m = (f, rs = from14) => +mean(rs.map(f)).toFixed(3);
  const sum = (f, rs = from14) => rs.reduce((a, x) => a + f(x), 0);
  const cr = (filter) => { const xs = log.filter(filter).map((x) => x[1]); return { n: xs.length, mean: Math.round(mean(xs)), median: med(xs) }; };
  const ord = (x) => !["farm", "cheap", "afk", "tag"].includes(x[3]);
  const early = cr((x) => ord(x) && x[0] < 5);
  const late = cr((x) => ord(x) && x[0] >= 25);
  const curve = Object.fromEntries([0, 5, 10, 15, 20, 25, 30, 35, 40].map((b) => [b, Math.round(mean(log.filter((x) => ord(x) && x[0] === b).map((x) => x[1])))]));
  const xpPerEntry = Math.round(mean(log.filter(ord).map((x) => x[7])));
  const l5 = humans.filter((p) => p.l5At > 0).map((p) => p.l5At);
  const l10 = humans.filter((p) => p.l10At > 0).map((p) => p.l10At);
  const km = (key) => {
    const obs = humans.filter((p) => p.entries > 0).map((p) => (p[key] > 0 ? [p[key], 1] : [p.entries, 0])).sort((a, b) => a[0] - b[0]);
    let atRisk = obs.length, S = 1;
    for (let i = 0; i < obs.length;) {
      const n = obs[i][0];
      let dth = 0, all = 0;
      while (i < obs.length && obs[i][0] === n) { dth += obs[i][1]; all++; i++; }
      if (dth) { S *= 1 - dth / atRisk; if (S <= 0.5) return n; }
      atRisk -= all;
    }
    return null;
  };
  const lv = {};
  for (const p of humans) { const b = p.lvl >= 15 ? "15+" : p.lvl >= 10 ? "10-14" : p.lvl >= 5 ? "5-9" : "1-4"; lv[b] = (lv[b] ?? 0) + 1; }
  // The regulator: M / D over days 14+, the 7-day window series, where mint_mult sat.
  const M = sum((x) => x.M), D = sum((x) => x.D);
  const md7 = from14.map((x) => x.md7).filter((v) => v !== null);
  const [lo, hi] = REGULATOR.TARGET;
  const [mlo, mhi] = REGULATOR.RANGE;
  // Income per player-hour (§10.13, the Steppe room's tier) against the targets ± INCOME_TARGETS.TOLERANCE.
  const H = sum((x) => x.onMapH);
  const T = INCOME_TARGETS.PER_HOUR[TIER];
  const tol = INCOME_TARGETS.TOLERANCE;
  const perH = {
    tradableOutUsd: +((sum((x) => x.Mtradable) / 100) / Math.max(1e-9, H)).toFixed(2),
    kitLossUsd: +((D / 100) / Math.max(1e-9, H)).toFixed(2),
    junkOutCr: Math.round(sum((x) => x.junkOut) / Math.max(1e-9, H)),
    target: { tradableOutUsd: T.tradableOutUsd, kitLossUsd: T.kitLossUsd, junkOut: T.junkOut, tolerance: tol },
  };
  perH.tradableOutOk = perH.tradableOutUsd >= T.tradableOutUsd[0] * (1 - tol) && perH.tradableOutUsd <= T.tradableOutUsd[1] * (1 + tol);
  perH.kitLossOk = perH.kitLossUsd >= T.kitLossUsd * (1 - tol) && perH.kitLossUsd <= T.kitLossUsd * (1 + tol);
  // §10.13 is written for a player who carries the tier's kit (kit at risk $5 on T2): per hour of STAKED entries
  // (s ≥ STAKE.TRADABLE_MIN) — tradable out is theirs alone (a stakeless finder's find is Worn), kit loss is the
  // tradable RV their own kits lost. `share` = their part of all player-hours; `creditS` = mean s of the credited
  // arrivals (§10.5 assumes 0.6 on T2).
  const Hs = sum((x) => x.onMapHstaked);
  const ok = (v, lo, hi) => v >= lo * (1 - tol) && v <= hi * (1 + tol);
  perH.staked = {
    share: +(Hs / Math.max(1e-9, H)).toFixed(3),
    tradableOutUsd: +((sum((x) => x.Mtradable) / 100) / Math.max(1e-9, Hs)).toFixed(2),
    kitLossUsd: +((sum((x) => x.Dstaked) / 100) / Math.max(1e-9, Hs)).toFixed(2),
  };
  perH.staked.tradableOutOk = ok(perH.staked.tradableOutUsd, T.tradableOutUsd[0], T.tradableOutUsd[1]);
  perH.staked.kitLossOk = ok(perH.staked.kitLossUsd, T.kitLossUsd, T.kitLossUsd);
  perH.creditS = +m((x) => x.creditS).toFixed(3);
  // §10.13's own chain, factor by factor (the calibration WP-18 owns): found tradable RV per player-hour (the
  // budget's placements; target T.tradableUsd), the share of it carried out (target: the extract chance solo–squad),
  // and for staked entries the kit at risk, deaths per hour and how much of a dead kit is destroyed (kit loss =
  // deaths/h × kit × destroyed share; target T.kitLossUsd from kit T.kitUsd).
  const se = sum((x) => x.stakedEntries), sd = sum((x) => x.stakedDeaths);
  const kitUsd = se ? sum((x) => x.stakedKitRv) / se / 100 : 0;
  perH.chain = {
    foundUsd: +((sum((x) => x.placedRv) / 100) / Math.max(1e-9, H)).toFixed(2), foundTarget: T.tradableUsd,
    capture: tot.minted ? +(tot.captured / tot.minted).toFixed(3) : 0, extractTarget: T.extract,
    stakedEntriesPerH: +(se / Math.max(1e-9, Hs)).toFixed(2), stakedMinPerEntry: +((60 * Hs) / Math.max(1, se)).toFixed(1),
    stakedDeathShare: +(sd / Math.max(1, se)).toFixed(3), stakedDeathsPerH: +(sd / Math.max(1e-9, Hs)).toFixed(2),
    kitUsd: +kitUsd.toFixed(2), kitTarget: T.kitUsd,
    destroyedPerDeath: +((sum((x) => x.Dstaked) / 100) / Math.max(1, sd) / Math.max(1e-9, kitUsd)).toFixed(3),
  };
  return {
    regulator: {
      md: D > 0 ? +(M / D).toFixed(3) : null, mdTarget: REGULATOR.TARGET,
      md7Median: md7.length ? +med(md7).toFixed(3) : null, md7InBand: md7.length ? +(md7.filter((v) => v >= lo && v <= hi).length / md7.length).toFixed(2) : null,
      // The same band on a 28-day window (days 28+): the regulator's 7-day window is noisy at this population.
      md28InBand: (() => { const xs = rows.filter((x) => x.day >= 28 && x.md28 !== null).map((x) => x.md28); return xs.length ? +(xs.filter((v) => v >= lo && v <= hi).length / xs.length).toFixed(2) : null; })(),
      multEnd: rows.at(-1)?.mintMult, multMean: m((x) => x.mintMult), daysAtCeiling: from14.filter((x) => x.mintMult >= mhi).length, daysAtFloor: from14.filter((x) => x.mintMult <= mlo).length,
    },
    perHour: perH,
    mint: {
      creditsPerDay: Math.round(m((x) => x.credits)), mintedPerDay: Math.round(m((x) => x.minted)), capture: tot.minted ? +(tot.captured / tot.minted).toFixed(3) : 0,
      wornShare: tot.captured ? +(tot.capturedWorn / tot.captured).toFixed(3) : 0, softCapped: tot.softCapped, fieldPerDay: +(tot.field / DAYS).toFixed(1),
      bossBagOut: tot.bossBagOut, bossBag: tot.bossBag, hardCapRooms: tot.hardCap, destroyedBy: tot.destroyedBy, repairs: tot.repairs, cosmetics: tot.cosmetics,
    },
    crEarly: early, crLate: late, lateShare: early.mean ? +(late.mean / early.mean).toFixed(3) : 0, curve,
    faucetSink14: m((x) => x.faucetSink), itemsPerActive14: m((x) => x.itemsPerActive), itemsPerActiveEnd: rows.at(-1)?.itemsPerActive, priceVsStartEnd: rows.at(-1)?.priceVsStart,
    tagTourMedian: med(tagTour), tagTourN: tagTour.length,
    altXpMed: med(rows.filter((x) => x.altEntries > 0).map((x) => x.altXpMed)), altXpMax: Math.max(0, ...rows.map((x) => x.altXpMax)), botXpMax: Math.max(0, ...rows.map((x) => x.botXpMax)),
    altTradablePerDay: +m((x) => x.altTradable).toFixed(2),
    entriesToL5: { median: med(l5), n: l5.length, of: humans.length, km: km("l5At") }, entriesToL10: { median: med(l10), n: l10.length, km: km("l10At") }, levels: lv, xpPerEntry,
    mia: +(tot.mia / Math.max(1, tot.entries)).toFixed(3), worldFull: +(tot.worldFull / Math.max(1, tot.joins)).toFixed(4), firstFull: tot.firstFull, gaveUp: tot.gaveUp,
    medHumansPeak: med(peakHumans), medHumansAll: med(allHumans), foundUsed14: m((x) => x.foundUsed), pvpShare14: m((x) => x.pvpShare),
    entriesPerDay14: Math.round(m((x) => x.entries)), dau14: Math.round(m((x) => x.dau)),
    bossKillRate: tot.bossEvents ? +(tot.bossKills / tot.bossEvents).toFixed(3) : 0,
    storeCentsPerDay14: Math.round(m((x) => x.storeCents)), storeKits: store.kits, raiderKits: store.raider, p2pCentsPerDay14: Math.round(m((x) => x.p2pCents)),
    freeEntryShare14: m((x) => x.freeKitShare), crPerDauDay14: Math.round(m((x) => (x.faucet + x.tags) / Math.max(1, x.dau))),
  };
}

// ---------------------------------------------------------------- report
const scen = arg("scenario", "all");
const names = scen === "all" ? Object.keys(SCEN) : scen.split(",");
for (const n of names) if (!SCEN[n]) throw new Error(`--scenario: unknown ${n} (one of ${Object.keys(SCEN).join("|")}|all)`);
// Bench size (HEX_WORLD_PLAN WP-3): a scenario samples whole raid records per strategy:kit, so a thin bench decides
// the run (a 4 / 3 / 3-seed bench gave base M/D 0.75 with mint_mult on the ceiling, the full one 0.86). The header's
// bench is the minimum: BENCH_MIN records per PvE strategy:kit bucket, BENCH_MIN_BOSS per boss target and kit,
// BENCH_MIN_LOBBY multi-human records. --strict-bench turns the warning into an exit code.
const BENCH_MIN = 15, BENCH_MIN_BOSS = 10, BENCH_MIN_LOBBY = 30;
const thin = [];
for (const st of ["rat", "poi", "full"]) for (const k of ["starter", "free", "hunter"]) if ((PVE.get(`${st}:${k}`)?.length ?? 0) < BENCH_MIN) thin.push(`${st}:${k} ${PVE.get(`${st}:${k}`)?.length ?? 0}/${BENCH_MIN}`);
for (const b of BOSS_KINDS.filter((k) => BOSSES[k].enabled)) for (const k of ["starter", "free", "hunter"]) if ((PVE.get(`boss:${b}:${k}`)?.length ?? 0) < BENCH_MIN_BOSS) thin.push(`boss:${b}:${k} ${PVE.get(`boss:${b}:${k}`)?.length ?? 0}/${BENCH_MIN_BOSS}`);
if (LOBBY.length < BENCH_MIN_LOBBY) thin.push(`lobby ${LOBBY.length}/${BENCH_MIN_LOBBY}`);
const BENCH = { ok: thin.length === 0, thin };
if (!BENCH.ok) {
  console.warn(`[econ-sim] WARNING: the bench is too thin for M/D or income conclusions (run the header's full bench): ${thin.join(", ")}`);
  if (flag("strict-bench")) process.exit(2);
}
// --noise-floor: next to each regulated run, the same run with mint_mult frozen at that run's mean — the 7-day M/D
// in-band share a perfectly set multiplier would reach at this population (sampling noise, not the regulator).
const NOISE = flag("noise-floor");
const results = [];
for (const sd of SEEDS) for (const n of names) {
  const r = run(n, { seed: sd });
  r.bench = BENCH;
  if (NOISE) {
    const f = run(n, { seed: sd, regulator: false, mintMult0: r.kpi.regulator.multMean });
    r.noiseFloor = { mintMult: r.kpi.regulator.multMean, md: f.kpi.regulator.md, md7InBand: f.kpi.regulator.md7InBand, md28InBand: f.kpi.regulator.md28InBand };
  }
  results.push(r);
}
console.log(`data ${DATA} (${files.length} files; PvE buckets ${[...PVE].map(([k, v]) => `${k}:${v.length}`).join(" ")}; lobby records ${LOBBY.length}); ` +
  `world calibration ${WCAL.src} (${WCAL.shards} shards): map stock ${MAP_STOCK} CR, mint capture ${PLACE_CAPTURE}, corpse loot ${CORPSE_LOOT}, human-min ref ${HUMAN_MIN_REF}, ` +
  `boss group mult ${BOSS_MULT} (${WCAL.bossKills ?? "-"} kills / ${WCAL.bossExpected ?? "-"} expected from ${WCAL.bossAttempts ?? "-"} attempts); ` +
  `Steppe budget BASE ${PARAMS.base} PER_ARRIVAL ${PARAMS.perArrival} CAP ${PARAMS.cap} (T${TIER}), mint_mult start ${MINT_MULT0}, regulator ${OPTS.regulator}; ` +
  `MIA ${MIA_RATE}; expiry ${OPTS.expiry}; xp-aware ${OPTS.xpAware}; peak ×${PEAK} night ×${NIGHT}; capacity ${WORLD.CAPACITY}; ` +
  `spenders ${SPENDER_SHARE} (≤ ${SPEND_MAX}¢), store ${STORE_P} (Raider ${RAIDER_SHARE}), repair ${REPAIR_P}; free-kit autosell ×${FREE_KIT_AUTOSELL}; ` +
  `PvP ${PVP_SOURCE} ${JSON.stringify(PVP.LAMBDA_FULL_LOBBY)}${SET ? `; --set ${JSON.stringify(SET)}` : ""}`);
const pickDays = [6, 13, 29, 59, DAYS - 1].filter((x, i, a) => x < DAYS && a.indexOf(x) === i);
for (const r of results) {
  console.log(`\n=== ${r.name}, seed ${r.seed} (arrival scale ${r.scale}) ===`);
  console.table(r.rows.filter((x) => pickDays.includes(x.day)).map((x) => ({
    d: x.day + 1, dau: x.dau, ent: x.entries, full: x.worldFull, mia: x.mia, "it/act": x.itemsPerActive, pIdx: x.priceIdx,
    cred: x.credits, mint: x.minted, "M/D 7d": x.md7, mult: x.mintMult, crMed: x.crMed, aMult: x.mult, "f/s": x.faucetSink, pvp: x.pvpShare,
    store: x.storeCents, p2p: x.p2pCents, boss: `${x.bossKills}/${x.bossEvents}`, ...(x.altEntries ? { "alt CR/e": x.altCrPerEntry, "alt XP": x.altXpMed } : {}),
  })));
  console.log(`kpi ${JSON.stringify(r.kpi)}`);
  console.log(`money conserved (the game pays nobody) ${r.moneyConserved}; store ${JSON.stringify(r.store)}; totals ${JSON.stringify(r.tot)}`);
  console.log(`weekly boards ${JSON.stringify(r.weekly.slice(-2))}`);
}
// One line per scenario and seed: the regulator (M/D days 14+, the share of days the 7- and 28-day M/D sit in
// REGULATOR.TARGET, mint_mult) and §10.13 income per player-hour of all entries and of staked ones.
console.log(`\n=== summary (days 14+; bench ${BENCH.ok ? "ok" : "THIN"}) ===`);
console.table(results.map((r) => {
  const k = r.kpi, g = k.regulator, h = k.perHour;
  return {
    scenario: r.name, seed: r.seed, "M/D": g.md, "7d in band": g.md7InBand, "28d in band": g.md28InBand,
    ...(r.noiseFloor ? { "7d in band, fixed mult": r.noiseFloor.md7InBand } : {}),
    "mult mean": g.multMean, "days at ceiling": g.daysAtCeiling, "staked share": h.staked.share, "credit s": h.creditS,
    "trad out $/h all | staked": `${h.tradableOutUsd} | ${h.staked.tradableOutUsd}`, "kit loss $/h all | staked": `${h.kitLossUsd} | ${h.staked.kitLossUsd}`,
  };
}));
// §10.13's chain per scenario and seed (what the per-hour gap is made of).
console.log(`\n=== §10.13 factors (T${TIER}; days 14+) ===`);
console.table(results.map((r) => {
  const c = r.kpi.perHour.chain;
  return {
    scenario: r.name, seed: r.seed, "found $/h (all)": `${c.foundUsd} / ${c.foundTarget}`, "carried out": `${c.capture} / ${c.extractTarget.join("–")}`,
    "staked min/entry": c.stakedMinPerEntry, "staked deaths/h": c.stakedDeathsPerH, "death share": c.stakedDeathShare, "kit $": `${c.kitUsd} / ${c.kitTarget[0]}`,
    "destroyed per death": c.destroyedPerDeath,
  };
}));
console.log(`§10.13 targets (T${TIER}, ±${INCOME_TARGETS.TOLERANCE * 100}%): tradable out $${INCOME_TARGETS.PER_HOUR[TIER].tradableOutUsd.join("–")}/h, kit loss $${INCOME_TARGETS.PER_HOUR[TIER].kitLossUsd}/h; REGULATOR.TARGET ${REGULATOR.TARGET.join("–")}.`);
const jsonOut = arg("json");
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ data: DATA, opts: OPTS, wcal: WCAL, mapStock: MAP_STOCK, placeCapture: PLACE_CAPTURE, corpseLoot: CORPSE_LOOT, set: SET, pvp: PVP, pvpCalibration: PVP_CAL, results }, null, 1));
const csvDir = arg("csv");
if (csvDir) {
  mkdirSync(csvDir, { recursive: true });
  for (const r of results) {
    const cols = Object.keys(r.rows[0] ?? {});
    writeFileSync(join(csvDir, `econ-${r.name}.csv`), [cols.join(","), ...r.rows.map((x) => cols.map((c) => x[c] ?? "").join(","))].join("\n") + "\n");
  }
  console.log(`wrote per-day CSVs to ${csvDir}`);
}
