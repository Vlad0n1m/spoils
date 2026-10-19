/**
 * WP-10, the phase 2–3 events on a local world (docs/HEX_WORLD_PLAN.md WP-10; HW §9.6): Scrap Yard, Satellite Crash,
 * Bank Heist and Serum Lab run at once on four tiles of a local `next dev` web (SPOILS_HEX=1, its own database) and an
 * in-process hex host (apps/game-server index.ts) — the plan rows reach the rooms through the assignment and the
 * raids/open answer, the yard set switches on, the event's NPCs and objects stand, raiders work the objects (strip a
 * wreck, hack a terminal, plant the drill and take the vault box, kill the Chemist), the mints go to W over HTTP through
 * the post queue's lanes, W's book and journal hold every unit, each event ends — EXPIRED at its window's end, DEPLETED at
 * once when its grants used the whole cap (the lab) — → DONE with its sides and r revealed, and the resource invariants
 * stay clean.
 *
 * What a player's hands would do goes through the sim's own functions (raiders arrive as through a gate —
 * Match.arriveHuman with a transit snapshot of a seeded member —, stand where they are put, press F (Match.interact),
 * search and take a box, shoot the Chemist with damagePlayer; the event's guards are cleared with killPlayer), as the
 * oil run and WP-8's phase-hop do. The plans are written straight into world_events (the planner's own commitment:
 * seed_hash = sha256(HMAC(WORLD_PLAN_SECRET, server:tile:cycle))) because the planner's draws would rarely pick four
 * phase 2–3 kinds at once; the planner itself is oil-live.mts's. Nothing here talks to anything but the local URLs and
 * database; secrets come from the environment and are never printed.
 *
 *   tsx scripts/load/kinds-live.mts kinds-offset  → {"offset","t0","t1"}: WORLD_DEV_CLOCK_OFFSET_MS that puts "now" KINDS_LEAD_MS
 *       before the next cycle of the phase-0 tiles (T4 -2,-1 and T3 3,-3; the phase-1 T3 tiles 1,-2 and 3,-1 start 5 min later)
 *   tsx scripts/load/kinds-live.mts phase-kinds   the run (≈ 40 min)
 *
 * Env: LIVE_WEB (http://127.0.0.1:3111), LIVE_HOST_PORT (2711), LIVE_DB (the web's DATABASE_URL), CRON_SECRET,
 * GAME_SERVER_HMAC_SECRET, WORLD_PLAN_SECRET and WORLD_DEV_CLOCK_OFFSET_MS as the web has them; the host's own
 * (WORLD_SERVER_ID=eu1 GAME_SERVER_ID=eu1-h1 GAME_HOST_PATH= GAME_SERVER_PORT=$LIVE_HOST_PORT WEB_API_BASE_URL=$LIVE_WEB
 * GAME_TEST_HOOKS=1).
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { REPO, loadShared, sleep } from "./lib.mjs";

const shared = await loadShared();
const { hexLayout, tileCycleNow, tileCycleOf, TILE, RES_EVENTS, RES_MECH, WEV_STATE, eventCapUnits, planWindow, itemsHashOf, decodeEventAux, sideQuotaUnits } = shared;
const WEB = process.env.LIVE_WEB ?? "http://127.0.0.1:3111";

/**
 * A stand script only (plan §0.4, Vlad's rule: never prod): it seeds servers, a season and economy params and posts
 * signed host calls, so LIVE_DB and LIVE_WEB must be this machine — anything else stops the run before a write.
 */
function localOnly(name: string, url: string | undefined): void {
  if (!url) return;
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    throw new Error(`${name} is not a URL`);
  }
  if (!["", "localhost", "127.0.0.1", "::1"].includes(host)) throw new Error(`${name} must point at this machine (got host ${host}): a stand script never touches another database or web`);
}
localOnly("LIVE_DB", process.env.LIVE_DB);
localOnly("LIVE_WEB", WEB);
const L = hexLayout();
const offset = () => Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS ?? 0);
const wnow = () => Date.now() + offset();
const MIN = 60_000;
const log = (m: string) => console.log(`[kinds ${new Date(wnow()).toISOString().slice(11, 19)}] ${m}`);
let fails = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) {
    fails++;
    process.exitCode = 1;
  }
};

type Kind = "scrap" | "crash" | "vault" | "lab";
/** The four events: a T4 Serum Lab and a T3 Bank Heist on the phase-0 tiles, a Scrap Yard and a Satellite Crash on phase 1. */
const ALL_RUNS: ReadonlyArray<{ kind: Kind; tile: string }> = [
  { kind: "lab", tile: "-2,-1" },
  { kind: "vault", tile: "3,-3" },
  { kind: "scrap", tile: "1,-2" },
  { kind: "crash", tile: "3,-1" },
];
/** `KINDS=lab,vault` runs only those (default: all four). */
const RUNS = ALL_RUNS.filter((r) => !process.env.KINDS || process.env.KINDS.split(",").includes(r.kind));
const KINDS_LEAD_MS = 5 * MIN;
/** The world level that opens all four tiles (tilesAtLevel 2). */
const LEVEL = 2;

// ---------------------------------------------------------------- kinds-offset

function kindsOffset(): { offset: number; t0: number; t1: number } {
  const real = Date.now();
  const p0 = L.byKey.get("-2,-1")!;
  for (let x = real + 30_000; x < real + 2 * TILE.CYCLE_MS; x += 5_000) {
    const next = tileCycleOf(p0.phase, tileCycleNow(p0.phase, x).cycle + 1);
    const lead = next.startsAt - x;
    if (lead < KINDS_LEAD_MS || lead > KINDS_LEAD_MS + 10_000) continue;
    const p1 = L.byKey.get("1,-2")!;
    const n1 = tileCycleOf(p1.phase, tileCycleNow(p1.phase, x).cycle + 1);
    return { offset: x - real, t0: next.startsAt, t1: n1.startsAt };
  }
  throw new Error("no offset found");
}

// ---------------------------------------------------------------- HTTP

async function cron(name: string): Promise<{ status: number; json: any }> {
  const r = await fetch(`${WEB}/api/cron/${name}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` } });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function getJson(p: string): Promise<{ status: number; json: any }> {
  const r = await fetch(`${WEB}${p}`);
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---------------------------------------------------------------- phase-kinds

async function phaseKinds(): Promise<void> {
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 2 });
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as any[];
  const secret = process.env.WORLD_PLAN_SECRET?.trim();
  check(!!secret, "WORLD_PLAN_SECRET is set (the plans' commitment, as the web's planner makes it)");
  if (!secret) return void (await pool.end());

  // ---- seed: the server open at level 2 for the last two hours (its tiles' cycles open), all seven resources released.
  await q(`insert into world_servers (id, name, region, layout_id, status, hosts, sort) values ('eu1', 'EU-1', 'EU', $1, 'starting', 1, 0) on conflict (id) do nothing`, [TILE.LAYOUT_ID]);
  await q(`delete from world_tile_open where world_id = 'eu1'`);
  await q(`insert into world_tile_open (world_id, at, level, prev_level, source, reason) values ('eu1', $1, 0, null, 'init', 'wp10 kinds'), ('eu1', $2, $3, 0, 'override', 'wp10 kinds')`, [new Date(wnow() - 3 * 3_600_000), new Date(wnow() - 2 * 3_600_000), LEVEL]);
  await q(`insert into seasons (id, name, starts_at, ends_at, rules_version, status) values ('wp10live', 'Season live', $1, $2, '1.0-draft', 'live') on conflict (id) do nothing`, [new Date(wnow() - 7 * 86_400_000), new Date(wnow() + 60 * 86_400_000)]);
  await q(`insert into economy_params (key, value) values ('released_resources', $1::jsonb) on conflict (key) do update set value = excluded.value`, [JSON.stringify(["oil", "water", "provisions", "scrap", "electronics", "gold", "serum"])]);
  const guilds = await q(`select id::text as id, tag from guilds where tag in ('IW', 'DUST') order by tag desc`);
  const members = await q(`select m.user_id::text as uid, u.nickname as nick, m.guild_id::text as g from guild_members m join users u on u.id = m.user_id where m.guild_id = any($1::uuid[]) order by u.nickname`, [guilds.map((g: any) => g.id)]);
  const iw = guilds.find((g: any) => g.tag === "IW");
  const dust = guilds.find((g: any) => g.tag === "DUST");
  const crewOf = (g: any) => members.filter((m: any) => m.g === g?.id).slice(0, 2).map((m: any) => ({ ...m, tag: g.tag }));
  const crews = [...crewOf(iw), ...crewOf(dust)];
  check(crews.length === 4, `four seeded members of [IW] and [DUST] for the raiders (${crews.map((c: any) => `[${c.tag}] ${c.nick}`).join(", ")})`);

  // ---- 1. the plans, before the host is up (the rooms of these cycles take the yard set from them at their prewarm).
  const plans = new Map<Kind, { id: string; tile: string; cycle: number; t0: number; tier: number; cap: number; seedHash: string }>();
  for (const r of RUNS) {
    const t = L.byKey.get(r.tile)!;
    const next = tileCycleOf(t.phase, tileCycleNow(t.phase, wnow()).cycle + 1);
    const w = planWindow(r.kind, next.startsAt, next.wipeAt);
    const cap = eventCapUnits(r.kind, t.tier);
    const seedHash = createHash("sha256").update(createHmac("sha256", Buffer.from(secret, "utf8")).update(`eu1:${r.tile}:${next.cycle}`).digest()).digest("hex");
    const id = randomUUID();
    await q(`delete from world_events where world_id = 'eu1' and tile_key = $1 and tile_cycle = $2`, [r.tile, next.cycle]);
    await q(
      `insert into world_events (id, world_id, tile_key, tile_cycle, tier, kind, state, starts_at, ends_at, cap, seed_hash, summary)
       values ($1, 'eu1', $2, $3, $4, $5, 'PLANNED', $6, $7, $8, $9, $10::jsonb)`,
      [id, r.tile, next.cycle, t.tier, r.kind, new Date(w.startsAt), new Date(w.endsAt), cap, seedHash, JSON.stringify({ plan: { by: "kinds-live" } })],
    );
    plans.set(r.kind, { id, tile: r.tile, cycle: next.cycle, t0: next.startsAt, tier: t.tier, cap, seedHash });
    log(`plan: ${RES_EVENTS.KINDS[r.kind].name} on ${r.tile} (T${t.tier}) cycle ${next.cycle}: starts ${Math.round((w.startsAt - wnow()) / 1000)} s from now, cap ${cap}`);
  }
  check(plans.size === RUNS.length, `${plans.size} plan(s) written: ${[...plans].map(([k, p]) => `${RES_EVENTS.KINDS[k].name} T${p.tier} cap ${p.cap}`).join(", ")} (caps in units)`);

  // ---- 2. the host, in process.
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const { killPlayer } = await import("../../apps/game-server/src/sim/death.js");
  const { damagePlayer } = await import("../../apps/game-server/src/sim/combat.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; stop(): void; poll(): Promise<void> };
  check(dir.kind === "hex", "index.ts runs a hex host in this process");
  const until = async (cond: () => boolean | Promise<boolean>, ms: number, step = 500) => {
    const t = Date.now() + ms;
    while (!(await cond()) && Date.now() < t) await sleep(step);
    return cond();
  };
  const roomOf = (key: string, cyc: number) => dir.allRooms().find((e: any) => e.key === key && e.registered && !e.wiped && e.tc.cycle === cyc);

  // ---- 3. each plan reaches its room: the yard set, the plan applied (assignment or the raids/open answer).
  for (const [kind, p] of plans) {
    check(await until(() => !!roomOf(p.tile, p.cycle), Math.max(60_000, p.t0 - wnow() + 60_000), 1_000), `${kind}: the room of ${p.tile} cycle ${p.cycle} opens and registers`);
    const e = roomOf(p.tile, p.cycle);
    if (!e) continue;
    const m = e.room.match;
    check(await until(() => m.resEvents.plan?.id === p.id, 60_000), `${kind}: the host applied the plan (cap ${m.resEvents.cap}, yard set ${e.siteKind})`);
    check(e.siteKind === RES_EVENTS.KINDS[kind].site, `${kind}: the room's yard set is ${RES_EVENTS.KINDS[kind].site}`);
  }

  // ---- the raiders: two of [IW] and two of [DUST], as arrivals through a gate (a transit snapshot of a seeded member).
  function arrive(m: any, c: any, i: number): any {
    const items = [
      { key: "w1", uid: `k${i}-${randomUUID().slice(0, 8)}`, def: "rifle", qty: 1, rarity: 2, dur: 90, mag: 30, origin: "loadout" },
      { key: "armor", uid: `k${i}-${randomUUID().slice(0, 8)}`, def: "armor_3", qty: 1, rarity: 2, dur: 80, origin: "loadout" },
      { key: "bp", uid: `k${i}-${randomUUID().slice(0, 8)}`, def: "backpack_3", qty: 1, rarity: 1, dur: 100, origin: "loadout" },
      { key: "p0", def: "ammo_light", qty: 90, rarity: 0, dur: 0, origin: "store" },
    ];
    const from = m.gates.views[0]?.to ?? "1,0";
    const rt = m.arriveHuman({
      v: 1, hopId: `kinds-${randomUUID()}`, entryId: randomUUID(), legNo: 0, userId: c.uid, nickname: c.nick, guildId: c.g, side: c.g, guild: c.tag, level: 10, guest: false, loadoutId: "",
      fromTile: from, fromSlot: 0, sessionMs: 9 * MIN, hp: 100, items, res: [], creditedTiers: 2, gateFlags: 0,
      leg: { legNo: 0, matchId: randomUUID(), tileKey: from, tier: L.byKey.get(from)?.tier ?? 2, enteredAtMs: 0, leftAtMs: 1, stats: { shotsFired: 0, dmgDealt: 0, containersSearched: 0, corpsesSearched: 0, bossKills: 0 }, tierMs: [1, 0, 0, 0], victims: [], kills: [], bossHits: [] },
      itemsHash: itemsHashOf(items),
    });
    rt.connected = true;
    rt.idleSince = -1;
    rt.self.shieldUntil = 0;
    return rt;
  }
  const put = (rt: any, x: number, y: number) => {
    rt.pub.x = rt.prevX = x;
    rt.pub.y = rt.prevY = y;
  };
  /** The event's guards and the posts around it out of the way (a channel breaks on damage). */
  const clear = (m: any, at: { x: number; y: number }, r = 2_200, keep = "") => {
    let n = 0;
    for (const rt of m.allRuntimes()) {
      if (!rt.isNpc || !rt.pub.alive || rt.eventObject || (keep && rt.nickname === keep)) continue;
      if ((rt.pub.x - at.x) ** 2 + (rt.pub.y - at.y) ** 2 <= r * r) {
        killPlayer(m, rt, null, "");
        n++;
      }
    }
    return n;
  };
  const anchors = (m: any, kind: Kind, k: string) => m.map.site.sets.find((s: any) => s.kind === RES_EVENTS.KINDS[kind].site).anchors.filter((a: any) => a.k === k);
  const ev = (m: any) => m.state.wev.get("e");
  const unitsOf = (rt: any) => [...rt.self.slots.values()].filter((it: any) => String(it.def).startsWith("res_")).reduce((s: number, it: any) => s + it.qty, 0);
  const keepAlive = (m: any, rts: any[]) => {
    for (const rt of rts) {
      if (!rt.pub.alive) continue;
      rt.lastInputAt = m.now();
      rt.pub.hp = rt.pub.maxHp;
    }
  };

  // Each event's own script, run side by side.
  async function runKind(kind: Kind): Promise<void> {
    const p = plans.get(kind)!;
    const e = roomOf(p.tile, p.cycle);
    if (!e) return;
    const m = e.room.match;
    const d = RES_EVENTS.KINDS[kind];
    const start = p.t0 + d.startMs;
    await until(() => wnow() >= start - 5_000, start - wnow() + 60_000, 1_000);
    const rts = crews.map((c: any, i: number) => arrive(m, c, i));
    const alive = setInterval(() => keepAlive(m, rts), 1_000);
    try {
      check(await until(() => ev(m)?.state === WEV_STATE.ACTIVE, 30_000), `${kind}: ACTIVE at ${Math.round(d.startMs / 60_000)}:00 of the cycle`);
      const centre = m.resEvents.center ?? { x: m.map.width / 2, y: m.map.height / 2 };
      // The lab's Chemist is the event itself: its guards go, it stays (a boss killed by nobody burns its cases).
      log(`${kind}: ${clear(m, centre, 2_200, kind === "lab" ? "Chemist" : "")} guards cleared around the yard`);
      if (kind === "scrap" || kind === "crash") {
        // Two objects at once (a wreck / a terminal each), one raider of each side on its own.
        const k = kind === "scrap" ? "wreck" : "terminal";
        const pts = anchors(m, kind, k);
        const open = () => (decodeEventAux(ev(m)?.aux ?? "").o ?? []) as number[];
        check(await until(() => open().filter((u) => u > 0).length >= 2, 20_000), `${kind}: ${open().filter((u) => u > 0).length} ${k}s open (units left ${open().join(",")})`);
        const idx = open().map((u, i) => (u > 0 ? i : -1)).filter((i) => i >= 0).slice(0, 2);
        const workers = [rts[0], rts[2]];
        idx.forEach((i, j) => put(workers[j], pts[i].x, pts[i].y));
        await sleep(1_500);
        const started = workers.map((w) => m.interact(w.id));
        check(started.every(Boolean), `${kind}: F at the ${k}s starts both channels`);
        const ms = kind === "scrap" ? RES_MECH.SCRAP.CHANNEL_MS : RES_MECH.CRASH.HACK_MS;
        const clearing = setInterval(() => clear(m, centre), 5_000);
        await until(() => workers.every((w) => unitsOf(w) > 0), ms + 30_000, 1_000);
        clearInterval(clearing);
        check(workers.every((w) => unitsOf(w) > 0), `${kind}: both ${k}s gave their units — [IW] ${unitsOf(workers[0])}, [DUST] ${unitsOf(workers[1])} (minted ${m.resEvents.minted})`);
      } else if (kind === "vault") {
        const door = anchors(m, "vault", "drill")[0];
        const a = rts[0];
        put(a, door.x, door.y);
        await sleep(1_500);
        check(m.interact(a.id), "vault: F at the door plants the drill (5 s)");
        const clearing = setInterval(() => clear(m, door), 4_000);
        check(await until(() => !!m.resEvents.vault?.drill?.pub.alive, RES_MECH.VAULT.PLANT_MS + 10_000), "vault: the drill stands (an event object, its own sprite on the client)");
        put(a, door.x + 300, door.y + 200);
        check(await until(() => (m.resEvents.vault?.openings ?? 0) >= 1, RES_MECH.VAULT.DRILL_MS + 30_000, 2_000), `vault: the drill opens the vault alone in ${RES_MECH.VAULT.DRILL_MS / 1000} s (opening 1)`);
        const box = [...m.containers.targets.values()].find((t: any) => t.key === "kvb1");
        check(!!box, "vault: the opening fills the vault box kvb1");
        if (box) {
          const b = rts[2];
          clear(m, door);
          put(b, box.x, box.y);
          await sleep(1_000);
          check(m.openSearch(b.id, box.key), "vault: [DUST] searches the box");
          await sleep(RES_MECH.VAULT.SEARCH_MS + 3_000);
          m.invTakeAll(b.id);
          check(unitsOf(b) > 0, `vault: [DUST] takes ${unitsOf(b)} gold bars — minted to the taker, not the driller (minted ${m.resEvents.minted})`);
        }
        clearInterval(clearing);
      } else {
        // Serum Lab: the Chemist wakes at 15:00 with its guards; both sides shoot it down, the cases split by damage.
        const boss = () => m.allRuntimes().find((rt: any) => rt.nickname === "Chemist" && rt.pub.alive);
        check(await until(() => !!boss(), 30_000), "lab: the Chemist stands at 15:00");
        const c = boss();
        if (c) {
          clear(m, c.pub, 2_400, "Chemist");
          const [a, , b] = rts;
          put(a, c.pub.x - 200, c.pub.y);
          put(b, c.pub.x + 200, c.pub.y);
          for (let k = 0; k < 12 && c.pub.alive; k++) {
            damagePlayer(m, c, 70, a, "rifle", c.pub.x, c.pub.y);
            if (k % 2 === 0) damagePlayer(m, c, 40, b, "rifle", c.pub.x, c.pub.y);
            await sleep(400);
          }
          for (let k = 0; k < 20 && c.pub.alive; k++) {
            damagePlayer(m, c, 80, a, "rifle", c.pub.x, c.pub.y);
            await sleep(300);
          }
          check(!c.pub.alive, "lab: the Chemist is down (both sides hit it)");
          await sleep(2_000);
          const ia = m.resEvents.sideUnits.get(iw.id) ?? 0;
          const ib = m.resEvents.sideUnits.get(dust.id) ?? 0;
          check(ia > 0 && ib > 0 && ia <= sideQuotaUnits(p.cap) && ia + ib === m.resEvents.minted, `lab: the cases by side damage within the quota — [IW] ${ia}, [DUST] ${ib} (quota ${sideQuotaUnits(p.cap)}, minted ${m.resEvents.minted})`);
        }
      }
      // ---- W: the mints landed (the post queue's lane of this event), the book and its journal.
      await sleep(4_000);
      const minted = m.resEvents.minted;
      const ok = await until(async () => Number((await q("select count(*)::int as n from resource_units where event_id = $1", [p.id]))[0].n) === minted, 60_000, 2_000);
      const rows = await q("select state, count(*)::int as n from resource_units where event_id = $1 group by state", [p.id]);
      const jr = Number((await q("select count(*)::int as n from resource_unit_events where event_id = $1 and reason = 'mint'", [p.id]))[0].n);
      const st = (await q("select state from world_events where id = $1", [p.id]))[0]?.state;
      // ACTIVE, or already DONE when the grants used the whole cap (DEPLETED: the lab's 400 cases at the Chemist's death).
      check(ok && jr === minted && (st === "ACTIVE" || (st === "DONE" && minted === p.cap)), `${kind}: W has the ${minted} units (${rows.map((r: any) => `${r.state} ${r.n}`).join(", ")}), ${jr} mint rows in the journal, the event ${st}`);
      // ---- the event's end: EXPIRED at its window's end → the summary → DONE on W, r revealed.
      const endAt = p.t0 + d.endMs;
      log(`${kind}: waiting for the end (${Math.round((endAt - wnow()) / 1000)} s)`);
      const done = await until(async () => (await q("select state from world_events where id = $1", [p.id]))[0]?.state === "DONE", endAt - wnow() + 120_000, 3_000);
      const row = (await q("select end_state, minted, seed, seed_hash from world_events where id = $1", [p.id]))[0];
      const end = minted === p.cap ? "DEPLETED" : "EXPIRED";
      check(done && row?.end_state === end && Number(row?.minted) === minted, `${kind}: ${row?.end_state} → DONE on W (${end} expected: minted ${row?.minted} of ${p.cap})`);
      const parts = await q("select guild_id::text as g, units from world_event_participants where event_id = $1 order by units desc", [p.id]);
      check(parts.length >= 2 && parts.reduce((s: number, x: any) => s + Number(x.units), 0) === minted, `${kind}: the sides at DONE — ${parts.map((x: any) => `${x.g === iw.id ? "IW" : x.g === dust.id ? "DUST" : x.g ?? "solo"} ${x.units}`).join(", ")}`);
      check(!!row?.seed && createHash("sha256").update(Buffer.from(row.seed, "hex")).digest("hex") === row.seed_hash, `${kind}: r revealed, sha256(r) = the plan's seed_hash`);
      const pub = await getJson(`/api/world/events/${p.id}`);
      check(pub.status === 200 && pub.json?.state === "DONE" && pub.json?.seed === row?.seed, `${kind}: GET /api/world/events/<id> — DONE, r shown`);
    } finally {
      clearInterval(alive);
    }
  }

  await Promise.all(RUNS.map((r) => runKind(r.kind).catch((err) => check(false, `${r.kind}: ${err instanceof Error ? err.stack : String(err)}`))));
  // The run's own events against the book's rules (the nightly checks' SQL, on these events only): Σ = count(*) = minted
  // ≤ cap, every unit's journal starts with its mint and ends in its state.
  const ids = [...plans.values()].map((p) => p.id);
  const eq = await q(
    `select e.id::text as id from world_events e left join (select event_id, count(*)::int as n, max(seq) as top from resource_units group by event_id) u on u.event_id = e.id
     where e.id = any($1::uuid[]) and (coalesce(u.n, 0) > e.cap or coalesce(u.top, 0) > e.cap or (e.state = 'DONE' and e.minted <> coalesce(u.n, 0)))`,
    [ids],
  );
  const jr = await q(
    `select u.event_id::text || ':' || u.seq as id from resource_units u
     left join lateral (select j.to_state from resource_unit_events j where j.event_id = u.event_id and j.seq = u.seq order by j.id desc limit 1) last on true
     left join lateral (select j.reason from resource_unit_events j where j.event_id = u.event_id and j.seq = u.seq order by j.id limit 1) first on true
     where u.event_id = any($1::uuid[]) and (last.to_state is distinct from u.state or first.reason not in ('mint', 'mint_late'))`,
    [ids],
  );
  check(eq.length === 0 && jr.length === 0, `the run's events: the book's equation holds and every unit's journal is whole (${eq.length} event(s), ${jr.length} unit(s) off)`);
  const inv = await cron("invariants");
  const failedRes = ((inv.json?.failed ?? []) as Array<{ key: string }>).filter((f) => f.key.startsWith("resource_") || f.key === "donation_units");
  check(inv.status === 200 && failedRes.length === 0, `cron invariants: the resource checks are clean, the journal included (${inv.status}; failed elsewhere: ${(inv.json?.failed ?? []).map((f: any) => f.key).join(", ") || "none"})`);
  log(`${fails} failed check(s)`);
  await pool.end().catch(() => {});
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

const [cmd] = process.argv.slice(2);
if (cmd === "kinds-offset") console.log(JSON.stringify(kindsOffset()));
else if (cmd === "phase-kinds") await phaseKinds();
else {
  console.error("usage: kinds-live.mts kinds-offset | phase-kinds");
  process.exitCode = 2;
}
