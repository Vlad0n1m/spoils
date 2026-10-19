/**
 * Spec labels ↔ label builders (docs/HEX_WORLD.md §0, docs/GUILD_SEASON_RULES.md §0 p. 2): every UI
 * string of the two specs that carries a digit is either written by a builder of the rules book
 * (BUILT — the builder must reproduce the spec text exactly) or carries only example data (DATA —
 * names, times, counts, versions; no rule number in it). A new spec label with a rule number fails
 * here until a module builds it, so no package assembles such a label by hand; a builder that
 * drifts from its spec text fails too, and the document is fixed together with the code.
 *
 * Reads the specs from docs/ of the repo. Docs that do not describe the rules book yet (a branch
 * with older docs, such as main before the hex-world docs) are skipped, not failed.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CHAT, feedText, slowModeLabel, tileTickerText } from "./chat.js";
import { disbandScheduledLabel, gateReplacedLabel, membersLabel } from "./guild-base.js";
import { KOTH_CTL, eventPillLabel, loadLabel, pumpLabel, signalLabel, unitsToastLabel, vaultLabel } from "./resource-events.js";
import {
  ZERO_REASON_LABEL, leaveGuildLabel, leftMembersPointsLabel, preseasonBannerLabel, prizeCheckLabel, prizeEligible, prizePoolLabel,
  prizeShareLabel, seasonSchedule, seasonScoreColumnLabel, weekCountedLabel, weeklyAccountLimitLabel,
} from "./season-rules.js";
import {
  GATE_STATE, GATE_STATE_LABEL, firstCrossingSteps, freeKitLimitLabel, gateDenyLabel, gateLabel, gateReadyLabel, maintenanceFeedFields, maintenanceLabel,
  newServerLabel, noFreeExtractHint, paidEvacLeftLabel, serverPickErrorLabel, wipeWarnLabels,
} from "./world-rules.js";

const SPECS = ["HEX_WORLD.md", "GUILD_SEASON_RULES.md"] as const;
const docPath = (f: string): string => fileURLToPath(new URL(`../../../docs/${f}`, import.meta.url));

/** The spec text, or null when the docs predate the rules book (they never mention `rules-book`). */
export function readSpec(f: string): string | null {
  const p = docPath(f);
  if (!existsSync(p)) return null;
  const text = readFileSync(p, "utf8");
  return text.includes("rules-book") ? text : null;
}

/**
 * Backticked UI strings of a spec with a digit: fenced code and quote markers dropped, whitespace
 * collapsed (a label may wrap), Cyrillic, formulas, SQL and code identifiers skipped.
 */
export function specUiStrings(text: string): string[] {
  const body = text.replace(/```[\s\S]*?```/g, "").replace(/^> ?/gm, "");
  const out = new Set<string>();
  for (const m of body.matchAll(/`([^`]+)`/g)) {
    const t = m[1]!.replace(/\s+/g, " ").trim();
    if (!/\d/.test(t) || /[А-Яа-яЁё]/.test(t)) continue;
    if (!/^[A-Z[+→✓✗#−]/.test(t)) continue;
    if (/[={}$]/.test(t) || /^[A-Z][A-Z0-9_]*(\.[A-Za-z0-9_]+)+/.test(t) || /^[A-Z0-9_]+$/.test(t)) continue;
    if (!/[a-z]{2,}|[A-Z]{3,} [A-Z]/.test(t)) continue;
    out.add(t);
  }
  return [...out];
}

/** S1 as Vlad set it (14.10.2026 + 100 days → T = Jan 22, the wallet deadline T−14 = Jan 8). */
const START = Date.UTC(2026, 9, 14);
const dest = { name: "Ridgeback", tier: 2 as const };
const clock = 600_000;
const checklist = (): string => {
  const T = seasonSchedule(START);
  const e = prizeEligible({
    userId: "u", seasonStartsAt: START, passAt: START, prizeHolder: true, tenureDays: 18, level: 14, sessions: 7, extracts: 5,
    sanctions: [], staff: false, solanaWalletAt: null, idosAccountAt: null, p: 0, linked: [],
  });
  assert.equal(T.walletLockAt, Date.UTC(2027, 0, 8));
  return (["pass", "tenure", "sessions", "wallet"] as const).map((k) => prizeCheckLabel(e.checks.find((c) => c.key === k)!)).join(" · ");
};

/** Spec labels with a rule number → the builder call that writes them. */
export const BUILT: Readonly<Record<string, () => string>> = {
  // HEX_WORLD.md
  "Maintenance — only toward T1": () => GATE_STATE_LABEL[GATE_STATE.DRAIN],
  "Maintenance in 45:00 — leave through T1": () => maintenanceLabel(45 * 60_000),
  "Gate ready in 0:14": () => gateReadyLabel(14_000),
  "Kit too light for T3 · 240/300": () => gateDenyLabel("kit_light", { tier: 3, stakeCents: 240 }),
  "Guild limit on this tile 8/8": () => gateDenyLabel("guild_limit", { tier: 4 }),
  "Gate busy — try again in 0:30": () => gateDenyLabel("reserve_cooldown", { waitMs: 30_000 }),
  "→ Ridgeback · T2 · 31:12": () => gateLabel({ slot: 0, st: GATE_STATE.OPEN, destWipeS: 600 + 31 * 60 + 12, load: 1 }, dest, clock),
  "→ Ridgeback · T2 · wipes in 6:12": () => gateLabel({ slot: 0, st: GATE_STATE.WARN, destWipeS: 600 + 6 * 60 + 12, load: 1 }, dest, clock),
  "Evac 2/4": () => paidEvacLeftLabel(2),
  "Cross a gate to a T2 tile with 20+ min left": () => firstCrossingSteps()[0],
  "Open 2 marked containers": () => firstCrossingSteps()[1],
  "Come back to a T1 tile and extract": () => firstCrossingSteps()[2],
  "T2+ tiles have no free extract. Come back through a gate or use an Evac flare.": () => noFreeExtractHint(),
  "Free-kit entries: next in 12:30 — or bring your own gear": () => freeKitLimitLabel(12 * 60_000 + 30_000),
  "Your gear is in a raid on EU-1": () => serverPickErrorLabel("in_raid", "EU-1"),
  "Server is full — try EU-2": () => serverPickErrorLabel("server_full", "EU-2"),
  "Your party is on EU-2. Switch?": () => serverPickErrorLabel("party_elsewhere", "EU-2"),
  "A new server opens when every server is 90% full.": () => newServerLabel(),
  "Wipe 23:14": () => wipeWarnLabels((23 * 60 + 14) * 1000).pill,
  "Wipe in 10 min": () => wipeWarnLabels(10 * 60_000).message!,
  "Wipe in 5 min — reach a gate or an extract": () => wipeWarnLabels(5 * 60_000).message!,
  "Wipe in 2:59 — get out": () => wipeWarnLabels(179_000).message!,
  "WIPE IN 1:00 — EVERYTHING ON YOU WILL BE LOST": () => wipeWarnLabels(60_000).message!,
  "OIL PUMP · 2:10": () => eventPillLabel("oil", 130_000),
  "Oil pump: running · next barrel 0:12": () => pumpLabel({ ctl: KOTH_CTL.RUNNING, minted: 10, cap: 300, nextRoundMs: 12_000 }),
  // WP-10 second pass (HW §9.13): the crash scanner and the vault pill.
  "Signal 3/5": () => signalLabel(3),
  "Drill 42% · HP 80% · 2/5 open": () => vaultLabel({ openings: 2, drilling: true, progressPct: 42, hpPct: 80 }),
  "Vault 2/5 open · plant the drill": () => vaultLabel({ openings: 2, drilling: false, progressPct: 0, hpPct: 0 }),
  "Pump 142/300": () => pumpLabel({ ctl: KOTH_CTL.IDLE, minted: 142, cap: 300 }),
  "+2 Oil barrels": () => unitsToastLabel("oil", 2),
  "Load 36/60 · −18% speed": () => loadLabel(36),
  "Oil pump starts in 1:00": () => tileTickerText("event_soon", { event: "Oil pump", time: "1:00" }),
  "Oil pump on Red Mesa (T3) in 25:00": () => feedText("event_announced", { event: "Oil pump", tile: "Red Mesa", tier: "T3", time: "25:00" }),
  "Oil pump on Red Mesa (T3) in 5:00": () => feedText("event_announced", { event: "Oil pump", tile: "Red Mesa", tier: "T3", time: "5:00" }),
  "[ABC] Rook killed the Warden on Ridgeback (T2)": () =>
    feedText("boss_killed", { tag: "[ABC]", nick: "Rook", boss: "Warden", tile: "Ridgeback", tier: "T2" }),
  "[ABC] base reached level 3": () => feedText("base_level", { tag: "[ABC]", level: 3 }),
  "[XYZ] moved to #2 in Season 1": () => feedText("season_top3", { tag: "[XYZ]", place: 2, season: "Season 1" }),
  "Server EU-2 is open": () => feedText("server_opened", { server: "EU-2" }),
  "Update on Oct 20 at 06:00 UTC: new drops close at 05:05 UTC": () =>
    feedText("maintenance", maintenanceFeedFields(Date.UTC(2026, 9, 20, 6, 0), Date.UTC(2026, 9, 20, 5, 5))),
  "Update on Oct 20 at 00:30 UTC: new drops close at Oct 19 23:35 UTC": () =>
    feedText("maintenance", maintenanceFeedFields(Date.UTC(2026, 9, 20, 0, 30), Date.UTC(2026, 9, 19, 23, 35))),
  "Slow mode: 10s": () => slowModeLabel(10_000)!,
  "Global chat unlocks at level 3 and 24 h after sign-up (or with the Season Pass).": () => CHAT.LOCKED_NEW_LABEL,
  // GUILD_SEASON_RULES.md
  "Below level 5": () => ZERO_REASON_LABEL.level,
  "Raid under 8 min": () => ZERO_REASON_LABEL.short_session,
  "Free-kit raid ×0.5": () => ZERO_REASON_LABEL.low_stake,
  "Uncontested event ×0.5": () => ZERO_REASON_LABEL.uncontested,
  "Boss damage under 10%": () => ZERO_REASON_LABEL.boss_share,
  "Tenure < 24 h": () => ZERO_REASON_LABEL.verified_tenure,
  "PvP over 10% of victim guild": () => ZERO_REASON_LABEL.pvp_victim_share,
  "PvP over 20% of week": () => ZERO_REASON_LABEL.pvp_share,
  "Gold not released — any 1,200 BP": () => gateReplacedLabel("gold", 1_200),
  "Your 1,240 points leave [ABC]'s score": () => leaveGuildLabel({ tag: "ABC", points: 1_240, rosterLocked: false }),
  "Disbanding is scheduled in 72 h. Any officer can cancel.": () => disbandScheduledLabel(),
  "Prize: 1st 50% · 2nd 30% · 3rd 20%": () => prizePoolLabel(),
  "Members 18/20 · ✓ 9": () => membersLabel(18, 9),
  "Season (best 10 of 15)": () => seasonScoreColumnLabel(),
  "Counted 8,630 of raw 10,100 · above 8,000 counts at 30%": () => weekCountedLabel(8_630, 10_100),
  "Points of members who left are not counted (−1,240)": () => leftMembersPointsLabel(1_240),
  "Weekly account limit 2,140/3,000": () => weeklyAccountLimitLabel(2_140),
  "Your share: 7.4% of the guild prize (if the season ended now)": () => prizeShareLabel(0.074),
  "✓ Season Pass · ✓ 18/14 days in guild · ✗ 7/10 raids · ✗ Link a wallet by Jan 8": checklist,
  "Preseason — points reset when the hex world launches; Season 1 runs 100 days from launch. Your pass stays valid for Season 1.": () =>
    preseasonBannerLabel("Season 1"),
};

/** Spec labels whose digits are example data only (names, clock times, counts, versions, rule ids). */
export const DATA: ReadonlySet<string> = new Set([
  // HEX_WORLD.md
  "Removed by officer <Nick> · 2m", // relative time of a chat line
  "Muted until 18:40 · Appeal", // the sanction's end
  "[TAG] Nick✓ text · 2m",
  "Entry open · closes in 4:10", // countdown to the lobby entry close of a T1 tile
  "Oil pump · in 3:20", // countdown to an event on the world map
  "Your raider is on Red Mesa (T3) — wipes in 4:10. Rejoin", // the tile's tier and its wipe countdown
  "Guild 7 · Friends 2", // people on a server
  "PLAY · Mill Creek (T1)", // the chosen tile
  "Update at Tue 06:00", // the maintenance banner's time in the viewer's zone (web lib/maintenance/window.ts bannerClock)
  // GUILD_SEASON_RULES.md
  "Removed: rule P-7", // rule ids, not numbers
  "Removed: rule Z-9",
  "Season 1 — Founders · ends in 45d 12h", // the season name and its countdown
  "Rules v1.0 · How points work", // SEASON_RULES_V once frozen
  "Rules v1.0",
  "Home EU-1",
  "Prize-eligible 7",
  "Week N · #1/2/3", // pattern of the weekly honour banner
  "Week 3 digest: 9f2c…",
  "Powered · 41 rations of oil",
  "Pending: 120 pts · donate by Oct 23, 00:00 UTC",
  "Red Mesa (T3) — [ABC] held the most of cycle 14:00–14:45",
  "Unallocated → next season pool: 30,000 SPOILS",
]);

test("spec labels: the extractor finds UI strings and skips code, formulas and Russian", () => {
  const md = [
    "Пилюля `Wipe in 10 min`, ворота `Gate ready in 0:14`, формула `W(g, w) = min(S, K)`, `SET lock_timeout = '2s'`,",
    "`MAP_GEN_VERSION = 5`, `C2S.GATE {slot, mapHash}`, `OIL.ROUND_MS`, `30 000`, `за 5 мин`, `Prize: 1st 50% · 2nd",
    "30% · 3rd 20%`.",
    "```ts\nconst x = `Not 1 label`;\n```",
  ].join("\n");
  assert.deepEqual(specUiStrings(md), ["Wipe in 10 min", "Gate ready in 0:14", "Prize: 1st 50% · 2nd 30% · 3rd 20%"]);
});

test("spec labels: every spec UI string with a digit is built by the rules book or carries only data", (t) => {
  const texts = SPECS.map((f) => [f, readSpec(f)] as const);
  if (texts.some(([, x]) => x === null)) {
    t.skip("docs/ predate the rules book (the specs never mention rules-book)");
    return;
  }
  const found = new Set(texts.flatMap(([, x]) => specUiStrings(x!)));
  const unclassified = [...found].filter((s) => !(s in BUILT) && !DATA.has(s));
  assert.deepEqual(unclassified, [], "a spec label with a digit needs a builder in the rules book (BUILT) or a DATA entry");
  const both = [...DATA].filter((s) => s in BUILT);
  assert.deepEqual(both, []);
  // Entries whose text left the specs go too (the lists only describe the current specs).
  const stale = [...Object.keys(BUILT), ...DATA].filter((s) => !found.has(s));
  assert.deepEqual(stale, [], "BUILT / DATA entries no longer in the specs");
});

test("spec labels: each builder writes its spec text exactly", () => {
  const wrong = Object.entries(BUILT)
    .map(([spec, build]) => [spec, build()] as const)
    .filter(([spec, got]) => spec !== got);
  assert.deepEqual(wrong, []);
});
