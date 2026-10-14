/**
 * Hex world calls of a host (WP-7, HW §5.4): the signed GET of the assignment (signature over
 * `${ts}.${query}`, the web's readSignedQuery), layout_mismatch, the heartbeat and paid-extract posts,
 * EntryResponse.side / waitMs and the new refusals, raids/open's evacLeft; the tile room options.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createHmac, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { EVAC, HEADERS, PROTOCOL_V, hexLayout } from "@extract/shared";
import { fetchAssignment, getSigned, openShard, parseEntryResponse, postEvacUse, postHeartbeat } from "./web-api.js";
import { sanitizeTile } from "../rooms/battle-room.js";

const SECRET = "hex-host-test-secret-0123456789";

async function withServer(reply: (path: string) => { status: number; body: string }, fn: (seen: Array<{ path: string; ts: string; sig: string; method: string; body: string }>) => Promise<void>) {
  const seen: Array<{ path: string; ts: string; sig: string; method: string; body: string }> = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ path: req.url ?? "", ts: String(req.headers[HEADERS.GAME_SERVER_TS]), sig: String(req.headers[HEADERS.GAME_SERVER_SIG]), method: req.method ?? "", body });
      const r = reply(req.url ?? "");
      res.statusCode = r.status;
      res.end(r.body);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const prev = { base: process.env.WEB_API_BASE_URL, secret: process.env.GAME_SERVER_HMAC_SECRET };
  process.env.WEB_API_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.GAME_SERVER_HMAC_SECRET = SECRET;
  try {
    await fn(seen);
  } finally {
    server.close();
    if (prev.base === undefined) delete process.env.WEB_API_BASE_URL;
    else process.env.WEB_API_BASE_URL = prev.base;
    if (prev.secret === undefined) delete process.env.GAME_SERVER_HMAC_SECRET;
    else process.env.GAME_SERVER_HMAC_SECRET = prev.secret;
  }
}

test("the assignment is a GET signed over its query; 409 layout_mismatch is told apart", async () => {
  const body = { worldId: "eu1", tiles: [], serverTime: 1 };
  await withServer(() => ({ status: 200, body: JSON.stringify(body) }), async (seen) => {
    const a = await fetchAssignment({ host: "eu1-h1", world: "eu1", digest: "07b7bf78", feedAfter: 12 });
    assert.deepEqual(a, body);
    const s = seen[0]!;
    assert.equal(s.method, "GET");
    const q = s.path.split("?")[1]!;
    assert.equal(new URLSearchParams(q).get("feedAfter"), "12");
    assert.equal(s.sig, createHmac("sha256", SECRET).update(`${s.ts}.${q}`).digest("hex"));
  });
  await withServer(() => ({ status: 409, body: JSON.stringify({ error: "layout_mismatch" }) }), async () => {
    assert.equal(await fetchAssignment({ host: "eu1-h1", world: "eu1", digest: "x", feedAfter: null }), "layout_mismatch");
  });
  await withServer(() => ({ status: 503, body: "{}" }), async () => {
    assert.equal(await fetchAssignment({ host: "eu1-h1", world: "eu1", digest: "x", feedAfter: null }), null);
    assert.equal((await getSigned("/api/world/assignment", new URLSearchParams({ a: "1" }))).status, "failed");
  });
});

test("heartbeat and paid-extract posts; raids/open keeps evacLeft within EVAC.PAID_PER_CYCLE and the plan", async () => {
  await withServer((p) => ({ status: 200, body: p.includes("evac") ? JSON.stringify({ status: "used_up", left: 0 }) : JSON.stringify({ status: "opened", autosellMult: 1, evacLeft: 99, plan: null }) }), async (seen) => {
    assert.equal(await postHeartbeat({ serverId: "eu1-h1", instanceId: "i", worldId: "eu1", at: 1, rooms: [] }), true);
    assert.deepEqual(await postEvacUse({ matchId: randomUUID(), entryId: randomUUID(), userId: randomUUID(), useId: randomUUID() }), { status: "used_up", left: 0 });
    const open = await openShard({} as never);
    assert.ok(open && open !== "rejected");
    assert.equal(open.evacLeft, EVAC.PAID_PER_CYCLE);
    assert.equal(open.plan, null);
    assert.deepEqual(seen.map((s) => s.path), ["/api/world/heartbeat", "/api/world/evac", "/api/raids/open"]);
  });
});

test("a paid-extract post retried after a lost answer repeats its useId (W counts the channel once)", async () => {
  let n = 0;
  await withServer(() => (++n === 1 ? { status: 503, body: "{}" } : { status: 200, body: JSON.stringify({ status: "ok", left: 3 }) }), async (seen) => {
    const useId = randomUUID();
    assert.deepEqual(await postEvacUse({ matchId: randomUUID(), entryId: randomUUID(), userId: randomUUID(), useId }), { status: "ok", left: 3 });
    assert.equal(seen.length, 2, "one retry");
    assert.deepEqual(seen.map((s) => JSON.parse(s.body).useId), [useId, useId]);
  });
});

test("parseEntryResponse: the side (a guild uuid or u:<uuid>), waitMs and the hex refusals", () => {
  const side = `u:${randomUUID()}`;
  const ok = parseEntryResponse({ status: "accepted", snapshot: null, level: 2, guest: false, pool: [], bossFill: [], autosellMult: 1, side }, { userId: "u", loadoutId: "" });
  assert.equal(ok?.side, side);
  const bad = parseEntryResponse({ status: "accepted", snapshot: null, level: 2, guest: false, autosellMult: 1, side: "x; drop" }, { userId: "u", loadoutId: "" });
  assert.equal(bad?.side, undefined);
  const lim = parseEntryResponse({ status: "rejected", reason: "entry_limit", waitMs: 1234 }, { userId: "u", loadoutId: "" });
  assert.deepEqual([lim?.reason, lim?.waitMs], ["entry_limit", 1234]);
  assert.equal(parseEntryResponse({ status: "rejected", reason: "side_full" }, { userId: "u", loadoutId: "" })?.reason, "side_full");
  assert.equal(parseEntryResponse({ status: "rejected", reason: "tile_full" }, { userId: "u", loadoutId: "" })?.reason, "tile_full");
});

test("sanitizeTile: a layout tile with its own map id and tier, a known yard set, a reopen only empty", () => {
  const t = hexLayout().byKey.get("2,0")!;
  const base = {
    matchId: randomUUID(), cycleId: 7, shard: 0, cycleStartsAt: 1_000_000, entryCloseMs: 40 * 60_000, matchSeed: 1, lootSeed: 2, envSeed: 3,
    bossEvent: null, mode: "live",
    tile: { worldId: "eu1", key: "2,0", tier: 2, mapId: t.mapId, siteKind: "idle", reopen: 0, reopenEmpty: false, evacLeft: 9 },
  };
  const ok = sanitizeTile(base)!;
  assert.equal(ok.tile.evacLeft, EVAC.PAID_PER_CYCLE, "clamped");
  assert.equal(ok.tile.tier, 2);
  assert.equal(sanitizeTile({ ...base, tile: { ...base.tile, mapId: "hex/s1a/1/0" } }), null, "another tile's map");
  assert.equal(sanitizeTile({ ...base, tile: { ...base.tile, tier: 4 } }), null);
  assert.equal(sanitizeTile({ ...base, tile: { ...base.tile, key: "9,9" } }), null);
  assert.equal(sanitizeTile({ ...base, tile: { ...base.tile, siteKind: "disco" } }), null);
  assert.equal(sanitizeTile({ ...base, tile: { ...base.tile, reopen: 1 } }), null, "a reopen is always empty");
  assert.ok(sanitizeTile({ ...base, tile: { ...base.tile, reopen: 1, reopenEmpty: true } }));
  assert.equal(sanitizeTile({ ...base, bossEvent: "warden" }), null);
  void PROTOCOL_V;
});
