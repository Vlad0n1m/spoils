/**
 * WP-9 world map model (HW §8.3, §12.1, §12.2, §12.5): geometry of the SVG hexes and gates, tile views and
 * the tile sheet, Auto and the first-raid pick, the PLAY world line, the rejoin banner, `Update required`,
 * the server rows, the skew of the lobby clock, the mock world and the API adapter's mode switch.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/lib/lobby/world-map.test.ts
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EVAC, TILE, WORLD_MAP, hexLayout, paidEvacLeftLabel, tileCycleNow, worldMetaFile } from "@extract/shared";
import {
  CLIENT_PROTOCOL_V,
  firstRaidDueOf,
  hexSelfOf,
  hexStateOf,
  HOP_PROTOCOL,
  isTransitMsg,
  joinHexOf,
  leaveAfterTransit,
  maintenanceRaidTarget,
  partyLeaderTile,
  type WorldHexDto,
  type WorldHexTileDto,
  type WorldServerDto,
} from "./hex-dto";
import { TIER_COLORS } from "../../game/tier-colors";
import { mockHexMe, mockServers, mockServersMe, mockWorldHex } from "./hex-mock";
import { forcedWorldApiMode } from "./hex-api";
import {
  autoPickTile,
  canChooseTile,
  dropHereBlock,
  dropTarget,
  exitLine,
  hexEdgeEnds,
  hexEventView,
  hexFocusKeys,
  hexSkewMs,
  hexStrokes,
  hexTileView,
  hexTileViews,
  hexViewBox,
  joinWorldBody,
  layoutFor,
  livePick,
  playWorldLabel,
  publicServersMe,
  raidWorldMe,
  raiderWipeBanner,
  serverRows,
  shellOutdated,
  stalePickNote,
  TIER_CSS,
  tilePickBlock,
  tileSheet,
  UNKNOWN_WORLD_DIGEST,
} from "./world-map";

const layout = hexLayout("s1a");
const MIN = 60_000;
const NOW = Date.UTC(2026, 9, 14, 12, 3, 0);

function tile(k: string, over: Partial<WorldHexTileDto> = {}): WorldHexTileDto {
  const t = layout.byKey.get(k)!;
  const c = tileCycleNow(t.phase, NOW);
  return { k, open: true, closesAfterWipe: false, reopenEmpty: false, cyc: c.cycle, wipeAt: c.wipeAt, entry: t.tier === 1 ? "open" : null, load: 1, full: false, events: [], ...over };
}
function dto(tiles: WorldHexTileDto[]): WorldHexDto {
  return { serverId: "eu1", layoutId: "s1a", protocolV: CLIENT_PROTOCOL_V, serverTime: NOW, level: 3, players: 0, capacity: 500, tiles };
}

describe("world map geometry", () => {
  it("neighbours share the gate edge: edge e of A and edge (e + 3) % 6 of B have the same ends", () => {
    for (const t of layout.tiles) {
      for (const e of t.edges) {
        if (e.kind !== "gate") continue;
        const n = layout.byKey.get(e.to!)!;
        const [a0, a1] = hexEdgeEnds(t.q, t.r, e.slot);
        const [b0, b1] = hexEdgeEnds(n.q, n.r, (e.slot + 3) % 6);
        assert.deepEqual([a0, a1].map((p) => `${p.x},${p.y}`).sort(), [b0, b1].map((p) => `${p.x},${p.y}`).sort(), `${t.key}/${e.slot}`);
      }
    }
  });

  it("each gate pair is drawn once; every T1 has one home edge toward the Camp", () => {
    const all = new Set(layout.tiles.map((t) => t.key));
    const { gates, home } = hexStrokes(layout, all);
    const pairs = new Set(gates.map((g) => [g.a, g.b].sort().join("|")));
    assert.equal(pairs.size, gates.length);
    const expected = layout.tiles.reduce((s, t) => s + t.gateSlots.length, 0) / 2;
    assert.equal(gates.length, expected);
    assert.equal(home.length, layout.tiles.filter((t) => t.tier === 1).length);
    assert.ok(gates.every((g) => g.live));
    const sealedB = new Set(layout.sectors.A);
    assert.ok(hexStrokes(layout, sealedB).gates.some((g) => !g.live));
  });

  it("the viewBox holds every tile and the Camp", () => {
    const vb = hexViewBox(layout);
    for (const v of hexTileViews(null, NOW)) {
      for (const p of v.points.split(" ").map((s) => s.split(",").map(Number))) {
        assert.ok(p[0]! >= vb.x && p[0]! <= vb.x + vb.w && p[1]! >= vb.y && p[1]! <= vb.y + vb.h);
      }
    }
  });
});

describe("tile views", () => {
  it("a tile missing from the DTO is sealed and shows no live data", () => {
    const v = hexTileViews(dto([]), NOW)[0]!;
    assert.equal(v.open, false);
    assert.equal(v.plate, "Sealed");
    assert.equal(v.timer, "");
    assert.equal(v.events.length, 0);
  });

  it("timer, red frame at ≤ WIPE_SOON_MS, hatched T1 with entry closed, load word", () => {
    const t = layout.byKey.get("1,0")!;
    const soon = hexTileView(t, tile("1,0", { wipeAt: NOW + WORLD_MAP.WIPE_SOON_MS, entry: "closed", load: 3 }), NOW);
    assert.equal(soon.timer, "5:00");
    assert.equal(soon.wipeSoon, true);
    assert.equal(soon.hatched, true);
    assert.equal(soon.loadWord, WORLD_MAP.LOAD_LABEL[3]);
    const calm = hexTileView(t, tile("1,0", { wipeAt: NOW + WORLD_MAP.WIPE_SOON_MS + 1000 }), NOW);
    assert.equal(calm.wipeSoon, false);
    assert.equal(calm.hatched, false);
  });

  it("plates: restarted, closes after this wipe", () => {
    const t = layout.byKey.get("1,0")!;
    assert.equal(hexTileView(t, tile("1,0", { reopenEmpty: true }), NOW).plate, "Restarted · looted");
    assert.equal(hexTileView(t, tile("1,0", { closesAfterWipe: true }), NOW).plate, "Closes after this wipe");
  });

  it("T2 shows its paid extracts left from the book; you / party initials / guild count from hex/me", () => {
    const t = layout.byKey.get("2,0")!;
    const v = hexTileView(t, tile("2,0", { evac: { left: 2, max: EVAC.PAID_PER_CYCLE } }), NOW, { here: { k: "2,0", wipeAt: NOW + MIN, state: "active" }, party: [{ nick: "kestrel", k: "2,0" }, { nick: "Ozzy", k: null }], guild: { "2,0": 4 } });
    assert.equal(v.evacLabel, paidEvacLeftLabel(2));
    assert.equal(v.you, true);
    assert.deepEqual(v.party, ["K"]);
    assert.equal(v.guild, 4);
  });

  it("event lines: planned with a countdown, live, done (state follows the clock past its edges)", () => {
    const base = { kind: "oil", startsAt: NOW + 200_000, endsAt: NOW + 20 * MIN };
    assert.equal(hexEventView({ ...base, state: "planned" }, NOW).label, "Oil pump · in 3:20");
    assert.equal(hexEventView({ ...base, state: "planned" }, NOW + 200_000).label, "Oil pump · live");
    assert.equal(hexEventView({ ...base, state: "active", left: 3 }, NOW + 300_000).left, 3);
    assert.equal(hexEventView({ ...base, state: "active" }, NOW + 20 * MIN).label, "Oil pump · done");
    // A DTO a poll old: a planned event whose whole window has passed reads done, never live.
    assert.equal(hexEventView({ ...base, state: "planned" }, NOW + 20 * MIN).label, "Oil pump · done");
    assert.equal(hexEventView({ ...base, state: "planned" }, NOW + 20 * MIN).left, null);
    assert.equal(hexEventView({ ...base, kind: "meteor", state: "done" }, NOW).icon, "other");
  });
});

describe("tile sheet", () => {
  it("T1: entry line with the close countdown, extracts from the world meta, Drop here offered", () => {
    const t = layout.byKey.get("1,0")!;
    const wipeAt = NOW + 14 * MIN + 10_000;
    const s = tileSheet(hexTileView(t, tile("1,0", { wipeAt }), NOW), layout, NOW);
    assert.equal(s.entry?.text, "Entry open · closes in 4:10");
    assert.equal(s.exit.kind, "free");
    assert.match(s.exit.text, /^\d+ extracts?$/);
    assert.equal(s.dropable, true);
    assert.equal(s.nextWipeAt, wipeAt + TILE.CYCLE_MS);
    assert.ok(s.neighbours.length >= 2);
    const closed = tileSheet(hexTileView(t, tile("1,0", { entry: "closed" }), NOW), layout, NOW);
    assert.equal(closed.entry?.text, "Entry closed");
    assert.equal(closed.dropable, false);
    assert.equal(tileSheet(hexTileView(t, tile("1,0", { full: true }), NOW), layout, NOW).dropable, false);
  });

  it("exit by tier: T2 paid, T3 / T4 none; deeper tiles never offer Drop here", () => {
    assert.deepEqual(exitLine(layout.byKey.get("2,0")!), { kind: "paid", text: "Paid evac (Evac flare)" });
    assert.equal(exitLine(layout.byKey.get("1,-2")!).kind, "none");
    assert.equal(exitLine(layout.byKey.get("3,-2")!).text, "No extract");
    const s = tileSheet(hexTileView(layout.byKey.get("2,0")!, tile("2,0"), NOW), layout, NOW);
    assert.equal(s.entry, null);
    assert.equal(s.dropable, false);
  });
});

describe("who picks the tile (Vlad 14.10: everyone looks, few choose)", () => {
  it("guests without a raid, newcomers and party followers cannot choose; the reasons say why", () => {
    assert.equal(canChooseTile({ signedIn: false, raided: null, partyFollower: false }), false);
    assert.equal(canChooseTile({ signedIn: true, raided: false, partyFollower: false }), false);
    assert.equal(canChooseTile({ signedIn: true, raided: true, partyFollower: true }), false);
    assert.equal(canChooseTile({ signedIn: true, raided: true, partyFollower: false }), true);
    assert.equal(dropHereBlock({ signedIn: false, raided: null, partyFollower: false }), "Sign in to pick where you drop");
    assert.equal(dropHereBlock({ signedIn: true, raided: true, partyFollower: false }), null);
    assert.equal(dropHereBlock({ signedIn: true, raided: false, partyFollower: false }), "Extract once to pick where you drop");
  });
});

describe("Auto and the first raid (HW §8.3, §8.5)", () => {
  const long = (k: string, extra: Partial<WorldHexTileDto> = {}) => tile(k, { wipeAt: NOW + 30 * MIN, ...extra });

  it("most guildmates, then most people, then most time left; closed, full and non-T1 tiles never (WP-7 pickLobbyTile)", () => {
    const d = dto([long("1,0", { load: 3 }), long("-1,1", { load: 1 }), long("0,-1", { load: 2, wipeAt: NOW + 40 * MIN })]);
    assert.equal(autoPickTile(d, NOW, { party: [], guild: { "-1,1": 2 } }), "-1,1");
    assert.equal(autoPickTile(d, NOW, null), "1,0");
    const tie = dto([long("1,0", { load: 2 }), long("0,-1", { load: 2, wipeAt: NOW + 40 * MIN })]);
    assert.equal(autoPickTile(tie, NOW, null), "0,-1");
    const bad = dto([long("1,0", { entry: "closed" }), long("-1,1", { full: true }), long("1,-1", { open: false }), long("2,0")]);
    assert.equal(autoPickTile(bad, NOW, null), null);
    // A tile short of AUTO_PICK_MIN_LEFT_MS loses to any long one, but is still taken when it is all there is.
    const short = tile("0,-1", { wipeAt: NOW + TILE.AUTO_PICK_MIN_LEFT_MS - 1, load: 4 });
    assert.equal(autoPickTile(dto([short, long("1,0", { load: 0 })]), NOW, null), "1,0");
    assert.equal(autoPickTile(dto([short, tile("1,0", { wipeAt: NOW + 5 * MIN })]), NOW, null), "0,-1");
  });

  it("first raid: the smallest load ≥ 1 (someone is there), then the most time; nobody — the most time left", () => {
    const d = dto([long("1,0", { load: 0 }), long("-1,1", { load: 3 }), long("0,-1", { load: 1 })]);
    assert.equal(autoPickTile(d, NOW, null, true), "0,-1");
    assert.equal(autoPickTile(dto([long("1,0", { load: 0 })]), NOW, null, true), "1,0");
    const two = dto([long("1,0", { load: 1 }), long("0,-1", { load: 1, wipeAt: NOW + 40 * MIN })]);
    assert.equal(autoPickTile(two, NOW, null, true), "0,-1");
    // Guildmates do not count for a first raid.
    assert.equal(autoPickTile(d, NOW, { party: [], guild: { "-1,1": 5 } }, true), "0,-1");
  });

  it("dropTarget: the leader's pick for a follower, the own choice only when allowed, else Auto", () => {
    const d = dto([long("1,0", { load: 3 }), long("-1,1", { load: 1 })]);
    const base = { hex: d, now: NOW, choice: { server: null, tile: "-1,1" } };
    assert.deepEqual(dropTarget({ ...base, mayChoose: true }), { key: "-1,1", kind: "drop" });
    // A stored choice of a player who may not choose (a newcomer) is not where PLAY goes.
    assert.deepEqual(dropTarget({ ...base, mayChoose: false, firstRaid: true }), { key: "-1,1", kind: "auto" });
    assert.deepEqual(dropTarget({ ...base, mayChoose: false }), { key: "1,0", kind: "auto" });
    assert.deepEqual(dropTarget({ ...base, mayChoose: false, follower: true, leaderTile: "1,0" }), { key: "1,0", kind: "leader" });
    assert.deepEqual(dropTarget({ ...base, mayChoose: true, follower: true, leaderTile: null }), { key: "1,0", kind: "auto" });
  });
});

describe("a stale explicit pick (HW §8.3): entry closed, sealed, full → Auto, said in amber", () => {
  const T1 = "1,0";
  const at = (over: Partial<WorldHexTileDto>) => dto([tile(T1, { wipeAt: NOW + 30 * MIN, ...over }), tile("-1,1", { wipeAt: NOW + 40 * MIN, load: 2 })]);
  it("tilePickBlock: open until wipeAt − LOBBY_ENTRY_CLOSE_MS; entry closed, sealed, full, not a T1", () => {
    assert.equal(tilePickBlock(at({}), T1, NOW), null);
    assert.equal(tilePickBlock(null, T1, NOW), null, "no map yet: the server decides");
    const w = NOW + 30 * MIN;
    assert.equal(tilePickBlock(at({}), T1, w - TILE.LOBBY_ENTRY_CLOSE_MS - 1), null);
    // The clock passes the close between two map polls: the DTO still says open, the pick is closed already.
    assert.equal(tilePickBlock(at({}), T1, w - TILE.LOBBY_ENTRY_CLOSE_MS), "closed");
    assert.equal(tilePickBlock(at({ entry: "closed" }), T1, NOW), "closed");
    assert.equal(tilePickBlock(at({ open: false }), T1, NOW), "sealed");
    assert.equal(tilePickBlock(at({ full: true }), T1, NOW), "full");
    const t2 = layout.tiles.find((t) => t.tier === 2)!.key;
    assert.equal(tilePickBlock(at({}), t2, NOW), "not_t1");
  });

  it("dropTarget, livePick, the PLAY line and the join body all fall back to Auto; the note names the tile", () => {
    const choice = { server: null, tile: T1 };
    const full = at({ full: true });
    assert.deepEqual(dropTarget({ hex: full, now: NOW, choice, mayChoose: true }), { key: "-1,1", kind: "auto", stale: { key: T1, why: "full" } });
    assert.equal(livePick({ hex: full, now: NOW, choice, mayChoose: true }), null);
    assert.equal(livePick({ hex: at({}), now: NOW, choice, mayChoose: true }), T1);
    assert.equal(playWorldLabel({ choice, mayChoose: true, hex: full, now: NOW }), "PLAY · Auto");
    assert.equal(playWorldLabel({ choice, mayChoose: true, hex: at({}), now: NOW }), "PLAY · Mill Creek (T1)");
    assert.equal(joinWorldBody({ hexOn: true, choice, mayChoose: true, hex: full, now: NOW }).tile, "auto");
    const closing = NOW + 30 * MIN - TILE.LOBBY_ENTRY_CLOSE_MS;
    assert.equal(joinWorldBody({ hexOn: true, choice, mayChoose: true, hex: at({}), now: closing }).tile, "auto");
    assert.equal(joinWorldBody({ hexOn: true, choice, mayChoose: true, hex: at({}), now: NOW }).tile, T1);
    assert.equal(stalePickNote(T1, "full", layout), "Mill Creek is full — PLAY uses Auto");
    assert.equal(stalePickNote(T1, "closed", layout), "Mill Creek is closed to new raiders — PLAY uses Auto");
  });
});

describe("PLAY world line, join body, Update required, rejoin banner", () => {
  it("PLAY · Auto / PLAY · Mill Creek (T1) / Leader: … / nothing for a newcomer", () => {
    assert.equal(playWorldLabel({ choice: { server: null, tile: null }, mayChoose: true }), "PLAY · Auto");
    assert.equal(playWorldLabel({ choice: { server: "eu1", tile: "1,0" }, mayChoose: true }), "PLAY · Mill Creek (T1)");
    assert.equal(playWorldLabel({ choice: { server: null, tile: "1,0" }, mayChoose: false, leaderTile: "1,0" }), "Leader: Mill Creek");
    assert.equal(playWorldLabel({ choice: { server: null, tile: "1,0" }, mayChoose: false }), null);
    // A party member (WP-7 PartyDto.tile): the leader's tile, Auto, or not told yet.
    assert.equal(playWorldLabel({ choice: { server: null, tile: null }, mayChoose: false, follower: true, leaderTile: "1,0" }), "Leader: Mill Creek");
    assert.equal(playWorldLabel({ choice: { server: null, tile: null }, mayChoose: false, follower: true, leaderTile: null }), "Leader: Auto");
    assert.equal(playWorldLabel({ choice: { server: null, tile: "1,0" }, mayChoose: true, follower: true }), "Leader picks the tile");
  });

  it("the join body carries the server, the tile or auto, and the protocol", () => {
    const on = { hexOn: true };
    assert.deepEqual(joinWorldBody({ ...on, choice: { server: "eu1", tile: "1,0" }, mayChoose: true }), { server: "eu1", tile: "1,0", protocolV: CLIENT_PROTOCOL_V });
    assert.deepEqual(joinWorldBody({ ...on, choice: { server: null, tile: "1,0" }, mayChoose: false }), { tile: "auto", protocolV: CLIENT_PROTOCOL_V });
    // No pick of its own: the server the lobby shows (servers/me selected / recommended).
    assert.deepEqual(joinWorldBody({ ...on, choice: { server: null, tile: null }, mayChoose: true, serverId: "eu2" }), { server: "eu2", tile: "auto", protocolV: CLIENT_PROTOCOL_V });
    assert.equal(joinWorldBody({ ...on, choice: { server: "eu1", tile: null }, mayChoose: true, serverId: "eu2" }).server, "eu1");
    // HW §12.2: the digest of the server's layout as this build knows it (WP-7 checks it, 426 otherwise).
    const digest = worldMetaFile("s1a")!.worldDigest;
    assert.match(digest, /^[0-9a-f]{8}$/);
    assert.deepEqual(joinWorldBody({ ...on, choice: { server: "eu1", tile: null }, mayChoose: true, layoutId: "s1a" }), { server: "eu1", tile: "auto", protocolV: CLIENT_PROTOCOL_V, worldDigest: digest });
    // A layout this build has no meta for (a shell older than the world): a digest that matches nothing, so WP-7
    // answers 426 before anything is locked — an omitted digest would skip its check and lock the loadout.
    assert.deepEqual(joinWorldBody({ ...on, choice: { server: null, tile: null }, mayChoose: true, layoutId: "zz9" }), { tile: "auto", protocolV: CLIENT_PROTOCOL_V, worldDigest: UNKNOWN_WORLD_DIGEST });
    assert.notEqual(UNKNOWN_WORLD_DIGEST, digest);
  });

  it("client-config flag off (HW §15): the join sends only the shell's protocol, no server / tile / digest", () => {
    const body = joinWorldBody({ hexOn: false, choice: { server: "eu1", tile: "1,0" }, mayChoose: true, layoutId: "s1a", serverId: "eu1" });
    assert.deepEqual(body, { protocolV: CLIENT_PROTOCOL_V });
  });

  it("WP-7 join answer: hex (map, hash, host path) from the body, never from the ticket", () => {
    const hex = { worldId: "eu1", tileKey: "1,0", mapId: "hex/s1a/1/0", mapHash: "ab12cd34", protocolV: CLIENT_PROTOCOL_V, hostPath: "/h1", tileCycle: 7 };
    assert.deepEqual(joinHexOf({ ticket: { mapId: "x" }, hex }), hex);
    assert.equal(joinHexOf({ ticket: { mapId: "hex/s1a/1/0", hostPath: "/h1" } }), null, "a Steppe answer (no hex) is null");
    assert.equal(joinHexOf({ hex: { ...hex, mapHash: 5 } }), null);
    // Kept as sent: hostUrl (lib/colyseus.ts) is the one check and refuses it, so the join fails instead of
    // quietly reaching the bare game-server URL (hex-client.test.ts "host path of a hop").
    assert.equal(joinHexOf({ hex: { ...hex, hostPath: "//evil.example" } })!.hostPath, "//evil.example");
    assert.equal(joinHexOf({ hex: { ...hex, hostPath: 7 } })!.hostPath, "");
    assert.equal(joinHexOf(null), null);
  });

  it("S2C.TRANSIT is taken only whole: a message without a host path never sends the hop to the bare URL", () => {
    const t = { ticket: { v: 1 }, toMatch: "m2", roomId: "r1", hostPath: "/h2", tileKey: "2,0", mapId: "hex/s1a/2/0", mapHash: "ab12cd34" };
    assert.equal(isTransitMsg(t), true);
    assert.equal(isTransitMsg({ ...t, hostPath: "" }), true, "a one-host server: the bare URL on purpose");
    const { hostPath: _h, ...noPath } = t;
    assert.equal(isTransitMsg(noPath), false);
    assert.equal(isTransitMsg({ ...t, hostPath: 2 }), false);
    const { ticket: _t, ...noTicket } = t;
    assert.equal(isTransitMsg(noTicket), false);
    assert.equal(isTransitMsg(null), false);
  });

  it("room A's close: the hop only after TRANSIT and its close code; a TRANSIT without it is a drop", () => {
    const t = { ticket: {} as never, toMatch: "m2", roomId: "r1", hostPath: "/h2", tileKey: "2,0", mapId: "hex/s1a/2/0", mapHash: "ab12cd34" };
    assert.equal(leaveAfterTransit(HOP_PROTOCOL.CLOSE_TRANSIT, t), "hop");
    assert.equal(leaveAfterTransit(1006, t), "drop", "the socket dropped right after TRANSIT: reconnect, card cleared");
    assert.equal(leaveAfterTransit(HOP_PROTOCOL.CLOSE_TRANSIT, null), "drop", "4106 without TRANSIT: the rejoin by hop state");
    assert.equal(leaveAfterTransit(undefined, null), "drop");
  });

  it("loose readers: the party leader's tile, the newcomer flag, the maintenance target", () => {
    assert.equal(partyLeaderTile({ id: "p", tile: "1,0" }), "1,0");
    assert.equal(partyLeaderTile({ id: "p", tile: null }), null);
    assert.equal(partyLeaderTile({ id: "p" }), undefined);
    assert.equal(partyLeaderTile({ id: "p", tile: "drop table" }), undefined);
    assert.equal(firstRaidDueOf({ firstRaidDue: true }), true);
    assert.equal(firstRaidDueOf({ lastRaid: null }), undefined);
    assert.equal(maintenanceRaidTarget({ phase: "announced", at: 5, serverTime: 1 }), null);
    assert.equal(maintenanceRaidTarget({ phase: "closing", at: 5, serverTime: 1 }), 5);
    assert.equal(maintenanceRaidTarget({ phase: "deploying", serverTime: 1 }), null);
    assert.equal(maintenanceRaidTarget(null), null);
  });

  it("a DTO of another protocol or an unknown layout means the shell is outdated", () => {
    assert.equal(shellOutdated(null), false);
    assert.equal(shellOutdated({ protocolV: CLIENT_PROTOCOL_V, layoutId: "s1a" }), false);
    assert.equal(shellOutdated({ protocolV: CLIENT_PROTOCOL_V + 1, layoutId: "s1a" }), true);
    assert.equal(shellOutdated({ protocolV: CLIENT_PROTOCOL_V, layoutId: "zz9" }), true);
  });

  it("a world on a layout this build does not have draws nothing and throws nowhere (the lobby says Update)", () => {
    const w: WorldHexDto = { ...dto([tile("1,0"), tile("-1,1")]), layoutId: "zz9" };
    assert.equal(layoutFor("zz9"), null);
    assert.equal(layoutFor("s1a"), layout);
    assert.deepEqual(hexTileViews(w, NOW), []);
    assert.equal(autoPickTile(w, NOW), null);
    assert.equal(tilePickBlock(w, "1,0", NOW), null);
    const choice = { server: null, tile: "1,0" };
    assert.deepEqual(dropTarget({ hex: w, now: NOW, choice, mayChoose: true }), { key: "1,0", kind: "drop" });
    assert.equal(livePick({ hex: w, now: NOW, choice, mayChoose: true }), "1,0");
    assert.equal(typeof playWorldLabel({ choice, mayChoose: true, hex: w, now: NOW }), "string");
    assert.equal(joinWorldBody({ hexOn: true, choice, mayChoose: true, layoutId: w.layoutId, hex: w, now: NOW }).worldDigest, UNKNOWN_WORLD_DIGEST);
    assert.equal(shellOutdated(w), true);
  });

  it("raider banner only within WIPE_SOON_MS of the wipe", () => {
    const me = (left: number) => ({ here: { k: "1,-2", wipeAt: NOW + left, state: "active" as const }, party: [], guild: {} });
    assert.equal(raiderWipeBanner(me(250_000), NOW)?.text, "Your raider is on Blackrock (T3) — wipes in 4:10.");
    assert.equal(raiderWipeBanner(me(WORLD_MAP.WIPE_SOON_MS + 1), NOW), null);
    assert.equal(raiderWipeBanner(me(0), NOW), null);
    assert.equal(raiderWipeBanner({ party: [], guild: {} }, NOW), null);
  });
});

describe("servers, clock skew, mock world, adapter", () => {
  it("server rows: count, people, badges, selected falls back to recommended, pinned locks others", () => {
    const rows = serverRows(mockServers(), mockServersMe(true));
    const eu1 = rows.find((r) => r.id === "eu1")!;
    assert.equal(eu1.people, "Guild 7 · Friends 2");
    assert.ok(eu1.home && eu1.recommended && eu1.selected);
    assert.match(eu1.count, /^\d+\/\d+$/);
    assert.equal(rows.find((r) => r.id === "us1")!.pickable, false);
    const anon = serverRows(mockServers(), publicServersMe(mockServers()));
    assert.equal(anon.find((r) => r.selected)!.id, "eu1");
    const pinned = serverRows(mockServers(), { ...mockServersMe(true), pinned: { serverId: "eu1", reason: "in_raid" } });
    assert.equal(pinned.find((r) => r.id === "eu2")!.pickable, false);
  });

  it("a guest's / signed-out viewer's servers/me comes from the live list by WP-7's rule, never from the mock", () => {
    const srv = (id: string, players: number, status: WorldServerDto["status"] = "open"): WorldServerDto => ({ id, name: id, region: "EU", players, capacity: 500, status });
    // The first open one below SERVER.NEW_AT_FILL wins (no home, no people): not a hard-coded eu1.
    assert.deepEqual(publicServersMe([srv("eu1", 480), srv("eu2", 120), srv("us1", 10)]), { selected: null, recommended: "eu2", guildmates: {}, friends: {} });
    assert.equal(publicServersMe([srv("eu1", 480), srv("eu2", 470)]).recommended, "eu1", "all above the fill: the first with room");
    assert.equal(publicServersMe([srv("eu1", 500), srv("eu2", 10, "maintenance")]).recommended, null);
    assert.equal(publicServersMe([]).recommended, null);
  });

  it("raid World tab: You on this room's tile; its wipe and the guild badges from /hex/me, party from /party/where", () => {
    const party = [{ nick: "Kite", k: "2,0" }];
    assert.deepEqual(raidWorldMe("1,0", null, party), { here: { k: "1,0", wipeAt: 0, state: "active" }, party, guild: {} });
    const mine = { here: { k: "1,0", wipeAt: NOW + 5 * MIN, state: "active" as const }, guild: { "1,0": 3, "2,0": 1 } };
    const me = raidWorldMe("1,0", mine, party);
    assert.equal(me.here?.wipeAt, NOW + 5 * MIN);
    const views = hexTileViews(mockWorldHex("eu1", NOW), NOW, me);
    assert.equal(views.find((v) => v.key === "1,0")?.guild, 3, "the lobby's guild badge in the raid too");
    assert.equal(views.find((v) => v.key === "1,0")?.you, true);
    // A stale /hex/me (the raider hopped meanwhile): the pin follows the room, not the old answer.
    assert.equal(raidWorldMe("2,0", mine, []).here?.k, "2,0");
  });

  it("a fitted map draws the open tiles and the sealed ones touching them, whole (hexFocusKeys)", () => {
    const open = new Set(["1,0", "0,1"]);
    const f = hexFocusKeys(layout, open);
    for (const k of open) assert.ok(f.has(k));
    for (const k of f) {
      const [q, r] = k.split(",").map(Number);
      const touches = [...open].some((o) => {
        const [oq, or] = o.split(",").map(Number);
        const dq = q! - oq!;
        const dr = r! - or!;
        return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) <= 1;
      });
      assert.ok(touches, `${k} touches an open tile`);
      assert.ok(layout.byKey.has(k), `${k} is a tile of the layout`);
    }
    assert.ok(f.size > open.size && f.size < layout.tiles.length);
    const vb = hexViewBox(layout, 12, f);
    const all = hexViewBox(layout, 12);
    assert.ok(vb.h <= all.h && vb.w <= all.w);
  });

  it("tier colours of the world map are TIER_COLORS (one table with the raid map)", () => {
    for (const t of [1, 2, 3, 4] as const) assert.equal(TIER_CSS[t], `#${TIER_COLORS[t].toString(16).padStart(6, "0")}`);
  });

  it("skew = serverTime + age − local now; garbage → 0", () => {
    assert.equal(hexSkewMs(10_000, 0, 9_000), 1_000);
    assert.equal(hexSkewMs(10_000, 3, 9_000), 4_000);
    assert.equal(hexSkewMs(Number.NaN, 0, 9_000), 0);
    assert.equal(hexSkewMs(10_000, -5, 12_000), -2_000);
  });

  it("the mock world is deterministic, runs on the tile schedule and seals what its level does not open", () => {
    const a = mockWorldHex("eu1", NOW)!;
    const b = mockWorldHex("eu1", NOW)!;
    assert.deepEqual(a, b);
    assert.equal(a.tiles.length, layout.tiles.length);
    for (const d of a.tiles) {
      const t = layout.byKey.get(d.k)!;
      assert.equal(d.wipeAt, tileCycleNow(t.phase, NOW).wipeAt);
      if (t.tier !== 1) assert.equal(d.entry, null);
      if (!d.open) assert.equal(d.load, 0);
    }
    assert.ok(a.tiles.some((d) => !d.open), "level 2 leaves a sector sealed");
    assert.equal(mockWorldHex("nope", NOW), null);
    assert.ok(mockWorldHex("us1", NOW)!.tiles.every((d) => !d.open), "a starting server has no open tile");
    assert.deepEqual(mockHexMe(false, NOW), { party: [], guild: {} });
    assert.equal(mockHexMe(true, NOW, { inRaid: "2,0" }).here?.k, "2,0");
  });

  it("the adapter mode: ?world= beats the env; anything else is auto", () => {
    assert.equal(forcedWorldApiMode("?world=mock", "live"), "mock");
    assert.equal(forcedWorldApiMode("?world=live", undefined), "live");
    assert.equal(forcedWorldApiMode("", "mock"), "mock");
    assert.equal(forcedWorldApiMode("?world=x", "x"), null);
  });

  it("hex state readers tolerate a schema without the hex fields (before WP-7 / WP-8)", () => {
    assert.deepEqual(hexStateOf({ mapId: "steppe" }), { tile: "", gates: "", siteKind: "", evacLeft: -1 });
    assert.deepEqual(hexStateOf({ tile: "1,0", gates: "1|", siteKind: "idle", evacLeft: 3 }), { tile: "1,0", gates: "1|", siteKind: "idle", evacLeft: 3 });
    assert.deepEqual(hexSelfOf(null), { gateFlags: 0, gateReadyAt: 0, shieldUntil: 0, gateChannelAt: 0, gateChannelSlot: -1 });
    assert.deepEqual(hexSelfOf({ gateFlags: 2, gateReadyAt: 5, shieldUntil: Number.NaN }), { gateFlags: 2, gateReadyAt: 5, shieldUntil: 0, gateChannelAt: 0, gateChannelSlot: -1 });
    assert.deepEqual(hexSelfOf({ gateChannelAt: 9_000, gateChannelSlot: 3 }), { gateFlags: 0, gateReadyAt: 0, shieldUntil: 0, gateChannelAt: 9_000, gateChannelSlot: 3 });
  });
});
