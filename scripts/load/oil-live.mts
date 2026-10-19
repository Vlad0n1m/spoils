/**
 * WP-10 «Готово, когда» on a local world (docs/HEX_WORLD_PLAN.md §1 WP-10): an oil pump on a T3 tile goes the whole way —
 * the plan → the announcement → the contest → the units carried out through the gates → the donation → the points. Drives a
 * local `next dev` web (SPOILS_HEX=1, its own database) and an in-process hex host (apps/game-server index.ts) the way the
 * client does (guest-free: registered players, POST /api/world/join on a T1, colyseus.js, C2S.GATE / TRANSIT / READY,
 * C2S.INPUT); the test drives what a player's hands would: positions (a test does not walk), the guards cleared and the PvP
 * hits through the sim's own functions (killPlayer, damagePlayer), a heal between hits. Nothing here talks to anything but
 * the two local URLs; secrets come from the environment and are never printed.
 *
 *   tsx scripts/load/oil-live.mts oil-plan    → {"offset","secret","tile","cycle","t0"}: the WORLD_DEV_CLOCK_OFFSET_MS that puts
 *       "now" OIL_LEAD_MS before the next cycle of the T3 tile, with the T1 / T2 tiles of the route open long enough, and
 *       the WORLD_PLAN_SECRET whose draw plans oil there (the planner's own decidePlan over every tile due that minute)
 *   tsx scripts/load/oil-live.mts phase-oil   the run (≈ 35 min): seed (server at L1, a live season, two guilds ≥ 72 h old
 *       with three level-10 members each, released resources, event_density 2), the host, the plan by cron
 *       world-event-plan, the feed line, the T3 room's ANNOUNCED pill and its ticker line, PLAY → T1 → T2 → T3 over
 *       WebSocket, ACTIVE, the pump RUNNING for [IW], [DUST] contests (CONTESTED, the spotlight, > CONTEST_DMG exchanged),
 *       [IW] carries barrels out T3 → T2 → T1 and extracts, donates before DONE (points wait), EXPIRED → DONE (contested for
 *       both), the points written once, r revealed, the invariants clean.
 *
 * Env: LIVE_WEB (http://127.0.0.1:3101), LIVE_HOST_PORT (2701), LIVE_DB (the web's DATABASE_URL), CRON_SECRET,
 * GAME_SERVER_HMAC_SECRET and WORLD_DEV_CLOCK_OFFSET_MS / WORLD_PLAN_SECRET as the web has them (from oil-plan);
 * OIL_LEAD_MS (default 8 min) for oil-plan on a slow stand.
 */

import { createHash, createHmac, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import { REPO, loadColyseus, loadShared, sleep } from "./lib.mjs";

const shared = await loadShared();
const { hexLayout, tilesAtLevel, tileCycleNow, tileCycleOf, TILE, PROTOCOL_V, S2C, SERVER, RES_PLAN, RES_EVENTS, OIL, KOTH_CTL, WEV_STATE, SEASON_RULES, decidePlan, planDrawOf, planWindow, eventCapUnits, sideQuotaUnits } = shared;
const WEB = process.env.LIVE_WEB ?? "http://127.0.0.1:3101";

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
const HOST_PORT = Number(process.env.LIVE_HOST_PORT ?? 2701);
const L = hexLayout();
const L1 = tilesAtLevel(1, L) as string[];
const offset = () => Number(process.env.WORLD_DEV_CLOCK_OFFSET_MS ?? 0);
const wnow = () => Date.now() + offset();
const MIN = 60_000;
const log = (m: string) => console.log(`[oil ${new Date(wnow()).toISOString().slice(11, 19)}] ${m}`);
let fails = 0;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) {
    fails++;
    process.exitCode = 1;
  }
};

/** The route: a T1 entry, its T2 neighbour, the T3 behind it (the pump), and back. */
const T1 = "1,-1";
const T2 = "2,-1";
const T3 = "3,-1";
/** How long before the T3 cycle the run starts (the planner's window is (LATE_MS, LEAD_MS]; next dev needs a minute). */
/** How far before the T3 cycle oil-plan puts "now" (env OIL_LEAD_MS; ≥ RES_PLAN.LATE_MS + the stand's start-up, which
 * on a loaded machine — `next dev` compiling, the host building its tile runtimes — can take minutes). */
const OIL_LEAD_MS = Number(process.env.OIL_LEAD_MS ?? 8 * MIN);

// ---------------------------------------------------------------- oil-plan: the offset and the secret

function dueTiles(x: number): Array<{ key: string; tier: 2 | 3 | 4; biome: any; cycle: number; startsAt: number; wipeAt: number }> {
  const out: Array<{ key: string; tier: 2 | 3 | 4; biome: any; cycle: number; startsAt: number; wipeAt: number }> = [];
  for (const k of L1) {
    const t = L.byKey.get(k)!;
    if (t.tier === 1) continue;
    const cur = tileCycleNow(t.phase, x);
    for (const c of [cur, tileCycleOf(t.phase, cur.cycle + 1)]) {
      const lead = c.startsAt - x;
      if (lead > RES_PLAN.LATE_MS && lead <= RES_PLAN.LEAD_MS) out.push({ key: k, tier: t.tier, biome: t.biome, cycle: c.cycle, startsAt: c.startsAt, wipeAt: c.wipeAt });
    }
  }
  return out.sort((a, b) => a.startsAt - b.startsAt || a.key.localeCompare(b.key));
}

/** What planServer writes at `x` with `secret` (H = 0, Gd = 0, density 2, phase-1 resources, an empty server). */
function simulate(x: number, secret: string): Map<string, string | null> {
  const existing: any[] = [];
  const lastByKind: Record<string, number> = {};
  const out = new Map<string, string | null>();
  for (const t of dueTiles(x)) {
    const r = createHmac("sha256", Buffer.from(secret, "utf8")).update(`eu1:${t.key}:${t.cycle}`).digest();
    const d = decidePlan(
      { now: x, tile: { key: t.key, tier: t.tier, biome: t.biome, cycle: t.cycle, cycleStartsAt: t.startsAt, cycleEndsAt: t.wipeAt }, h: 0, gd: 0, density: 2, released: ["oil", "water", "provisions"], existing, lastByKind, capMode: RES_EVENTS.CAP_MODE },
      planDrawOf(r),
    );
    out.set(`${t.key}#${t.cycle}`, d.kind);
    if (!d.kind) continue;
    const w = planWindow(d.kind, t.startsAt, t.wipeAt);
    existing.push({ tileKey: t.key, kind: d.kind, tier: t.tier, startsAt: w.startsAt, endsAt: w.endsAt, cap: RES_EVENTS.KINDS[d.kind] ? eventCapUnits(d.kind, t.tier) : 0 });
    if (RES_EVENTS.KINDS[d.kind]) lastByKind[d.kind] = w.startsAt;
  }
  return out;
}

function oilPlan(): { offset: number; secret: string; tile: string; cycle: number; t0: number } {
  const real = Date.now();
  const t3 = L.byKey.get(T3)!;
  for (let x = real + 60_000; x < real + 3 * TILE.CYCLE_MS; x += 5_000) {
    const next = tileCycleOf(t3.phase, tileCycleNow(t3.phase, x).cycle + 1);
    const lead = next.startsAt - x;
    if (lead < OIL_LEAD_MS || lead > OIL_LEAD_MS + 20_000) continue;
    const c1 = tileCycleNow(L.byKey.get(T1)!.phase, x);
    const c2 = tileCycleNow(L.byKey.get(T2)!.phase, x);
    // T1: PLAY now (its lobby open); T2: the raiders wait there until the T3 cycle starts — it must not wipe before they
    // go on. On the way back (~+18 min) the gates lead into whatever cycle of T2 / T1 runs then.
    if (c1.lobbyCloseAt - x < 3 * MIN) continue;
    if (c2.gateCloseAt - x < OIL_LEAD_MS + 3 * MIN || x - c2.startsAt < MIN) continue;
    for (let n = 0; n < 4_000; n++) {
      const secret = `wp10-live-${n}`;
      const plans = simulate(x, secret);
      if (plans.get(`${T3}#${next.cycle}`) === "oil") return { offset: x - real, secret, tile: T3, cycle: next.cycle, t0: next.startsAt };
    }
  }
  throw new Error("no offset / secret found");
}

// ---------------------------------------------------------------- HTTP as a browser would

interface Session {
  cookie: string;
  userId?: string;
  nick?: string;
}

/**
 * fetch, again on a connection reset before any answer (undici reuses a keep-alive socket `next dev` has just closed —
 * the request never reached a handler, so a repeat is safe), up to 3 tries.
 */
async function fetchRetry(url: string, init: RequestInit): Promise<Response> {
  for (let n = 1; ; n++) {
    try {
      return await fetch(url, init);
    } catch (e) {
      const code = (e as { cause?: { code?: string } })?.cause?.code;
      if (n >= 3 || !(code === "ECONNRESET" || code === "UND_ERR_SOCKET" || code === "ECONNREFUSED")) throw e;
      await sleep(500 * n);
    }
  }
}

async function api(s: Session | null, method: string, p: string, body?: unknown, extra: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const headers: Record<string, string> = { origin: WEB, "sec-fetch-site": "same-origin", ...extra };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (s?.cookie) headers.cookie = s.cookie;
  const r = await fetchRetry(`${WEB}${p}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.getSetCookie?.() ?? [];
  if (s && set.length) s.cookie = set.map((c) => c.split(";")[0]).join("; ");
  const text = await r.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 200) };
  }
  return { status: r.status, json };
}

async function cron(name: string): Promise<{ status: number; json: any }> {
  const r = await fetchRetry(`${WEB}/api/cron/${name}`, { headers: { authorization: `Bearer ${process.env.CRON_SECRET ?? ""}` } });
  return { status: r.status, json: await r.json().catch(() => null) };
}

// ---------------------------------------------------------------- the game client

const { Client } = (await loadColyseus()) as { Client: new (url: string) => any };

interface Conn {
  room: any;
  hello: any;
  outcome: Promise<any>;
  /** Every S2C.EV batch this socket got (resource notices, the spotlight, the ticker). */
  evs: any[];
  seq: number;
}

function wire(room: any, hello: any): Conn {
  const c: Conn = { room, hello, outcome: new Promise(() => {}), evs: [], seq: 0 };
  let outRes: (x: any) => void = () => {};
  c.outcome = new Promise((r) => (outRes = r));
  room.onMessage(S2C.OUTCOME, (m: any) => outRes(m));
  room.onMessage(S2C.EV, (m: any) => c.evs.push(m));
  for (const t of [S2C.PARTY, S2C.PONG, S2C.SETTLED, "spectate", "inv_err"]) room.onMessage(t, () => {});
  return c;
}

async function joined(room: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("no JOINED")), 10_000);
    room.onMessage(S2C.JOINED, (m: any) => {
      clearTimeout(to);
      resolve(m);
    });
  });
}

async function connect(join: any): Promise<Conn> {
  const client = new Client(`ws://127.0.0.1:${HOST_PORT}${join.hex?.hostPath ?? ""}`);
  const room = await client.joinById(join.roomId, { ticket: join.ticket, mapHash: join.hex.mapHash });
  const c = wire(room, null);
  c.hello = await joined(room);
  return c;
}

/** A still input sample (no move, no shot): what keeps a holder "giving input" (OIL.INPUT_MS). */
function still(c: Conn): void {
  try {
    c.room.send("input", { seq: ++c.seq, mx: 0, my: 0, aim: 0, fire: false });
  } catch {
    /* the socket closed (a hop) */
  }
}

// ---------------------------------------------------------------- phase-oil

async function phaseOil(): Promise<void> {
  const tile = process.env.OIL_TILE ?? T3;
  const cycle = Number(process.env.OIL_CYCLE);
  check(Number.isFinite(cycle) && tile === T3, `the plan's tile ${tile}, cycle ${cycle} (from oil-plan)`);
  const t0 = tileCycleOf(L.byKey.get(T3)!.phase, cycle).startsAt;
  log(`T3 ${T3} cycle ${cycle} starts in ${Math.round((t0 - wnow()) / 1000)} s`);
  const pg = createRequire(path.join(REPO, "apps/web/package.json"))("pg");
  const pool = new pg.Pool({ connectionString: process.env.LIVE_DB, max: 2 });
  const q = async (text: string, params: unknown[] = []) => (await pool.query(text, params)).rows as any[];

  // ---- seed: the server at L1 for two hours, a live season, the release, the density.
  await q(`insert into world_servers (id, name, region, layout_id, status, hosts, sort) values ('eu1', 'EU-1', 'EU', $1, 'starting', 1, 0) on conflict (id) do nothing`, [TILE.LAYOUT_ID]);
  if (Number((await q("select count(*)::int as n from world_tile_open where world_id = 'eu1'"))[0].n) === 0) {
    await q(`insert into world_tile_open (world_id, at, level, prev_level, source, reason) values ('eu1', $1, 0, null, 'init', 'wp10 live'), ('eu1', $2, 1, 0, 'override', 'wp10 live')`, [new Date(wnow() - 3 * 3_600_000), new Date(wnow() - 2 * 3_600_000)]);
  }
  await q(`insert into seasons (id, name, starts_at, ends_at, rules_version, status) values ('wp10live', 'Season live', $1, $2, '1.0-draft', 'live') on conflict (id) do nothing`, [new Date(wnow() - 7 * 86_400_000), new Date(wnow() + 60 * 86_400_000)]);
  await q(`insert into economy_params (key, value) values ('released_resources', '["oil", "water", "provisions"]'::jsonb) on conflict (key) do update set value = excluded.value`);
  // ×2: the event roll's chance doubles (EVENT_P × density); the hour budget's floor (hourBudgetFloorBp, 400 BP in "units") lets a T3 oil (300 BP) in on an empty server (HW §9.2).
  await q(`insert into economy_params (key, value) values ('event_density', '2'::jsonb) on conflict (key) do update set value = excluded.value`);

  // ---- the host, in process (index.ts itself).
  await import("../../apps/game-server/src/index.js");
  const { activeAdmitter } = await import("../../apps/game-server/src/world/admission.js");
  const { killPlayer } = await import("../../apps/game-server/src/sim/death.js");
  const { damagePlayer } = await import("../../apps/game-server/src/sim/combat.js");
  const dir = activeAdmitter() as unknown as { kind: string; allRooms(): any[]; stop(): void; poll(): Promise<void>; heartbeat(): Promise<void> };
  check(dir.kind === "hex", "index.ts runs a hex host in this process");
  const until = async (cond: () => boolean | Promise<boolean>, ms: number, step = 200) => {
    const t = Date.now() + ms;
    while (!(await cond()) && Date.now() < t) await sleep(step);
    return cond();
  };
  const roomOf = (key: string, cyc?: number) => dir.allRooms().find((e: any) => e.key === key && e.registered && !e.wiped && (cyc === undefined ? wnow() >= e.tc.startsAt && wnow() < e.tc.wipeAt : e.tc.cycle === cyc));
  check(await until(() => [T1, T2].every((k) => !!roomOf(k)), 60_000), `the route's rooms are open: ${T1}, ${T2}`);
  await dir.poll();
  for (let i = 0; i < 60; i++) {
    const sv = await api(null, "GET", "/api/world/servers");
    if (Array.isArray(sv.json) && sv.json.some((x: any) => x.id === "eu1" && x.status === "open")) break;
    await sleep(500);
  }

  // ---- 1. the plan (cron world-event-plan, as every minute in production).
  const lead = t0 - wnow();
  check(lead > RES_PLAN.LATE_MS && lead <= RES_PLAN.LEAD_MS, `the T3 cycle is in the planner's window: ${Math.round(lead / 1000)} s ahead`);
  const planned = await cron("world-event-plan");
  check(planned.status === 200, `cron world-event-plan answers (${planned.status} ${JSON.stringify(planned.json)?.slice(0, 160)})`);
  const plan = (await q(`select id::text as id, kind, tier, cap, state, seed_hash, starts_at, ends_at, summary from world_events where world_id = 'eu1' and tile_key = $1 and tile_cycle = $2`, [T3, cycle]))[0];
  check(plan?.kind === "oil" && Number(plan?.cap) === eventCapUnits("oil", 3) && plan?.state === "PLANNED", `the plan: ${plan?.kind} on ${T3} cycle ${cycle}, cap ${plan?.cap}, ${plan?.state}`);
  if (!plan) return finish(pool, dir);
  const eventId = plan.id as string;
  check(/^[0-9a-f]{64}$/.test(plan.seed_hash) && plan.summary?.plan?.density === 2, `seed_hash committed with the plan, its inputs kept (density ${plan.summary?.plan?.density}, H ${plan.summary?.plan?.h})`);
  const feed = await q(`select row_to_json(m)::text as j from chat_messages m where channel = 'sys:eu1' order by id desc limit 20`);
  const feedLine = feed.map((r: any) => r.j).find((j: string) => j.includes("Oil pump on"));
  check(!!feedLine, `the world feed announces it: ${feedLine ? JSON.parse(feedLine).body ?? "(line)" : "none"}`);

  // ---- 2. players: two guilds ≥ 72 h old, three level-10 members each (qualified rivals, GS P-4 p. 5).
  const gear = [
    { key: "w1", def: "rifle", rarity: 2 },
    { key: "armor", def: "armor_3", rarity: 2 },
    { key: "bp", def: "backpack_2", rarity: 0 },
  ];
  async function registered(tag: string, i: number): Promise<{ s: Session; uid: string; entries: any[]; nick: string }> {
    const s: Session = { cookie: "" };
    const nick = `${tag.toLowerCase()}${i}${randomUUID().slice(0, 4)}`;
    // Six sign-ups from one machine: each as its own client address (the proxy's x-real-ip), past the per-IP limit.
    const reg = await api(s, "POST", "/api/auth/register", { email: `${nick}@example.test`, nickname: nick, password: randomUUID() }, { "x-real-ip": `10.10.${tag.length}.${i}` });
    if (reg.status !== 200) throw new Error(`register ${nick}: ${reg.status} ${JSON.stringify(reg.json)}`);
    const uid = (await q("select id::text as id from users where nickname = $1", [nick]))[0].id as string;
    await q("update users set level = 10, xp = 20000 where id = $1", [uid]);
    const ids: string[] = [];
    for (const g of gear) ids.push((await q("insert into items (def_id, rarity, durability, state, owner_id, origin) values ($1, $2, 100, 'in_stash', $3, 'seed') returning id::text as id", [g.def, g.rarity, uid]))[0].id);
    await q("insert into stash_stacks (user_id, def_id, qty) values ($1, 'ammo_light', 120) on conflict (user_id, def_id) do update set qty = 120", [uid]);
    for (let k = 0; k < 10; k++) {
      await q(`insert into raid_exits (entry_id, match_id, user_id, exit, report, on_map_ms, at) values ($1, $2, $3, 'extract', '{"firstRaid": 4}'::jsonb, 600000, $4)`, [randomUUID(), randomUUID(), uid, new Date(wnow() - 86_400_000)]);
    }
    const entries = [...gear.map((g, j) => ({ key: g.key, itemId: ids[j], def: g.def, qty: 1 })), { key: "p0", def: "ammo_light", qty: 60 }];
    return { s, uid, entries, nick };
  }
  async function guildOf(tag: string, members: Array<{ uid: string }>): Promise<string> {
    const founded = new Date(wnow() - 10 * 86_400_000);
    const g = (await q(`insert into guilds (name, tag, created_by, created_at) values ($1, $2, $3, $4) returning id::text as id`, [`Guild ${tag}`, tag, members[0]!.uid, founded]))[0].id as string;
    for (const [i, m] of members.entries()) {
      await q(`insert into guild_members (user_id, guild_id, role, joined_at) values ($1, $2, $3, $4)`, [m.uid, g, i === 0 ? "leader" : "member", founded]);
      // The membership's open span (WP-12's guild_base invariant wants one per member).
      await q(`insert into guild_member_history (user_id, guild_id, joined_at) values ($1, $2, $3)`, [m.uid, g, founded]);
    }
    return g;
  }
  const iw = [await registered("IW", 1), await registered("IW", 2), await registered("IW", 3)];
  const dust = [await registered("DUST", 1), await registered("DUST", 2), await registered("DUST", 3)];
  const gIW = await guildOf("IW", iw);
  const gDUST = await guildOf("DUST", dust);
  log(`guilds [IW] ${gIW.slice(0, 8)} and [DUST] ${gDUST.slice(0, 8)}, three level-10 members each`);
  const players = [iw[0]!, iw[1]!, dust[0]!, dust[1]!];
  const conns = new Map<string, Conn>();
  for (const p of players) {
    const join = await api(p.s, "POST", "/api/world/join", { server: "eu1", tile: T1, protocolV: PROTOCOL_V, entries: p.entries });
    if (join.status !== 200) throw new Error(`PLAY ${p.nick}: ${join.status} ${JSON.stringify(join.json)}`);
    conns.set(p.uid, await connect(join.json));
  }
  check(conns.size === 4, `four raiders PLAY on ${T1} with T3 gear over WebSocket`);
  const ticking = setInterval(() => {
    for (const c of conns.values()) still(c);
  }, 1_500);

  // ---- the gates: one session through slot `to`, over WebSocket (C2S.GATE → TRANSIT + 4106 → join B with the ticket → READY).
  async function hop(p: { uid: string; nick: string }, from: string, to: string, cyc?: number): Promise<boolean> {
    const a = roomOf(from);
    if (!a) return false;
    const m = a.room.match;
    const rt = m.currentOf(p.uid);
    if (!rt?.pub.alive) return false;
    await until(() => rt.self.gateReadyAt <= m.clock, 30_000);
    const v = m.gates.views.find((g: any) => g.to === to);
    if (!v) return false;
    const cx = m.map.shape.cx;
    const cy = m.map.shape.cy;
    const d = Math.hypot(cx - v.x, cy - v.y);
    rt.pub.x = rt.prevX = v.x + ((cx - v.x) / d) * 120;
    rt.pub.y = rt.prevY = v.y + ((cy - v.y) / d) * 120;
    const conn = conns.get(p.uid)!;
    let transit: any = null;
    conn.room.onMessage(S2C.TRANSIT, (msg: any) => (transit = msg));
    const closed = new Promise<number>((r) => conn.room.onLeave((code: number) => r(code)));
    // The gate's refusal (sim/gates.ts denyEv → the raider's `gate` notice), read off the room in this process. On a
    // `next dev` stand a route compiling for 20+ s gives `busy` (W's reserve answer late, the neighbour data stale) or
    // `failed` (the commit queued behind that call past HOP.RESERVE_TTL_MS: 409 expired); both pass once the web answers,
    // so the raider presses the gate again, as a player would. Anything else ends the try.
    const emit = m.emit.bind(m);
    let deny: { deny: string; waitMs?: number } | null = null;
    let denied: () => void = () => {};
    m.emit = (e: any) => {
      if (e?.type === "gate" && e.to === rt.rosterIndex) {
        deny = e.msg;
        denied();
      }
      return emit(e);
    };
    let code = -1;
    try {
      for (let n = 1; n <= 5 && !transit; n++) {
        deny = null;
        const refused = new Promise<number>((r) => (denied = () => r(-2)));
        conn.room.send("gate", { slot: v.slot, mapHash: v.mapHash });
        code = await Promise.race([closed, refused, sleep(40_000).then(() => -1)]);
        if (code === -1 && !transit && !rt.transit) {
          // Neither TRANSIT nor a refusal in 40 s and not frozen: the press was lost in a stall of the stand — again.
          log(`${p.nick}: the gate ${from} → ${to} gave no answer in 40 s, try ${n}`);
          await dir.poll();
          continue;
        }
        if (code !== -2) break;
        const d = deny as { deny: string; waitMs?: number } | null;
        log(`${p.nick}: the gate ${from} → ${to} refused: ${d?.deny}${d?.waitMs ? ` (${d.waitMs} ms)` : ""}, try ${n}`);
        if (d?.deny !== "busy" && d?.deny !== "failed" && d?.deny !== "reserve_cooldown") break;
        await dir.poll();
        await sleep(d.deny === "reserve_cooldown" ? (d.waitMs ?? 0) + 500 : 3_000);
      }
    } finally {
      m.emit = emit;
    }
    if (!transit) {
      log(`${p.nick}: no TRANSIT ${from} → ${to} (close ${code})`);
      return false;
    }
    const client = new Client(`ws://127.0.0.1:${HOST_PORT}${transit.hostPath ?? ""}`);
    const room = await client.joinById(transit.roomId, { ticket: transit.ticket, mapHash: v.mapHash });
    const c = wire(room, null);
    c.hello = await joined(room);
    room.send("ready", {});
    conns.set(p.uid, c);
    const b = cyc === undefined ? roomOf(to) : roomOf(to, cyc);
    return !!b && b.room.match.currentOf(p.uid)?.pub.alive === true;
  }
  for (const p of players) check(await hop(p, T1, T2), `${p.nick}: ${T1} → ${T2} through the gate`);

  // ---- 3. the T3 room of the plan's cycle: the plan applied, the pill, the ticker line one minute before the start.
  check(await until(() => !!roomOf(T3, cycle), Math.max(30_000, t0 - wnow() + 30_000), 1_000), `the room of ${T3} cycle ${cycle} opens (prewarm)`);
  const e3 = roomOf(T3, cycle);
  if (!e3) return finish(pool, dir, ticking);
  const m3 = e3.room.match;
  check(await until(() => m3.resEvents.plan?.id === eventId, 30_000), "the host applied the plan to the room (assignment.plans)");
  await until(() => wnow() >= t0 + 3_000, t0 - wnow() + 20_000, 500);
  await dir.poll();
  const ev = () => m3.state.wev.get("e");
  check(ev()?.state === WEV_STATE.ANNOUNCED && ev()?.kind === RES_EVENTS.KINDS.oil.wevKind && ev()?.cap === eventCapUnits("oil", 3), `ANNOUNCED from the cycle start: the pill counts down to ${Math.round((ev()?.at ?? 0) / 1000)} s, cap ${ev()?.cap}`);
  for (const p of players) check(await hop(p, T2, T3, cycle), `${p.nick}: ${T2} → ${T3} (the event room)`);
  // The arrival shield drops when a raider moves (HW §7.1): these stand still, so the test drops it for them.
  for (const p of players) {
    const rt = m3.currentOf(p.uid);
    if (rt) rt.self.shieldUntil = 0;
  }
  const a1 = iw[0]!;
  const a2 = iw[1]!;
  const b1 = dust[0]!;
  const b2 = dust[1]!;
  const rtOf = (p: { uid: string }) => m3.currentOf(p.uid);
  const pump = m3.map.site.sets.find((s: any) => s.kind === "oilfield").anchors.find((x: any) => x.k === "pump");
  const put = (p: { uid: string }, x: number, y: number) => {
    const rt = rtOf(p);
    rt.pub.x = rt.prevX = x;
    rt.pub.y = rt.prevY = y;
  };
  // Everyone waits away from the yard until the start; [IW] steps in when it starts.
  for (const [i, p] of players.entries()) put(p, pump.x + 2_600, pump.y + (i - 1.5) * 150);
  const startAt = t0 + RES_EVENTS.KINDS.oil.startMs;
  const tick = conns.get(a1.uid)!;
  check(await until(() => tick.evs.some((x) => JSON.stringify(x.ticker ?? []).includes("Oil pump starts in")), startAt - wnow() + 10_000, 500), "the tile's ticker says `Oil pump starts in 1:00` a minute before the start");

  // ---- 4. ACTIVE: the garrison holds it GUARDED; cleared, [IW] runs the pump.
  check(await until(() => ev()?.state === WEV_STATE.ACTIVE, startAt - wnow() + 15_000, 500), "ACTIVE at 5:00 (res_state active to W)");
  put(a1, pump.x - 100, pump.y);
  put(a2, pump.x + 100, pump.y);
  check(await until(() => ev()?.ctl === KOTH_CTL.GUARDED, 10_000), "GUARDED while the garrison stands");
  let cleared = 0;
  for (const rt of m3.allRuntimes()) {
    if (rt.isNpc && rt.pub.alive && (rt.pub.x - pump.x) ** 2 + (rt.pub.y - pump.y) ** 2 <= 1_600 ** 2) {
      killPlayer(m3, rt, rtOf(a1), "rifle");
      cleared++;
    }
  }
  log(`the garrison cleared: ${cleared} NPCs`);
  check(await until(() => ev()?.ctl === KOTH_CTL.RUNNING && ev()?.holder === "IW", 10_000), `RUNNING, Held by [${ev()?.holder}]`);
  check(await until(() => m3.resEvents.minted >= 8, 3 * OIL.ROUND_MS + 10_000, 500), `rounds every 30 s: ${m3.resEvents.minted} barrels to [IW]`);
  const grants = conns.get(a1.uid)!.evs.flatMap((x) => x.res ?? []).filter((r: any) => r.t === "res");
  check(grants.length > 0 && grants[0].def === "res_oil", `the holder's toast: +${grants[0]?.qty} Oil barrels`);
  await sleep(2_000);
  const inW = Number((await q("select count(*)::int as n from resource_units where event_id = $1 and state = 'in_raid' and match_id = $2", [eventId, m3.state.matchId]))[0].n);
  check(inW === m3.resEvents.minted, `W's book holds every barrel in the room (${inW} of ${m3.resEvents.minted} in_raid)`);

  // ---- 5. the contest: [DUST] steps in — CONTESTED, the spotlight after 20 s, PvP both ways.
  put(b1, pump.x, pump.y - 120);
  put(b2, pump.x, pump.y + 120);
  check(await until(() => ev()?.ctl === KOTH_CTL.CONTESTED, 10_000), "[DUST] in the zone: Contested — pump stopped");
  const before = m3.resEvents.minted;
  const hit = (from: { uid: string }, to: { uid: string }) => {
    const t = rtOf(to);
    damagePlayer(m3, t, 30, rtOf(from), "rifle", t.pub.x, t.pub.y);
    if (t.pub.hp < 45) t.pub.hp = t.pub.maxHp; // the test's medkit between hits
  };
  for (let k = 0; k < 6; k++) {
    hit(a1, b1);
    hit(b1, a1);
    hit(a2, b2);
    hit(b2, a2);
    await sleep(1_500);
  }
  const ledger = [...m3.resEvents.ledger.hits.values()];
  const iwOut = ledger.filter((h: any) => h.from === gIW && h.fromCanContest).reduce((s: number, h: any) => s + h.dmg, 0);
  const iwIn = ledger.filter((h: any) => h.to === gIW && h.fromCanContest).reduce((s: number, h: any) => s + h.dmg, 0);
  check(iwOut + iwIn >= SEASON_RULES.CONTEST_DMG, `PvP in the zone: [IW] dealt ${Math.round(iwOut)}, took ${Math.round(iwIn)} (≥ CONTEST_DMG ${SEASON_RULES.CONTEST_DMG} together)`);
  const spot = conns.get(b1.uid)!;
  check(await until(() => spot.evs.some((x) => Array.isArray(x.spot) && x.spot.length >= 2), OIL.SPOTLIGHT.AFTER_MS + 15_000, 500), "OIL.SPOTLIGHT: after 20 s of contest the holders show through the fog (EventsMsg.spot)");
  check(m3.resEvents.minted === before, "contested: the pump stands, no barrel");
  // [DUST] withdraws; [IW] runs the pump again.
  put(b1, pump.x + 3_000, pump.y);
  put(b2, pump.x + 3_000, pump.y + 150);
  check(await until(() => ev()?.ctl === KOTH_CTL.RUNNING, 10_000), "[DUST] gone: RUNNING again");
  check(await until(() => m3.resEvents.minted >= before + 4, 2 * OIL.ROUND_MS + 10_000, 500), `two more rounds: ${m3.resEvents.minted} barrels`);

  // ---- 6. a1 carries his barrels out: T3 → T2 → T1 through the gates, then the extract on T1.
  const carried = () => (rtOf(a1)?.self ? [...rtOf(a1).self.slots.values()].filter((it: any) => String(it.def).startsWith("res_")).reduce((s: number, it: any) => s + it.qty, 0) : 0);
  const n1 = carried();
  check(n1 > 0, `${a1.nick} carries ${n1} barrels (load ${rtOf(a1).self.load})`);
  check(await hop(a1, T3, T2), `${a1.nick}: ${T3} → ${T2} with the barrels`);
  await sleep(2_000);
  const m2 = roomOf(T2).room.match;
  const inT2 = Number((await q("select count(*)::int as n from resource_units where event_id = $1 and state = 'in_raid' and match_id = $2", [eventId, m2.state.matchId]))[0].n);
  check(inT2 === n1, `W moved them with the hop: ${inT2} in the ${T2} room`);
  check(await hop(a1, T2, T1), `${a1.nick}: ${T2} → ${T1}`);
  const m1 = roomOf(T1).room.match;
  const rt1 = m1.currentOf(a1.uid);
  const ext = m1.map.extracts.find((x: any) => x.kind !== "paid") ?? m1.map.extracts[0];
  rt1.self.extractArmAt = m1.clock;
  rt1.self.shieldUntil = 0;
  rt1.pub.x = rt1.prevX = ext.x;
  rt1.pub.y = rt1.prevY = ext.y;
  const out: any = await Promise.race([conns.get(a1.uid)!.outcome, sleep(40_000).then(() => null)]);
  check(out?.exit === "extract" && out?.resources?.[0]?.def === "res_oil" && out.resources[0].qty === n1, `extracted on ${T1}: the raid result's resources line — ${out?.resources?.[0]?.qty ?? 0} Oil barrels`);
  await sleep(4_000);
  const stashed = await q("select count(*)::int as n, min(extracted_by::text) as by, min(extracted_guild_id::text) as g from resource_units where event_id = $1 and state = 'in_stash' and owner = $2", [eventId, a1.uid]);
  check(Number(stashed[0].n) === n1 && stashed[0].by === a1.uid && stashed[0].g === gIW, `in the stash: ${stashed[0].n}, extracted by him for [IW]`);
  const st = await api(a1.s, "GET", "/api/stash");
  check(st.json?.resources?.[0]?.units === n1 && st.json.resources[0].own === n1, `GET /api/stash Resources: ${JSON.stringify(st.json?.resources ?? [])}`);

  // ---- 7. the donation before DONE: the base grows at once, the points wait for the event's end.
  const reqId = randomUUID();
  const don = await api(a1.s, "POST", "/api/guild/base/donate", { requestId: reqId, resource: "oil", units: n1 });
  check(don.status === 200 && don.json?.units === n1 && don.json?.scoredUnits === n1 && don.json?.points === 0, `donated ${don.json?.units} · ${don.json?.bp} BP · points ${don.json?.points} (${don.json?.message ?? don.json?.error ?? ""})`);
  const again = await api(a1.s, "POST", "/api/guild/base/donate", { requestId: reqId, resource: "oil", units: n1 });
  check(again.status === 200 && again.json?.units === n1, "a double click (the same requestId) donates once");
  const store = await q("select bp::int as bp from guild_base_store where guild_id = $1 and resource = 'oil'", [gIW]);
  check(Number(store[0]?.bp) === n1, `[IW]'s base: +${store[0]?.bp} BP of oil`);

  // ---- 8. EXPIRED at 25:00 → DONE: contested for both (≥ CONTEST_DMG with a qualified rival), r revealed, the points.
  const endAt = t0 + RES_EVENTS.KINDS.oil.endMs;
  log(`waiting for the event's end (${Math.round((endAt - wnow()) / 1000)} s)`);
  check(await until(async () => (await q("select state from world_events where id = $1", [eventId]))[0]?.state === "DONE", endAt - wnow() + 90_000, 2_000), "EXPIRED at 25:00 → the summary → DONE on W");
  clearInterval(ticking);
  const done = (await q("select state, end_state, minted, contested, seed, seed_hash from world_events where id = $1", [eventId]))[0];
  check(done?.end_state === "EXPIRED" && done?.contested === true, `DONE: ${done?.end_state}, minted ${done?.minted}, contested ${done?.contested}`);
  const parts = await q("select guild_id::text as g, units, contest_dmg, contested from world_event_participants where event_id = $1 order by units desc", [eventId]);
  check(parts.find((p: any) => p.g === gIW)?.contested === true && parts.find((p: any) => p.g === gDUST)?.contested === true, `participants: ${parts.map((p: any) => `${p.g === gIW ? "IW" : p.g === gDUST ? "DUST" : "?"} ${p.units} units, ${p.contest_dmg} dmg, ${p.contested ? "contested" : "uncontested"}`).join("; ")}`);
  check(!!done?.seed && createHash("sha256").update(Buffer.from(done.seed, "hex")).digest("hex") === done.seed_hash, "r revealed after DONE: sha256(r) = the seed_hash published with the plan");
  const pub = await api(null, "GET", `/api/world/events/${eventId}`);
  check(pub.status === 200 && pub.json?.seed === done?.seed, `GET /api/world/events/<id> shows r (${pub.status})`);
  const pts = await q(`select source, raw_points, points, zero_reason, ref_id from season_points where user_id = $1 and source in ('donate', 'trophy')`, [a1.uid]);
  check(pts.length === 1 && pts[0].source === "donate" && Number(pts[0].points) === n1 * SEASON_RULES.DONATE_PTS_PER_BP && pts[0].zero_reason === null && String(pts[0].ref_id).endsWith(`:${eventId}`),
    `the points, once, after DONE: ${pts.map((p: any) => `${p.source} ${p.points}/${p.raw_points} ${p.zero_reason ?? ""} ref ${p.ref_id}`).join("; ")} (= ${n1} × 1 × ${SEASON_RULES.DONATE_PTS_PER_BP} × 1.0)`);
  const sweep = await cron("resource-score");
  check(sweep.status === 200 && sweep.json?.pairs === 0, `cron resource-score finds nothing left (${JSON.stringify(sweep.json)})`);
  const inv = await cron("invariants");
  const failedRes = ((inv.json?.failed ?? []) as Array<{ key: string; status: string; count: number }>).filter((f) => f.key.startsWith("resource_") || f.key === "donation_units");
  check(inv.status === 200 && failedRes.length === 0, `cron invariants: the resource checks are clean (${inv.status}; failed elsewhere: ${(inv.json?.failed ?? []).map((f: any) => f.key).join(", ") || "none"})`);
  log(`the room's book at the end: minted ${m3.resEvents.minted}, quota per side ${sideQuotaUnits(eventCapUnits("oil", 3))}, ${fails} failed check(s)`);
  return finish(pool, dir);
}

async function finish(pool: any, dir: { stop(): void }, ticking?: ReturnType<typeof setInterval>): Promise<void> {
  if (ticking) clearInterval(ticking);
  await pool.end().catch(() => {});
  dir.stop();
  setTimeout(() => process.exit(process.exitCode ?? 0), 500);
}

const [cmd] = process.argv.slice(2);
if (cmd === "oil-plan") {
  console.log(JSON.stringify(oilPlan()));
  setTimeout(() => process.exit(0), 100).unref();
} else if (cmd === "phase-oil") await phaseOil();
else {
  console.error("usage: oil-live.mts oil-plan | phase-oil");
  process.exitCode = 2;
}
