/**
 * Integrity detectors on synthetic data (WP-13, GS §8.3): each rule A-1…A-15 fires on the pattern it is
 * for and stays quiet on its look-alike. Pure — no database.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/integrity/detectors.test.ts
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { INTEGRITY, SEASON_RULES, routeRepeat, type ExitTelemetry } from "@extract/shared";
import { handoffPairs, type Session } from "./detectors/handoff";
import { altLinkDraft, staffLinkDrafts } from "./detectors/links";
import { passiveVictimDrafts, pvpMatrixDrafts, type KillRow } from "./detectors/pvp";
import { botStatsDrafts, prepareRoute, rationMinDrafts, routeRepeatFast, voidRateDrafts, type ExitRow } from "./detectors/sessions";
import { rosterChurnDrafts } from "./detectors/guilds";
import {
  afkHoldDrafts,
  coexistDrafts,
  feederDrafts,
  groundPickupDrafts,
  lateSpikeDrafts,
  sparringDrafts,
  sparringEvent,
  transitDrafts,
  uncontestedDrafts,
  type SparringSummary,
} from "./detectors/events";
import { DETECTOR_LIST } from "./detectors";
import { crowdDrafts } from "./crowds";
import { crashDraft } from "./crash";
import { sisterDrafts } from "./sisters";
import { rendererOf } from "./gpu-hint";

const MIN = 60_000;
const DAY = 86_400_000;
const D0 = Date.UTC(2026, 9, 1);
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const G1 = "10000000-0000-4000-8000-000000000001";
const G2 = "10000000-0000-4000-8000-000000000002";
const G3 = "10000000-0000-4000-8000-000000000003";

describe("A-1 handoff", () => {
  const turn = (day: number, gapMs: number): Session[] => [
    { userId: A, start: D0 + day * DAY + 10 * 60 * MIN, end: D0 + day * DAY + 10 * 60 * MIN + 20 * MIN },
    { userId: B, start: D0 + day * DAY + 10 * 60 * MIN + 20 * MIN + gapMs, end: D0 + day * DAY + 11 * 60 * MIN + 20 * MIN },
  ];
  test("taking turns within GAP_MS on MIN_DAYS days, never together → a pair", () => {
    const s = Array.from({ length: INTEGRITY.HANDOFF.MIN_DAYS }, (_, d) => turn(d, 2 * MIN)).flat();
    assert.deepEqual(handoffPairs(s), [{ a: A, b: B, days: INTEGRITY.HANDOFF.MIN_DAYS }]);
  });
  test("one day short, a gap over GAP_MS, or one overlap anywhere → nothing", () => {
    const short = Array.from({ length: INTEGRITY.HANDOFF.MIN_DAYS - 1 }, (_, d) => turn(d, MIN)).flat();
    assert.deepEqual(handoffPairs(short), []);
    const slow = Array.from({ length: INTEGRITY.HANDOFF.MIN_DAYS }, (_, d) => turn(d, INTEGRITY.HANDOFF.GAP_MS + 1)).flat();
    assert.deepEqual(handoffPairs(slow), []);
    const together = [
      ...Array.from({ length: INTEGRITY.HANDOFF.MIN_DAYS + 1 }, (_, d) => turn(d, MIN)).flat(),
      { userId: A, start: D0 + 20 * DAY, end: D0 + 20 * DAY + 30 * MIN },
      { userId: B, start: D0 + 20 * DAY + 10 * MIN, end: D0 + 20 * DAY + 40 * MIN },
    ];
    assert.deepEqual(handoffPairs(together), [], "friends who play together are not one person");
  });
});

describe("A-1 handoff at scale (synchronized wipes)", () => {
  // ACCOUNTS players over the handoff window, each playing whole 45-minute maps on fixed daily slots, so
  // every map's leavers and the next map's joiners are seconds apart — the worst case for candidate
  // turns. One person (P, Q) plays two accounts in turn, leaving mid-map, never together.
  const ACCOUNTS = 1_500;
  const MAP = 45 * MIN;
  const uid = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
  const P = uid(9_000_001);
  const Q = uid(9_000_002);
  const world = (forced: boolean): Session[] => {
    const sessions: Session[] = [];
    for (let i = 0; i < ACCOUNTS; i++) {
      const slot = (i * 7) % 24;
      for (let d = 0; d < INTEGRITY.HANDOFF.WINDOW_DAYS; d++) {
        for (let k = 0; k < 3; k++) {
          const start = D0 + d * DAY + (slot + k * 8) * MAP + ((i * 13) % 90) * 1000;
          sessions.push({ userId: uid(i), start, end: D0 + d * DAY + (slot + k * 8 + 1) * MAP, forced });
        }
      }
    }
    for (let d = 0; d < INTEGRITY.HANDOFF.MIN_DAYS; d++) {
      const t = D0 + d * DAY + 30 * MAP + 5 * MIN;
      sessions.push({ userId: P, start: t, end: t + 20 * MIN }, { userId: Q, start: t + 22 * MIN, end: t + 35 * MIN }); // off the wipe grid
    }
    return sessions;
  };
  const measure = (sessions: Session[]) => {
    globalThis.gc?.();
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const pairs = handoffPairs(sessions);
    return { pairs, ms: performance.now() - t0, heapMb: (process.memoryUsage().heapUsed - heap0) / 1e6 };
  };

  test("the wipe ends everyone's session: no stranger takes turns, the real pair is found", () => {
    const s = world(true);
    const r = measure(s);
    console.log(`[handoff scale] wipe-ended: ${ACCOUNTS} accounts, ${s.length} sessions: ${Math.round(r.ms)} ms, heap +${Math.round(r.heapMb)} MB, ${r.pairs.length} pairs`);
    assert.deepEqual(r.pairs, [{ a: P, b: Q, days: INTEGRITY.HANDOFF.MIN_DAYS }]);
  });

  test("worst case — every end voluntary, aligned to the wipes: bounded time and memory; schedules give no edge", () => {
    const s = world(false);
    const r = measure(s);
    console.log(`[handoff scale] all voluntary: ${ACCOUNTS} accounts, ${s.length} sessions: ${Math.round(r.ms)} ms, heap +${Math.round(r.heapMb)} MB, ${r.pairs.length} pairs`);
    assert.ok(r.pairs.some((p) => p.a === P && p.b === Q), "the real handoff");
    assert.equal(r.pairs.length, 1, "neighbouring slots take turns with many accounts: MAX_PARTNERS drops them");
    assert.ok(r.ms < 30_000, `${Math.round(r.ms)} ms — inside the nightly budget`);
  });

  test("MAX_PARTNERS: one person on up to 1 + MAX_PARTNERS accounts is still seen", () => {
    const alts = Array.from({ length: INTEGRITY.HANDOFF.MAX_PARTNERS + 1 }, (_, i) => uid(8_000_000 + i));
    const s: Session[] = [];
    for (let d = 0; d < INTEGRITY.HANDOFF.MIN_DAYS; d++) {
      let t = D0 + d * DAY + 10 * 3_600_000;
      // Every account takes over from every other one on some day: a ring rotated each day.
      for (let k = 0; k < alts.length; k++) {
        const who = alts[(k + d) % alts.length]!;
        s.push({ userId: who, start: t, end: t + 10 * MIN });
        t += 11 * MIN;
      }
    }
    const pairs = handoffPairs(s, INTEGRITY.HANDOFF.GAP_MS, 1);
    assert.ok(pairs.length > 0);
    assert.ok(pairs.every((p) => alts.includes(p.a) && alts.includes(p.b)));
  });
});

describe("A-1 / A-13 from account links", () => {
  test("a linked pair is named by its strongest evidence; a merged pair is no finding", () => {
    const d = altLinkDraft({ lo: A, hi: B, weight: 5, evidence: [{ signal: "visitor", detail: "x", source: "s" }, { signal: "wallet_root", detail: "R", source: "w" }] }, "s1");
    assert.equal(d?.detector, "wallet_root");
    assert.equal(d?.windowKey, "s:s1");
    assert.equal(d?.subjectId, `${A}:${B}`);
    assert.equal(altLinkDraft({ lo: A, hi: B, weight: 3, evidence: [{ signal: "dev_h", detail: "2d", source: "m" }] }, "s1")?.detector, "alt_link");
    assert.equal(altLinkDraft({ lo: A, hi: B, weight: 3, evidence: [{ signal: "merge", detail: "merged", source: "users" }] }, "s1"), null);
    // One player's two ids share the device and the visitor cookie as a matter of course: still no finding
    // (an open flag would refuse the primary's next merge).
    const merged = [{ signal: "merge", detail: "merged", source: "users" }, { signal: "dev_h", detail: "9d", source: "session_marks" }, { signal: "visitor", detail: "3d", source: "session_marks" }] as const;
    assert.equal(altLinkDraft({ lo: A, hi: B, weight: 8, evidence: merged }, "s1"), null);
  });
  test("staff_link flags the non-staff side of a pair with staff; staff–staff and strangers are quiet", () => {
    const pairs = [
      { lo: A, hi: B, weight: 3, evidence: [{ signal: "dev_h" as const, detail: "", source: "" }] },
      { lo: A, hi: C, weight: 3, evidence: [{ signal: "dev_h" as const, detail: "", source: "" }] },
    ];
    const out = staffLinkDrafts(pairs, new Set([A, C]), "s1");
    assert.deepEqual(out.map((d) => [d.detector, d.subjectId, d.evidence.staff]), [["staff_link", B, A]]);
  });
});

describe("A-2 pvp_matrix / passive_victim", () => {
  const kill = (kg: string, vg: string | null, o: Partial<KillRow> = {}): KillRow => ({ killerId: A, victimId: B, killerGuild: kg, victimGuild: vg, victimShots: 3, victimDmg: 20, ...o });
  test("more than GUILD_SHARE of a guild's kills from one victim guild (from SHARE_MIN_KILLS on)", () => {
    const n = INTEGRITY.A2.SHARE_MIN_KILLS;
    const farmed = Math.floor(n * INTEGRITY.A2.GUILD_SHARE) + 1;
    const kills = [...Array.from({ length: farmed }, () => kill(G1, G2)), ...Array.from({ length: n - farmed }, () => kill(G1, G3))];
    const out = pvpMatrixDrafts(kills, "w:x", "s1").filter((d) => d.evidence.kind === "share");
    assert.ok(out.some((d) => d.subjectId === `${G1}>${G2}` && d.side === "killer"));
    assert.deepEqual(pvpMatrixDrafts(kills.slice(0, n - 1), "w:x", "s1").filter((d) => d.evidence.kind === "share"), [], "below the minimum sample");
  });
  test("mutual kills ≥ MUTUAL_KILLS with a ratio within RATIO_MIN…RATIO_MAX; a one-sided war is not a trade", () => {
    const half = INTEGRITY.A2.MUTUAL_KILLS / 2;
    const trade = [...Array.from({ length: half }, () => kill(G1, G2)), ...Array.from({ length: half }, () => kill(G2, G1))];
    assert.ok(pvpMatrixDrafts(trade, "w:x", "s1").some((d) => d.evidence.kind === "mutual"));
    const war = [...Array.from({ length: 9 }, () => kill(G1, G2)), kill(G2, G1), kill(G2, G1)];
    assert.ok(!pvpMatrixDrafts(war, "w:x", "s1").some((d) => d.evidence.kind === "mutual"));
  });
  test("passive victim: deaths without a shot or damage to one guild ≥ A5.PER_PAIR_WEEK (victim side)", () => {
    const passive = Array.from({ length: INTEGRITY.A5.PER_PAIR_WEEK }, () => kill(G1, G2, { victimShots: 0, victimDmg: 0 }));
    const out = passiveVictimDrafts(passive, "w:x", "s1");
    assert.equal(out.length, 1);
    assert.equal(out[0]!.side, "victim");
    // The flag hangs on the victim's side only (GS §8.1): the killers are evidence, never the flag's accounts.
    assert.deepEqual(out[0]!.userIds, [passive[0]!.victimId]);
    assert.deepEqual(out[0]!.evidence.killers, [passive[0]!.killerId]);
    assert.deepEqual(passiveVictimDrafts([...passive.slice(1), kill(G1, G2)], "w:x", "s1"), []);
  });
});

describe("A-9 ration_min, A-10 void_rate, A-11 bot_stats", () => {
  const exit = (day: number, o: Partial<ExitRow> = {}): ExitRow => ({ userId: A, at: D0 + day * DAY + 12 * 3_600_000, onMapMs: 8.5 * MIN, extracted: 0, dmg: 0, telemetry: null, ...o });
  test("ration_min: DAYS days in a row with one 8–9 min session without loot and damage", () => {
    const run = Array.from({ length: INTEGRITY.A9.DAYS }, (_, d) => exit(d));
    assert.equal(rationMinDrafts(run, "w:x", "s1").length, 1);
    assert.deepEqual(rationMinDrafts([...run.slice(0, 2), ...run.slice(3)], "w:x", "s1"), [], "a gap day breaks the run");
    assert.deepEqual(rationMinDrafts([...run, exit(2, { onMapMs: 30 * MIN })], "w:x", "s1"), [], "a second session that day breaks it");
    assert.deepEqual(rationMinDrafts(run.map((e) => ({ ...e, dmg: 5 })), "w:x", "s1"), []);
  });
  test("void_rate: VOIDS voided entries or DISCONNECTS disconnects after damage", () => {
    const t = (dc: number): ExitTelemetry => ({ v: 1, inputs: 0, msgs: 0, inputSigmaMs: 0, inputSpanMs: 0, aimDistinct: 0, reactions: 0, reactionMedianMs: 0, acc: [], activeMs: 0, dcAfterHit: dc, route: [] });
    assert.equal(voidRateDrafts([{ userId: A, n: INTEGRITY.A10.VOIDS }], [], "w:x", "s1").length, 1);
    assert.equal(voidRateDrafts([{ userId: A, n: INTEGRITY.A10.VOIDS - 1 }], [], "w:x", "s1").length, 0);
    assert.equal(voidRateDrafts([], [exit(0, { telemetry: t(INTEGRITY.A10.DISCONNECTS - 1) }), exit(1, { telemetry: t(1) })], "w:x", "s1").length, 1);
  });
  test("bot_stats: inhuman reactions, a metronome input, a 14-hour day, a replayed route", () => {
    const base: ExitTelemetry = { v: 1, inputs: 9000, msgs: 9000, inputSigmaMs: 6, inputSpanMs: 600_000, aimDistinct: 120, reactions: 0, reactionMedianMs: 0, acc: [], activeMs: 600_000, dcAfterHit: 0, route: [] };
    const human = [exit(0, { onMapMs: 20 * MIN, telemetry: { ...base, reactions: 30, reactionMedianMs: 320 } })];
    assert.deepEqual(botStatsDrafts(human, "w:x", "s1"), []);
    const fast = [exit(0, { telemetry: { ...base, reactions: INTEGRITY.A11.REACTION_FIGHTS, reactionMedianMs: INTEGRITY.A11.REACTION_MS - 30 } })];
    assert.ok(botStatsDrafts(fast, "w:x", "s1")[0]!.evidence.reaction);
    // σ between presses on the client's sample clock: a timer presses every N samples exactly.
    const metronome = [exit(0, { telemetry: { ...base, presses: 600, pressSigmaMs: 0, pressSpanMs: INTEGRITY.A11.INPUT_SPAN_MS } })];
    assert.ok(botStatsDrafts(metronome, "w:x", "s1")[0]!.evidence.inputSigma);
    // An even arrival alone (a steady line, an honest client's fixed sample rate) is evidence, not a flag.
    const steadyLine = [exit(0, { telemetry: { ...base, inputSigmaMs: 0.2, inputSpanMs: INTEGRITY.A11.INPUT_SPAN_MS, presses: 600, pressSigmaMs: 180, pressSpanMs: INTEGRITY.A11.INPUT_SPAN_MS } })];
    assert.deepEqual(botStatsDrafts(steadyLine, "w:x", "s1"), []);
    const shortRun = [exit(0, { telemetry: { ...base, presses: 20, pressSigmaMs: 0, pressSpanMs: INTEGRITY.A11.INPUT_SPAN_MS - 1 } })];
    assert.deepEqual(botStatsDrafts(shortRun, "w:x", "s1"), [], "under INPUT_SPAN_MS of presses");
    const marathon = Array.from({ length: INTEGRITY.A11.DAY_SESSIONS }, () => exit(0, { onMapMs: MIN }));
    assert.ok(botStatsDrafts(marathon, "w:x", "s1")[0]!.evidence.days);
    const path = Array.from({ length: INTEGRITY.A11.ROUTE_MIN_CELLS }, (_, i) => i * 7);
    const replays = Array.from({ length: INTEGRITY.A11.ROUTE_REPEATS + 1 }, (_, k) => exit(0, { at: D0 + k * MIN, onMapMs: MIN, telemetry: { ...base, route: path } }));
    assert.ok(botStatsDrafts(replays, "w:x", "s1")[0]!.evidence.route);
    assert.deepEqual(botStatsDrafts(replays.slice(0, INTEGRITY.A11.ROUTE_REPEATS), "w:x", "s1"), [], "one favourite path short of ROUTE_REPEATS");
  });
  test("bot_stats: an account week at ACCOUNT_WEEK_MAX (P-11), with or without exits in the window", () => {
    const cap = { userId: B, week: "2026-10-12", counted: SEASON_RULES.ACCOUNT_WEEK_MAX, zeroed: 0 };
    const out = botStatsDrafts([], "w:x", "s1", [cap]);
    assert.equal(out.length, 1);
    assert.deepEqual(out[0]!.evidence.accountWeekMax, [{ week: "2026-10-12", counted: SEASON_RULES.ACCOUNT_WEEK_MAX, zeroed: 0 }]);
    assert.deepEqual(botStatsDrafts([], "w:x", "s1", [{ ...cap, counted: SEASON_RULES.ACCOUNT_WEEK_MAX - 1 }]), [], "below the ceiling");
    assert.equal(botStatsDrafts([], "w:x", "s1", [{ ...cap, counted: 10, zeroed: 3 }]).length, 1, "rows WP-11 zeroed at the ceiling");
  });
});

describe("A-11 route repeat at scale", () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  /** A walk of `n` distinct cells around a start (the shape sim/telemetry.ts sends). */
  const walk = (n: number, span = 24): number[] => {
    const out: number[] = [];
    const seen = new Set<number>();
    let r = Math.floor(rnd() * span);
    let c = Math.floor(rnd() * span);
    const want = Math.min(n, (span + 1) * (span + 1));
    while (out.length < want) {
      r = Math.max(0, Math.min(span, r + Math.floor(rnd() * 3) - 1));
      c = Math.max(0, Math.min(span, c + Math.floor(rnd() * 3) - 1));
      const cell = r * 4096 + c;
      if (!seen.has(cell)) {
        seen.add(cell);
        out.push(cell);
      }
    }
    return out;
  };
  test("the fast compare equals the rules book's routeRepeat (distinct cells, and the DP fallback)", () => {
    for (let k = 0; k < 400; k++) {
      // A small area: two walks share many cells, in all kinds of orders.
      const a = walk(1 + Math.floor(rnd() * 40), 6);
      const b = rnd() < 0.3 ? [...a].sort(() => rnd() - 0.5).slice(0, 1 + Math.floor(rnd() * a.length)) : walk(1 + Math.floor(rnd() * 40), 6);
      assert.equal(routeRepeatFast(prepareRoute(a), prepareRoute(b)), routeRepeat(a, b));
    }
    const dup = [1, 2, 1, 3];
    assert.equal(prepareRoute(dup).pos, null);
    assert.equal(routeRepeatFast(prepareRoute(dup), prepareRoute([1, 1, 3])), routeRepeat(dup, [1, 1, 3]));
    assert.equal(routeRepeatFast(prepareRoute([]), prepareRoute([1])), 0);
  });
  test("a week of 1 500 busy players stays well inside the nightly budget (the web process is not blocked for long)", () => {
    const exits: ExitRow[] = [];
    const t: ExitTelemetry = { v: 1, inputs: 1, msgs: 1, inputSigmaMs: 5, inputSpanMs: 1, aimDistinct: 10, reactions: 0, reactionMedianMs: 0, acc: [], activeMs: 1, dcAfterHit: 0, route: [] };
    for (let u = 0; u < 1_500; u++) for (let k = 0; k < 40; k++) exits.push({ userId: `u${u}`, at: D0 + k * 3_600_000, onMapMs: 10 * MIN, extracted: 1, dmg: 1, telemetry: { ...t, route: walk(INTEGRITY.TELEMETRY.ROUTE_MAX) } });
    const t0 = performance.now();
    botStatsDrafts(exits, "w:x", "s1");
    const ms = performance.now() - t0;
    console.log(`[bot_stats scale] ${exits.length} exits: ${Math.round(ms)} ms`);
    assert.ok(ms < 10_000, `${Math.round(ms)} ms`);
  });
});

describe("A-7 roster_churn", () => {
  const now = D0 + 30 * DAY;
  test("JOINS joins in WINDOW_DAYS outside the guild's first NEW_GUILD_DAYS", () => {
    const old = now - 60 * DAY;
    const joins = Array.from({ length: INTEGRITY.A7.JOINS }, (_, i) => ({ guildId: G1, userId: `u${i}`, at: now - DAY, guildCreatedAt: old }));
    assert.equal(rosterChurnDrafts({ joins, memberships: [], kicks: [], now }, "s1").length, 1);
    const young = joins.map((j) => ({ ...j, guildCreatedAt: now - 3 * DAY }));
    assert.equal(rosterChurnDrafts({ joins: young, memberships: [], kicks: [], now }, "s1").length, 0, "a new guild fills up");
  });
  test("a player in GUILDS_PER_SEASON guilds; kicks of contributors", () => {
    const memberships = [G1, G2, G3].map((g) => ({ userId: A, guildId: g }));
    assert.equal(rosterChurnDrafts({ joins: [], memberships, kicks: [], now }, "s1")[0]!.evidence.kind, "guilds");
    const kicks = [{ guildId: G1, userId: B, at: now - DAY, contributor: true }, { guildId: G1, userId: C, at: now - DAY, contributor: false }];
    const k = rosterChurnDrafts({ joins: [], memberships: [], kicks, now }, "s1");
    assert.deepEqual(k.map((d) => d.userIds), [[]], "the kicked are victims (M-5): evidence, not the flag's accounts");
    assert.deepEqual(k.map((d) => d.evidence.users), [[B]]);
  });
});

describe("event rules (data from WP-8 / WP-10 / WP-12), on their summaries", () => {
  const now = D0 + 10 * DAY;
  test("A-3 coexist: together without damage, a follow-on run, a mixed squad, quiet neighbours", () => {
    const q = (o: object) => ({ eventId: "e1", at: now, a: G1, b: G2, togetherMs: 0, dmgBetween: 0, followMs: null, mixedSquadHeld: false, ...o });
    assert.deepEqual(coexistDrafts([q({ togetherMs: INTEGRITY.A3.TOGETHER_MS })], now, "s1")[0]!.evidence.reasons, ["together"]);
    assert.deepEqual(coexistDrafts([q({ followMs: INTEGRITY.A3.FOLLOW_MS })], now, "s1")[0]!.evidence.reasons, ["follow"]);
    assert.deepEqual(coexistDrafts([q({ togetherMs: INTEGRITY.A3.TOGETHER_MS, dmgBetween: 50 })], now, "s1"), [], "they fought");
    const quiet = Array.from({ length: INTEGRITY.A3.NEIGHBOR_EVENTS }, (_, i) => q({ eventId: `e${i}` }));
    assert.deepEqual(coexistDrafts(quiet, now, "s1")[0]!.evidence.reasons, ["neighbours"]);
  });
  test("A-4 afk_hold: ROUNDS idle rounds in a row", () => {
    const r = (round: number, shots = 0, movedPx = 10) => ({ eventId: "e", userId: A, round, shots, movedPx });
    assert.equal(afkHoldDrafts(Array.from({ length: INTEGRITY.A4.ROUNDS }, (_, i) => r(i)), now, "s1").length, 1);
    const broken = Array.from({ length: INTEGRITY.A4.ROUNDS }, (_, i) => r(i, i === 2 ? 1 : 0));
    assert.equal(afkHoldDrafts(broken, now, "s1").length, 0);
  });
  test("A-5 feeder, A-6 uncontested, A-8 ground pickup, A-12 late spike, A-13 transit", () => {
    const t = Array.from({ length: INTEGRITY.A5.PER_PAIR_WEEK }, () => ({ killerGuild: G1, victimId: B, victimDmgToSide: 0, at: now - DAY }));
    assert.equal(feederDrafts(t, now, "s1").length, 1);
    assert.equal(feederDrafts(t.map((x) => ({ ...x, victimDmgToSide: 5 })), now, "s1").length, 0);
    assert.equal(uncontestedDrafts([{ guildId: G1, week: "2026-10-05", points: 100, uncontested: 51 }], "s1").length, 1);
    assert.equal(uncontestedDrafts([{ guildId: G1, week: "2026-10-05", points: 100, uncontested: 50 }], "s1").length, 0);
    assert.equal(groundPickupDrafts([{ userId: A, units: 10, ground: 3 }], now, "s1").length, 1);
    assert.equal(groundPickupDrafts([{ userId: A, units: 10, ground: 2 }], now, "s1").length, 0);
    const end = now;
    const early = [10, 12, 8].map((bp, i) => ({ guildId: G1, userId: B, bp, at: end - 10 * DAY + i }));
    const late = { guildId: G1, userId: A, bp: 10 * INTEGRITY.A12.MEDIAN_MULT + 1, at: end - 3_600_000 };
    assert.deepEqual(lateSpikeDrafts([...early, late], end, "s1")[0]!.userIds, [A]);
    assert.equal(lateSpikeDrafts([...early, { ...late, bp: 10 * INTEGRITY.A12.MEDIAN_MULT }], end, "s1").length, 0);
    assert.equal(transitDrafts([{ hopId: "h", userId: A, missing: 1, extra: 0 }, { hopId: "h2", userId: B, missing: 0, extra: 0 }], now, "s1").length, 1);
  });
  test("A-15 sparring: qualified sides, all damage in one window, no deaths, quotas carried, small exchange — PER_PAIR times", () => {
    const e = (i: number, o: Partial<SparringSummary> = {}): SparringSummary => ({
      eventId: `e${i}`, at: now - i * DAY, a: G1, b: G2, qualified: true, dmgSpanMs: INTEGRITY.A15.WINDOW_MS, deathsBetween: 0,
      quotaShareA: INTEGRITY.A15.QUOTA_SHARE, quotaShareB: 0.9, exchanged: INTEGRITY.A15.DMG_MULT * SEASON_RULES.CONTEST_DMG, ...o,
    });
    assert.equal(sparringEvent(e(0)), true);
    assert.equal(sparringEvent(e(0, { deathsBetween: 1 })), false);
    assert.equal(sparringEvent(e(0, { qualified: false })), false);
    assert.equal(sparringEvent(e(0, { exchanged: INTEGRITY.A15.DMG_MULT * SEASON_RULES.CONTEST_DMG + 1 })), false);
    const three = Array.from({ length: INTEGRITY.A15.PER_PAIR }, (_, i) => e(i));
    assert.equal(sparringDrafts(three, now, "s1").length, 1);
    assert.equal(sparringDrafts([...three.slice(1), e(INTEGRITY.A15.WINDOW_DAYS + 1)], now, "s1").length, 0, "outside the window");
  });
});

test("the registry runs every detector once", () => {
  const names = DETECTOR_LIST.map((d) => d.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of ["alt_link", "staff_link", "pvp_matrix", "passive_victim", "roster_churn", "ration_min", "void_rate", "bot_stats", "coexist", "afk_hold", "feeder", "uncontested_share", "ground_pickup", "late_spike", "transit_conservation", "sparring", "sister_guilds"]) {
    assert.ok(names.includes(n as never), n);
  }
});

describe("crowds, crashes, sisters, GPU (pure)", () => {
  test("a crowd flag lists its accounts and says whether its edges were written", () => {
    const [small, big] = crowdDrafts(
      [
        { kind: "funder", label: "F1", accounts: INTEGRITY.CROWD.REVIEW_FROM + 1, userIds: [A, B] },
        { kind: "dev", label: "dev#abcd", accounts: INTEGRITY.CROWD.EDGE_MAX + 1, userIds: [C] },
      ],
      "s1",
    );
    assert.equal(small!.subjectKind, "group");
    assert.equal(small!.subjectId, "crowd:funder:F1");
    assert.equal(small!.evidence.edges, true);
    assert.equal(big!.evidence.edges, false, "above EDGE_MAX only the flag links them");
    assert.equal(small!.windowKey, "s:s1");
  });
  test("a crash flags the account whose message came last in the window; the others are evidence", () => {
    const at = D0 + 5 * DAY;
    const r = {
      server: "gs",
      at,
      kind: "process" as const,
      matchId: null,
      error: "TypeError: x",
      senders: [
        { userId: A, matchId: G1, lastAt: at - 3_000, msgs: 2, type: "inv_move" },
        { userId: B, matchId: G1, lastAt: at - 200, msgs: 1, type: "inv_drop" },
        { userId: C, matchId: G1, lastAt: at - INTEGRITY.A10.CRASH_AFTER_MSG_MS - 1, msgs: 1, type: "interact" },
      ],
    };
    const d = crashDraft(r, "s1")!;
    assert.equal(d.detector, "crash_after_msg");
    assert.deepEqual(d.userIds, [B]);
    assert.equal(d.subjectId, `${B}@crash:${at}`);
    assert.deepEqual((d.evidence.others as Array<{ userId: string }>).map((o) => o.userId), [A], "outside the window: not even evidence");
    assert.equal(crashDraft({ ...r, senders: [r.senders[2]!] }, "s1"), null);
  });
  test("sister pairs: a Z-9 flag per sister pair, on the season window", () => {
    const run = {
      roster: "t21" as const,
      notes: [],
      pairs: [
        { a: G1, b: G2, tagA: "AA", tagB: "BB", handoffPairs: SEASON_RULES.Z9.HANDOFF_PAIRS, sharedWalletRoots: 0, mixedSquadShare: 0, linkedPairs: 3, sister: true },
        { a: G1, b: G3, tagA: "AA", tagB: "CC", handoffPairs: 1, sharedWalletRoots: 0, mixedSquadShare: 0.01, linkedPairs: 1, sister: false },
      ],
    };
    const out = sisterDrafts(run, "s1");
    assert.equal(out.length, 1);
    assert.equal(out[0]!.subjectId, `${G1}:${G2}`);
    assert.equal(out[0]!.evidence.roster, "t21");
  });
  test("the GPU renderer is read from a given context only (unmasked when allowed)", () => {
    const gl = { RENDERER: 1, getExtension: (n: string) => (n === "WEBGL_debug_renderer_info" ? { UNMASKED_RENDERER_WEBGL: 2 } : null), getParameter: (p: number) => (p === 2 ? "Apple GPU\u0001" : "WebKit WebGL") };
    assert.equal(rendererOf(gl), "Apple GPU");
    assert.equal(rendererOf({ ...gl, getExtension: () => null }), "WebKit WebGL");
    assert.equal(rendererOf(null), "");
    assert.equal(rendererOf({ ...gl, getParameter: () => { throw new Error("lost"); } }), "");
  });
});
