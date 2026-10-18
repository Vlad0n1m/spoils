import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EDGE_SLOTS,
  EVAC,
  GATE,
  GATE_DENY_FALLBACK,
  GATE_DENY_LABEL,
  GATE_FLAG_LABEL,
  GATE_STATE,
  GATE_STATE_LABEL,
  GATES_STALE_LABEL,
  GEN,
  NPC_TILE,
  OPEN_LEVEL,
  SEAT,
  TILE,
  TILE_TIERS,
  capLeftBucket,
  encodeGates,
  NEWBIE,
  SERVER,
  firstCrossingSteps,
  fmtCountdown,
  fmtThousands,
  fmtPct,
  freeKitLimitLabel,
  gateDenyLabel,
  gateKitCents,
  gateLabel,
  gateReadyLabel,
  loadBucket,
  newServerLabel,
  noFreeExtractHint,
  openLevelForP75,
  parseGates,
  serverPickErrorLabel,
  sideSeatCap,
  tierName,
  tileSeatCap,
  wipeWarnLabels,
  wipeWarnState,
  type GateEntry,
} from "./world-rules.js";

test("world rules: the hexagon is inscribed in the 16-block square (HW §2.1)", () => {
  const { CX, CY, R, A } = TILE.HEX;
  assert.equal(TILE.SIZE, TILE.BLOCKS * TILE.BLOCK);
  assert.equal(CX * 2, TILE.SIZE);
  assert.equal(CY * 2, TILE.SIZE);
  // Vertices at x 40 / 16 344, edges N / S at y 1 132 / 15 252.
  assert.equal(CX - R, 40);
  assert.equal(CX + R, 16_344);
  assert.equal(CY - A, 1_132);
  assert.equal(CY + A, 15_252);
  // A is the apothem of R, rounded to a pixel.
  assert.equal(A, Math.round((R * Math.sqrt(3)) / 2));
  // 165 blocks², 65 % of the square.
  const area = (3 * R * A) / (TILE.BLOCK * TILE.BLOCK);
  assert.ok(Math.abs(area - TILE.HEX_AREA_BLOCKS2) < 1, `area ${area}`);
  assert.ok(Math.abs(area / (TILE.BLOCKS * TILE.BLOCKS) - 0.65) < 0.01);
});

test("world rules: gate centres are the middles of the hex edges, on the boundary in integers (HW §2.2)", () => {
  const { CX, CY, R, A } = TILE.HEX;
  // Flat-top vertices clockwise from the east one.
  const v = [
    [CX + R, CY], [CX + R / 2, CY + A], [CX - R / 2, CY + A], [CX - R, CY], [CX - R / 2, CY - A], [CX + R / 2, CY - A],
  ];
  // Slot → the two vertices of its edge.
  const edgeVerts: Record<number, [number, number]> = { 0: [4, 5], 1: [5, 0], 2: [0, 1], 3: [1, 2], 4: [2, 3], 5: [3, 4] };
  assert.deepEqual(TILE.EDGES.map((e) => e.slot), [...EDGE_SLOTS]);
  for (const e of TILE.EDGES) {
    const [a, b] = edgeVerts[e.slot]!;
    assert.equal(e.gateX, (v[a]![0]! + v[b]![0]!) / 2, `slot ${e.slot} x`);
    assert.equal(e.gateY, (v[a]![1]! + v[b]![1]!) / 2, `slot ${e.slot} y`);
    const dx = Math.abs(e.gateX - CX);
    const dy = Math.abs(e.gateY - CY);
    assert.ok(dy <= A);
    assert.ok(2 * A * dx + R * dy <= 2 * A * R);
    // On the boundary: one of the two half-plane tests is tight.
    assert.ok(dy === A || 2 * A * dx + R * dy === 2 * A * R, `slot ${e.slot} on the edge`);
  }
  // Opposite slots are opposite directions: crossing e lands at (e + 3) % 6 of the neighbour.
  for (const e of TILE.EDGES) {
    const o = TILE.EDGES[(e.slot + 3) % 6]!;
    assert.equal(e.dq + o.dq, 0);
    assert.equal(e.dr + o.dr, 0);
  }
  assert.match("hex/s1a/-2/3", new RegExp(TILE.MAP_ID_RE));
  assert.doesNotMatch("hex/s1a/2", new RegExp(TILE.MAP_ID_RE));
});

test("world rules: cycle grid and phases (HW §3)", () => {
  assert.equal(TILE.PHASES * TILE.PHASE_STEP_MS, TILE.CYCLE_MS);
  assert.ok(TILE.LOBBY_ENTRY_CLOSE_MS < TILE.AUTO_PICK_MIN_LEFT_MS);
  assert.ok(GATE.CLOSE_MS < GATE.WARN_MS);
  // Warnings are strictly decreasing and the gate closes exactly at the 3-minute warning.
  for (let k = 1; k < TILE.WARN_AT_S.length; k++) assert.ok(TILE.WARN_AT_S[k]! < TILE.WARN_AT_S[k - 1]!);
  assert.ok((TILE.WARN_AT_S as readonly number[]).includes(GATE.CLOSE_MS / 1000));
});

test("world rules: open levels by p75 of active players (HW §4)", () => {
  assert.equal(openLevelForP75(0), 0);
  assert.equal(openLevelForP75(23), 0);
  assert.equal(openLevelForP75(24), 1);
  assert.equal(openLevelForP75(79), 1);
  assert.equal(openLevelForP75(80), 2);
  assert.equal(openLevelForP75(159), 2);
  assert.equal(openLevelForP75(160), 3);
  assert.equal(openLevelForP75(Number.NaN), 0);
  assert.equal(OPEN_LEVEL.LEVELS[0]!.tiles.length, OPEN_LEVEL.TILE_COUNT[0]);
  // Sector order A → C → B.
  assert.deepEqual(OPEN_LEVEL.LEVELS.map((l) => l.sectors.join("")), ["", "A", "AC", "ABC"]);
});

test("world rules: seats, side share and the runtime reserve for humans (HW §6.5, §7.4)", () => {
  assert.deepEqual([2, 3, 4].map((t) => sideSeatCap(t as 2 | 3 | 4)), [12, 10, 8]);
  for (const t of TILE_TIERS) {
    const row = NPC_TILE.TIERS[t];
    assert.equal(row.humanReserve, NPC_TILE.HUMAN_RESERVE_PER_SEAT * tileSeatCap(t, true), `T${t} reserve`);
    // Worst case: garrison cap + event reserve within the runtimes left for NPCs.
    assert.ok(row.npcCap <= NPC_TILE.RUNTIMES - NPC_TILE.RUNTIME_HEADROOM - row.humanReserve, `T${t} npcCap`);
    assert.ok(row.garrison + row.eventReserve <= row.npcCap, `T${t} garrison + reserve ≤ npcCap`);
    assert.equal(Object.values(row.mix).reduce((s: number, v) => s + (v as number), 0), 100);
  }
  assert.equal(tileSeatCap(1), SEAT.CAP.T1_GATE);
  assert.equal(tileSeatCap(4, true), 20);
  assert.equal(gateKitCents(1), 0);
  assert.equal(gateKitCents(2), 0);
  assert.equal(gateKitCents(3), 300);
  assert.equal(gateKitCents(4), 600);
});

test("world rules: gates string round-trips and goes stale (HW §7.2)", () => {
  const gates: GateEntry[] = [
    { slot: 3, st: GATE_STATE.WARN, destWipeS: 2_412, load: 2 },
    { slot: 0, st: GATE_STATE.OPEN, destWipeS: 1_872, load: 0 },
    { slot: 5, st: GATE_STATE.SEALED, destWipeS: 0, load: 4 },
  ];
  const s = encodeGates(600, gates);
  assert.equal(s, "600|0,0,1872,0;3,1,2412,2;5,4,0,4");
  const p = parseGates(s, 604_000);
  assert.equal(p.stampS, 600);
  assert.equal(p.stale, false);
  assert.deepEqual(p.gates, [...gates].sort((a, b) => a.slot - b.slot));
  // Stale after GATE.STALE_MS of the room clock.
  assert.equal(parseGates(s, 600_000 + GATE.STALE_MS).stale, false);
  assert.equal(parseGates(s, 600_000 + GATE.STALE_MS + 1).stale, true);
  assert.equal(parseGates(s, Number.NaN).stale, true);
  // Garbage is skipped, never thrown; a slot appears once.
  const g = parseGates("12|0,0,5,1;9,0,1,1;0,1,6,1;x;2,8,1,1;4,7,99,3", 12_000);
  assert.deepEqual(g.gates.map((x) => x.slot), [0, 4]);
  assert.equal(g.gates[0]!.st, GATE_STATE.OPEN);
  for (const bad of ["", "|", "abc|0,0,1,1", "-1|0,0,1,1", "x".repeat(600)]) {
    const q = parseGates(bad, 0);
    assert.equal(q.gates.length, 0);
    assert.equal(q.stale, true);
  }
});

test("world rules review fix: encodeGates writes only what parseGates reads back", () => {
  const s = encodeGates(10, [
    { slot: 2, st: GATE_STATE.OPEN, destWipeS: 900, load: 2.6 as GateEntry["load"] },
    { slot: 1, st: GATE_STATE.OPEN, destWipeS: 900, load: 7 as GateEntry["load"] },
    { slot: 2, st: GATE_STATE.SEALED, destWipeS: 1, load: 0 },
    { slot: 6 as GateEntry["slot"], st: GATE_STATE.OPEN, destWipeS: 1, load: 0 },
    { slot: 3, st: 9 as GateEntry["st"], destWipeS: 1, load: 0 },
    { slot: 4, st: GATE_STATE.OPEN, destWipeS: -5, load: Number.NaN as GateEntry["load"] },
  ]);
  assert.equal(s, "10|1,0,900,4;2,0,900,2;4,0,0,0");
  // A float or out-of-range load used to drop the whole gate on the client.
  assert.deepEqual(parseGates(s, 10_000).gates.map((g) => [g.slot, g.load]), [[1, 4], [2, 2], [4, 0]]);
});

test("world rules: map buckets and wipe warnings (HW §12)", () => {
  assert.equal(loadBucket(0, 24), 0);
  assert.equal(loadBucket(1, 24), 1);
  assert.equal(loadBucket(4, 24), 2);
  assert.equal(loadBucket(10, 24), 3);
  assert.equal(loadBucket(17, 24), 4);
  assert.equal(loadBucket(5, 0), 0);
  assert.equal(capLeftBucket(300, 0), 5);
  assert.equal(capLeftBucket(300, 158), 3);
  assert.equal(capLeftBucket(300, 299), 1);
  assert.equal(capLeftBucket(300, 300), 0);
  assert.equal(capLeftBucket(0, 0), 0);
  assert.equal(wipeWarnState(23 * 60_000), "calm");
  assert.equal(wipeWarnState(600_000), "warn10");
  assert.equal(wipeWarnState(300_000), "warn5");
  assert.equal(wipeWarnState(179_000), "warn3");
  assert.equal(wipeWarnState(60_000), "warn1");
  assert.equal(wipeWarnState(9_000), "final");
  assert.equal(wipeWarnState(0), "mia");
});

test("world rules: POI recipes pair each zone's tier with its size, boss next to the right zone (HW §6.3)", () => {
  // The HW §6.3 table read zone by zone: [tier, size, at] and the boss zone.
  const want: Record<number, { zones: Array<[number, number, string]>; boss: string | null; bossTier: number | null }> = {
    1: { zones: [[2, 4.4, "centre"], [1, 3.0, "corner"], [1, 3.0, "corner"], [1, 3.0, "corner"], [1, 3.0, "corner"], [2, 3.0, "corner"]], boss: null, bossTier: null },
    2: { zones: [[3, 3.2, "corner"], [2, 3.0, "corner"], [2, 3.0, "corner"], [2, 2.6, "corner"], [2, 2.6, "corner"], [2, 2.6, "corner"]], boss: "warden", bossTier: 3 },
    3: { zones: [[4, 3.2, "corner"], [3, 3.0, "corner"], [3, 3.0, "corner"], [3, 3.0, "corner"], [2, 2.6, "corner"]], boss: "foreman", bossTier: 4 },
    4: { zones: [[4, 3.2, "corner"], [4, 3.2, "corner"], [3, 3.0, "corner"], [3, 3.0, "corner"]], boss: "commander", bossTier: 4 },
  };
  const tierLists: Record<number, number[]> = { 1: [1, 1, 1, 1, 2, 2], 2: [2, 2, 2, 2, 2, 3], 3: [2, 3, 3, 3, 4], 4: [3, 3, 4, 4] };
  const cls = (size: number): string | null => {
    for (const [k, [lo, hi]] of Object.entries(GEN.ZONE_SIZES)) if (size >= lo! && size <= hi!) return k;
    return null;
  };
  for (const t of TILE_TIERS) {
    const r = GEN.RECIPES[t];
    const w = want[t]!;
    assert.deepEqual(r.zones.map((z) => [z.tier, z.size, z.at]), w.zones, `T${t} zones`);
    assert.equal(r.pois, r.zones.length, `T${t} pois`);
    assert.deepEqual(r.zones.map((z) => z.tier).sort(), tierLists[t], `T${t} zone tiers`);
    assert.equal(r.boss, w.boss, `T${t} boss`);
    const bossZones = r.zones.filter((z) => z.boss);
    assert.equal(bossZones.length, w.boss ? 1 : 0, `T${t} one boss zone`);
    if (w.bossTier !== null) assert.equal(bossZones[0]!.tier, w.bossTier, `T${t} boss next to its zone tier`);
    // One zone per hex corner (six corners); only T1 has the centre zone, and it is the only L.
    assert.ok(r.zones.filter((z) => z.at === "corner").length <= 6);
    for (const z of r.zones) {
      const c = cls(z.size);
      assert.ok(c !== null, `T${t} size ${z.size} in a class`);
      assert.equal(c === "L", z.at === "centre", `T${t} L only in the centre`);
    }
    assert.equal(r.zones.some((z) => z.at === "centre"), t === 1);
  }
});

test("world rules: yard base and extract naming (HW §6.6, §8.1)", () => {
  assert.deepEqual(GEN.SITE_BASE.GROUND, ["GRAVEL", "CONCRETE"]);
  assert.equal(GEN.SITE_BASE.FENCE_PASSES, 4);
  assert.equal(GEN.SITE_BASE.COVERS, 6);
  assert.ok(GEN.SITE_BASE.PASS_MIN_PX >= GEN.SITE_CORRIDOR_MIN_PX);
  assert.equal(EVAC.E12_CLEAR_PX, GATE.CLEAR.EVACS);
  assert.equal(EVAC.EARLY_CLOSE_MS, 5 * 60_000);
});

test("world rules: gate labels carry their numbers from the rules (HW §7.2)", () => {
  assert.equal(fmtCountdown(30_000), "0:30");
  assert.equal(fmtCountdown(13_001), "0:14");
  assert.equal(fmtCountdown(31 * 60_000 + 12_000), "31:12");
  assert.equal(fmtCountdown(-5), "0:00");
  assert.equal(fmtCountdown(Number.NaN), "0:00");
  // The three refusals with numbers.
  assert.equal(gateDenyLabel("kit_light", { tier: 3, stakeCents: 240 }), "Kit too light for T3 · 240/300");
  assert.equal(gateDenyLabel("kit_light", { tier: 4, stakeCents: 512.7 }), "Kit too light for T4 · 512/600");
  assert.equal(gateDenyLabel("guild_limit", { tier: 4, held: 8 }), "Guild limit on this tile 8/8");
  assert.equal(gateDenyLabel("guild_limit", { tier: 2 }), "Guild limit on this tile 12/12");
  assert.equal(gateDenyLabel("guild_limit", { held: 9, cap: 8 }), "Guild limit on this tile 9/8");
  assert.equal(gateDenyLabel("reserve_cooldown", { waitMs: 30_000 }), "Gate busy — try again in 0:30");
  // Missing numbers: the fallback, never a made-up number or a raw template.
  assert.equal(gateDenyLabel("kit_light", { tier: 3 }), GATE_DENY_FALLBACK.kit_light);
  assert.equal(gateDenyLabel("kit_light", { tier: 2, stakeCents: 100 }), GATE_DENY_FALLBACK.kit_light);
  assert.equal(gateDenyLabel("guild_limit"), GATE_DENY_FALLBACK.guild_limit);
  assert.equal(gateDenyLabel("reserve_cooldown", { waitMs: 0 }), GATE_DENY_FALLBACK.reserve_cooldown);
  for (const d of Object.keys(GATE_DENY_LABEL) as Array<keyof typeof GATE_DENY_LABEL>) {
    const label = gateDenyLabel(d);
    assert.doesNotMatch(label, /[{}]/, `${d}: no raw template`);
    assert.doesNotMatch(label, /\d/, `${d}: no number without context`);
    // Templates only where a fallback exists.
    assert.equal(/\{/.test(GATE_DENY_LABEL[d]), GATE_DENY_FALLBACK[d] !== undefined, `${d}: template ⇔ fallback`);
  }
  // Gate state labels: open / warn with the destination, the rest from GATE_STATE_LABEL, stale first.
  const dest = { name: "Ridgeback", tier: 2 as const };
  const clock = 600_000;
  assert.equal(gateLabel({ slot: 0, st: GATE_STATE.OPEN, destWipeS: 600 + 31 * 60 + 12, load: 1 }, dest, clock), "→ Ridgeback · T2 · 31:12");
  assert.equal(gateLabel({ slot: 0, st: GATE_STATE.WARN, destWipeS: 600 + 6 * 60 + 12, load: 1 }, dest, clock), "→ Ridgeback · T2 · wipes in 6:12");
  assert.equal(gateLabel({ slot: 0, st: GATE_STATE.SEALED, destWipeS: 0, load: 0 }, dest, clock), GATE_STATE_LABEL[GATE_STATE.SEALED]);
  assert.equal(gateLabel({ slot: 0, st: GATE_STATE.OPEN, destWipeS: 2_000, load: 0 }, dest, clock, true), GATES_STALE_LABEL);
  assert.equal(gateReadyLabel(14_000), "Gate ready in 0:14");
  assert.equal(GATE_FLAG_LABEL.FIRST_RAID, "Finish your first raid to travel");
});

test("world labels: formatters and the HW §5.3, §8.5, §8.6, §12.4, §12.5 texts read their numbers from the rules", () => {
  assert.deepEqual([fmtThousands(0), fmtThousands(999), fmtThousands(1_200), fmtThousands(1_234_567), fmtThousands(-4_000), fmtThousands(12.9), fmtThousands(NaN)], ["0", "999", "1,200", "1,234,567", "-4,000", "12", "0"]);
  assert.deepEqual([fmtPct(0.9), fmtPct(0.1), fmtPct(0.2), fmtPct(1)], ["90%", "10%", "20%", "100%"]);
  assert.equal(tierName(2), "T2");
  // §8.5 First crossing and the deep-tier hint (the first tier without a free extract).
  assert.deepEqual(firstCrossingSteps(), ["Cross a gate to a T2 tile with 20+ min left", "Open 2 marked containers", "Come back to a T1 tile and extract"]);
  assert.equal(NEWBIE.FIRST_CROSSING_MIN_LEFT_MS, TILE.AUTO_PICK_MIN_LEFT_MS);
  assert.equal(noFreeExtractHint(), "T2+ tiles have no free extract. Come back through a gate or use an Evac flare.");
  assert.equal(EVAC.BY_TIER[2], "paid");
  // §8.6 free-kit limit, §12.5 footer, §5.3 errors.
  assert.equal(freeKitLimitLabel(12 * 60_000 + 30_000), "Free-kit entries: next in 12:30 — or bring your own gear");
  assert.equal(newServerLabel(), "A new server opens when every server is 90% full.");
  assert.equal(SERVER.NEW_AT_FILL, 0.9);
  assert.equal(serverPickErrorLabel("in_raid", "EU-1"), "Your gear is in a raid on EU-1");
  assert.equal(serverPickErrorLabel("server_full", "EU-2"), "Server is full — try EU-2");
  assert.equal(serverPickErrorLabel("party_elsewhere", "EU-2"), "Your party is on EU-2. Switch?");
  // §12.4 wipe warnings by TILE.WARN_AT_S.
  const w = (s: number) => wipeWarnLabels(s * 1000);
  assert.deepEqual(w(23 * 60 + 14), { state: "calm", pill: "Wipe 23:14", message: null });
  assert.deepEqual(w(600), { state: "warn10", pill: "Wipe 10:00", message: "Wipe in 10 min" });
  assert.equal(w(299).message, "Wipe in 5 min — reach a gate or an extract");
  assert.equal(w(179).message, "Wipe in 2:59 — get out");
  assert.equal(w(60).message, "WIPE IN 1:00 — EVERYTHING ON YOU WILL BE LOST");
  assert.deepEqual(w(7), { state: "final", pill: "7", message: null });
  assert.deepEqual(w(0), { state: "mia", pill: "Wiped", message: "Wiped — MIA" });
  assert.equal(TILE.WARN_AT_S[0] / 60, 10);
});

test("world rules: one number, one place — the tile grid and cycle are the engine's, the maintenance window derives", async () => {
  const W = await import("./world-rules.js");
  const { WORLD } = await import("./constants.js");
  assert.equal(W.TILE.BLOCK, WORLD.BLOCK);
  assert.equal(W.TILE.TERRAIN_CELL, WORLD.TERRAIN_CELL);
  assert.equal(W.TILE.CYCLE_MS, WORLD.CYCLE_MS);
  assert.equal(W.TILE.SIZE, W.TILE.BLOCKS * W.TILE.BLOCK);
  // HW §15: banner 24 h before, the lobby closes 55 min before (one tile cycle + the usual lobby close).
  assert.equal(W.MAINTENANCE.BANNER_BEFORE_MS, 24 * 3_600_000);
  assert.equal(W.MAINTENANCE.LOBBY_CLOSE_BEFORE_MS, 55 * 60_000);
  assert.equal(W.maintenanceLabel(45 * 60_000), "Maintenance in 45:00 — leave through T1");
  assert.equal(W.GATE_STATE_LABEL[W.GATE_STATE.DRAIN], "Maintenance — only toward T1");
  assert.equal(W.fmtUtcClock(Date.UTC(2026, 9, 20, 5, 5)), "05:05");
  assert.deepEqual([0, 2, 4, 9, -1].map(W.paidEvacLeftLabel), ["Evac 0/4", "Evac 2/4", "Evac 4/4", "Evac 4/4", "Evac 0/4"]);
  assert.deepEqual([1, 2, 3, 4, 11, 12, 13, 21, 22, 101].map(W.fmtOrdinal), ["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st", "22nd", "101st"]);
  assert.equal(W.fmtMonthDay(Date.UTC(2027, 0, 8, 23, 59)), "Jan 8");
  assert.equal(W.fmtMonthDay(Date.UTC(2026, 9, 23)), "Oct 23");
});

test("world rules: the drain of a maintenance window opens a gate only one ring inward or T1 ↔ T1, and every tile keeps a way out (HW §15 step 3)", async () => {
  const W = await import("./world-rules.js");
  const { hexLayout, gateNeighbours } = await import("./map/hex/layout.js");
  const L = hexLayout();
  const open = (a: string, b: string) => W.drainGateOpen(L.byKey.get(a)!, L.byKey.get(b)!);
  assert.equal(open("1,0", "1,-1"), true, "T1 ↔ T1");
  assert.equal(open("1,0", "2,0"), false, "T1 → T2: a ring outward");
  assert.equal(open("2,0", "1,0"), true, "T2 → T1: a ring inward");
  assert.equal(open("2,0", "2,-1"), false, "T2 → T2 on the same ring");
  assert.equal(open("3,-2", "2,-1"), true, "T4 on the rim → T2 a ring inward");
  assert.equal(open("3,-2", "3,-1"), false, "along the rim");
  // From every tile some chain of open drain gates reaches a T1 — the rim borders no T1 (the old T1-only rule trapped it).
  for (const t of L.tiles) {
    let at = t.key;
    for (let i = 0; i < 3 && L.byKey.get(at)!.tier !== 1; i++) {
      const next = gateNeighbours(L, at).find((k) => open(at, k));
      assert.ok(next, `${at} has an open drain gate`);
      at = next!;
    }
    assert.equal(L.byKey.get(at)!.tier, 1, `${t.key} drains to a T1`);
  }
});
