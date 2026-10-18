/**
 * Event planner of the hex world (HW §9.2, cron `world-event-plan`; WP-10). W plans, the host only runs the plan:
 *
 *   - `planWorldEvents` — the minute job (called by /api/cron/world-event-plan after W's world upkeep): every server
 *     under pg_advisory_xact_lock(hash('spoils/plan/' + server)) — the global limits are counted once however many
 *     hosts hold the server. For each OPEN T2–T4 tile whose next cycle starts in (now + RES_PLAN.LATE_MS, now +
 *     RES_PLAN.LEAD_MS] (the plan is written in [T0 − 20 min; T0 − 5 min), else the cycle has no event): the boss
 *     roll, the event roll, the kind (shared decidePlan: MAX_LIVE, the sliding hour budget, the UTC day budget, the
 *     oil guarantee) → `insert into world_events … on conflict do nothing`. summary.plan keeps the inputs (H, Gd, the
 *     budgets) — a void or a skip can be explained from the row. The feed gets `Oil pump on Red Mesa (T3) in 25:00`.
 *   - Honest randomness: r = HMAC-SHA256(WORLD_PLAN_SECRET, `server:tile:cycle`) gives the three draws; the plan
 *     publishes seed_hash = sha256(r) at once, r is revealed after DONE (GET /api/world/events/<id>).
 *   - `cyclePlan` — the yard set and the plan of one tile cycle (raids/open answers `plan`; the assignment gives the
 *     host `siteKind` of each cycle before the room is created);
 *   - `plansForHost` — the plans of a host's tiles for `WorldAssignment.plans` (planned and void, so a host cancels).
 *
 * H — humans in active sessions on the server (the rooms' heartbeats), Gd — guilds with ≥ 2 members in raids there.
 * economy_params.event_density acts from the next planning hour (HW §9.2 «Прозрачность»): the value in force at the
 * start of the current UTC hour (economy_param_log).
 */
import { createHash, createHmac, randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  DEEP_TIERS,
  RES_EVENTS,
  RES_EVENT_KINDS,
  RES_PLAN,
  RESOURCE_KEYS,
  TILE,
  decidePlan,
  eventCapUnits,
  fmtCountdown,
  hexLayout,
  isResEventKind,
  isWorldEventKind,
  planDrawOf,
  planSiteKind,
  planWindow,
  tierName,
  tileCycleNow,
  tileCycleOf,
  tileOpenState,
  type DeepTier,
  type PlannedEvent,
  type ResEventKind,
  type ResourceKey,
  type SiteKind,
  type WorldEventKind,
  type WorldEventPlan,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { baseParams } from "../guild/base";
import { PARAM, getNumberParam } from "../economy/params";
import { levelSource } from "./open-level";
import { postFeedSafe } from "./feed-post";
import { serverLoad } from "./servers";
import { worldServers, type WorldServerRow } from "./world-state";
import { sendAlert } from "../integrity/alert";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const HOUR = 3_600_000;
const DEV_SECRET = "spoils/dev-world-plan";
let warnedDev = false;

/** WORLD_PLAN_SECRET, else HMAC(GAME_SERVER_HMAC_SECRET, "spoils/world-plan/v1"), else (not in production) a dev secret, logged once. */
export function planSecret(env: Readonly<Record<string, string | undefined>> = process.env): Buffer {
  const own = env.WORLD_PLAN_SECRET?.trim();
  if (own) return Buffer.from(own, "utf8");
  const hmac = env.GAME_SERVER_HMAC_SECRET;
  if (hmac) return createHmac("sha256", hmac).update("spoils/world-plan/v1").digest();
  // Production never plans with a known secret: the planner fails (no events) rather than publish guessable draws.
  if (env.NODE_ENV === "production") throw new Error("[world/plan] WORLD_PLAN_SECRET or GAME_SERVER_HMAC_SECRET is required in production");
  if (!warnedDev) {
    warnedDev = true;
    console.warn("[world/plan] neither WORLD_PLAN_SECRET nor GAME_SERVER_HMAC_SECRET is set: plans use a dev secret");
  }
  return Buffer.from(DEV_SECRET, "utf8");
}

/** r of one tile cycle: HMAC-SHA256(secret, `server:tile:cycle`). */
export function planSeed(server: string, tileKey: string, cycle: number, secret: Buffer = planSecret()): Buffer {
  return createHmac("sha256", secret).update(`${server}:${tileKey}:${cycle}`).digest();
}

/** The published commitment of r. */
export function seedHashOf(r: Buffer): string {
  return createHash("sha256").update(r).digest("hex");
}

// ---------------------------------------------------------------- rows → plans

type EventRow = {
  id: string;
  world_id: string;
  tile_key: string;
  tile_cycle: number;
  tier: number;
  kind: string;
  state: string;
  starts_at: Date | string;
  ends_at: Date | string;
  cap: number;
  seed_hash: string;
};

export function planOfRow(r: EventRow): WorldEventPlan | null {
  if (!isWorldEventKind(r.kind) || !DEEP_TIERS.includes(Number(r.tier) as DeepTier)) return null;
  return {
    id: String(r.id).toLowerCase(),
    worldId: r.world_id,
    tileKey: r.tile_key,
    cycle: Number(r.tile_cycle),
    tier: Number(r.tier) as DeepTier,
    kind: r.kind,
    startsAt: new Date(r.starts_at).getTime(),
    endsAt: new Date(r.ends_at).getTime(),
    cap: Number(r.cap),
    seedHash: r.seed_hash,
    state: r.state === "VOID" ? "void" : "planned",
  };
}

export interface CyclePlan {
  siteKind: SiteKind;
  /** The event plan; null = no event this cycle (or a void one). */
  plan: WorldEventPlan | null;
}

/** The plan of (world, tile, cycle): its yard set and the plan; a void plan runs nothing (idle, null). */
export async function cyclePlan(db: Q, worldId: string, tileKey: string, cycle: number): Promise<CyclePlan> {
  const r = await db.execute<EventRow>(sql`
    select id, world_id, tile_key, tile_cycle, tier, kind, state, starts_at, ends_at, cap, seed_hash
    from world_events where world_id = ${worldId} and tile_key = ${tileKey} and tile_cycle = ${cycle}`);
  const plan = r.rows[0] ? planOfRow(r.rows[0]) : null;
  if (!plan || plan.state === "void") return { siteKind: "idle", plan: null };
  return { siteKind: planSiteKind(plan.kind), plan };
}

/**
 * WorldAssignment.plans: the plans of `hostId`'s tiles (host_id or next_host_id) whose cycle has not ended — the
 * running and the next cycle; void ones too (the host cancels their ticker lines and never runs them).
 */
export async function plansForHost(db: Q, worldId: string, hostId: string, now: number): Promise<WorldEventPlan[]> {
  const r = await db.execute<EventRow>(sql`
    select e.id, e.world_id, e.tile_key, e.tile_cycle, e.tier, e.kind, e.state, e.starts_at, e.ends_at, e.cap, e.seed_hash
    from world_events e
    join world_tiles t on t.world_id = e.world_id and t.tile_key = e.tile_key
    where e.world_id = ${worldId} and (t.host_id = ${hostId} or t.next_host_id = ${hostId})
      and e.state in ('PLANNED', 'ANNOUNCED', 'ACTIVE', 'VOID')
      and e.starts_at < ${new Date(now + TILE.CYCLE_MS + RES_PLAN.LEAD_MS)}
      and e.ends_at > ${new Date(now - RES_PLAN.CRON_EVERY_MS)}
    order by e.starts_at, e.tile_key`);
  const out: WorldEventPlan[] = [];
  const layout = hexLayout();
  for (const row of r.rows) {
    const p = planOfRow(row);
    if (!p) continue;
    // A plan of a cycle already wiped is no use to the host.
    const lt = layout.byKey.get(p.tileKey);
    if (lt && tileCycleOf(lt.phase, p.cycle).wipeAt <= now) continue;
    out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- the planner's inputs

/** H: humans in active sessions on the server (SERVER.ACTIVE, the rooms' heartbeats). */
async function humansActive(db: Q, server: WorldServerRow, now: number): Promise<number> {
  return (await serverLoad(db, server, now)).active;
}

/** Gd: guilds with ≥ 2 members in raids on the server (one guild alone never grows its own events). */
async function guildsInRaids(db: Q, worldId: string): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from (
      select guild_id from raid_entries where status = 'active' and world_id = ${worldId} and guild_id is not null
      group by guild_id having count(*) >= 2
    ) g`);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * economy_params.event_density in force for planning at `now`: the value at the start of the current UTC hour (an
 * edit acts from the next planning hour, HW §9.2) — the `from` of the first edit logged in this hour, else the row.
 */
export async function eventDensityAt(db: Db | Tx, now: number): Promise<number> {
  const hourStart = new Date(Math.floor(now / HOUR) * HOUR);
  const r = await db.execute<{ from_value: unknown }>(sql`
    select from_value from economy_param_log where key = ${PARAM.EVENT_DENSITY} and at >= ${hourStart} order by at, id limit 1`);
  const logged = r.rows[0]?.from_value;
  if (r.rows.length > 0) return typeof logged === "number" && Number.isFinite(logged) ? logged : RES_PLAN.DENSITY.DEFAULT;
  return getNumberParam(db, PARAM.EVENT_DENSITY);
}

/** Resources released by `at` (economy_params.released_resources with the season start; B-1, HW §9.1). */
export async function releasedAt(db: Db | Tx, at: number): Promise<ResourceKey[]> {
  const { released } = await baseParams(db);
  return RESOURCE_KEYS.filter((k) => released[k] !== undefined && released[k]! <= at);
}

/** The released event kinds at `at` (GET /api/client-config `features.events`). */
export async function releasedEventKinds(db: Db | Tx, at: number): Promise<ResEventKind[]> {
  const res = new Set(await releasedAt(db, at));
  return RES_EVENT_KINDS.filter((k) => res.has(RES_EVENTS.KINDS[k].resource));
}

// ---------------------------------------------------------------- the minute job

export interface PlanWritten {
  id: string;
  worldId: string;
  tileKey: string;
  cycle: number;
  kind: WorldEventKind;
  startsAt: number;
}

/** The minute job of the planner. Returns the plans it wrote (the cron reports their count). */
export async function planWorldEvents(db: Db, now: number): Promise<PlanWritten[]> {
  const out: PlanWritten[] = [];
  for (const s of await worldServers(db)) {
    if (s.status === "closed") continue;
    out.push(...(await planServer(db, s, now)));
  }
  return out;
}

/** One server's minute (exported for the tests). */
export async function planServer(db: Db, server: WorldServerRow, now: number): Promise<PlanWritten[]> {
  const layout = hexLayout(server.layoutId);
  const src = await levelSource(db, server.id);
  // The tiles whose next cycle is in the planning window, earliest first (budgets fill in start order).
  const due: Array<{ key: string; tier: DeepTier; biome: (typeof layout.tiles)[number]["biome"]; name: string; cycle: number; startsAt: number; wipeAt: number }> = [];
  for (const t of layout.tiles) {
    if (t.tier === 1) continue;
    const cur = tileCycleNow(t.phase, now);
    const next = tileCycleOf(t.phase, cur.cycle + 1);
    for (const c of [cur, next]) {
      const lead = c.startsAt - now;
      if (!(lead > RES_PLAN.LATE_MS && lead <= RES_PLAN.LEAD_MS)) continue;
      const st = tileOpenState(src, t.key, now, layout);
      const open = c.cycle === cur.cycle ? !!st?.open : !!st?.nextOpen;
      if (!open) continue;
      due.push({ key: t.key, tier: t.tier as DeepTier, biome: t.biome, name: t.name, cycle: c.cycle, startsAt: c.startsAt, wipeAt: c.wipeAt });
    }
  }
  if (due.length === 0) return [];
  due.sort((a, b) => a.startsAt - b.startsAt || a.key.localeCompare(b.key));
  const h = await humansActive(db, server, now);
  const gd = await guildsInRaids(db, server.id);
  const density = await eventDensityAt(db, now);
  const secret = planSecret();
  const written: Array<PlanWritten & { tile: string; tier: DeepTier }> = [];
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`spoils/plan/${server.id}`}))`);
    const ex = await tx.execute<{ tile_key: string; tile_cycle: number; kind: string; tier: number; cap: number; starts_at: Date | string; ends_at: Date | string }>(sql`
      select tile_key, tile_cycle, kind, tier, cap, starts_at, ends_at from world_events
      where world_id = ${server.id} and state <> 'VOID' and starts_at > ${new Date(now - 26 * HOUR)}`);
    const existing: PlannedEvent[] = [];
    const planned = new Set<string>();
    for (const e of ex.rows) {
      planned.add(`${e.tile_key}#${e.tile_cycle}`);
      if (!isWorldEventKind(e.kind)) continue;
      existing.push({ tileKey: e.tile_key, kind: e.kind, tier: Number(e.tier) as DeepTier, cap: Number(e.cap), startsAt: new Date(e.starts_at).getTime(), endsAt: new Date(e.ends_at).getTime() });
    }
    const last = await tx.execute<{ kind: string; at: Date | string }>(sql`
      select kind, max(starts_at) as at from world_events where world_id = ${server.id} and state <> 'VOID' group by kind`);
    const lastByKind: Partial<Record<ResEventKind, number>> = {};
    for (const l of last.rows) if (isResEventKind(l.kind)) lastByKind[l.kind] = new Date(l.at).getTime();
    for (const t of due) {
      if (planned.has(`${t.key}#${t.cycle}`)) continue;
      const released = await releasedAt(tx, t.startsAt);
      const r = planSeed(server.id, t.key, t.cycle, secret);
      const d = decidePlan(
        { now, tile: { key: t.key, tier: t.tier, biome: t.biome, cycle: t.cycle, cycleStartsAt: t.startsAt, cycleEndsAt: t.wipeAt }, h, gd, density, released, existing, lastByKind, capMode: RES_EVENTS.CAP_MODE },
        planDrawOf(r),
      );
      if (!d.kind) continue;
      const w = planWindow(d.kind, t.startsAt, t.wipeAt);
      // The cap under the rules book's reading (RES_EVENTS.CAP_MODE): the host runs exactly this many units.
      const cap = isResEventKind(d.kind) ? eventCapUnits(d.kind, t.tier, RES_EVENTS.CAP_MODE) : 0;
      const id = randomUUID();
      const summary = { plan: { ...d.inputs, at: now, released } };
      const ins = await tx.execute<{ id: string }>(sql`
        insert into world_events (id, world_id, tile_key, tile_cycle, tier, kind, state, starts_at, ends_at, cap, seed_hash, summary)
        values (${id}::uuid, ${server.id}, ${t.key}, ${t.cycle}, ${t.tier}, ${d.kind}, 'PLANNED', ${new Date(w.startsAt)}, ${new Date(w.endsAt)},
          ${cap}, ${seedHashOf(r)}, ${JSON.stringify(summary)}::jsonb)
        on conflict (world_id, tile_key, tile_cycle) do nothing returning id`);
      if (!ins.rows[0]) continue;
      planned.add(`${t.key}#${t.cycle}`);
      existing.push({ tileKey: t.key, kind: d.kind, tier: t.tier, cap, startsAt: w.startsAt, endsAt: w.endsAt });
      if (isResEventKind(d.kind)) lastByKind[d.kind] = w.startsAt;
      written.push({ id, worldId: server.id, tileKey: t.key, cycle: t.cycle, kind: d.kind, startsAt: w.startsAt, tile: t.name, tier: t.tier });
    }
  });
  // The feed after the commit (postFeed runs its own transactions): resource events only, the boss shows on the map.
  for (const p of written) {
    if (!isResEventKind(p.kind)) continue;
    const name = RES_EVENTS.KINDS[p.kind].name;
    await postFeedSafe(db, {
      kind: "event_announced",
      world: p.worldId,
      fields: { event: name.charAt(0) + name.slice(1).toLowerCase(), tile: p.tile, tier: tierName(p.tier), time: fmtCountdown(p.startsAt - now) },
    }, now);
  }
  return written.map(({ tile: _t, tier: _r, ...p }) => p);
}

// ---------------------------------------------------------------- HW §9.12 «Планировщик лежит»

/** The empty-queue alert goes out in the hour's first RES_PLAN.QUEUE_ALERT.EVERY_MS only (one resource-score run an hour). */
export function queueAlertDue(now: number): boolean {
  return ((now % HOUR) + HOUR) % HOUR < RES_PLAN.QUEUE_ALERT.EVERY_MS;
}

/**
 * The empty-queue alert (RES_PLAN.QUEUE_ALERT): a server in prime time (≥ MIN_H humans in active sessions) with open
 * T2–T4 tiles and no plan of any kind written for QUIET_MS — the planner is down or stuck (nothing breaks: no events).
 * Called by the resource-score job every 5 min; it alerts only in the hour's first EVERY_MS, so once an hour at most.
 * Returns the servers it found quiet (alerted or not).
 */
export async function planQueueAlerts(db: Db, now: number, alert: (text: string) => Promise<void> = sendAlert, due: (now: number) => boolean = queueAlertDue): Promise<string[]> {
  const q = RES_PLAN.QUEUE_ALERT;
  const quiet: string[] = [];
  for (const s of await worldServers(db)) {
    if (s.status === "closed") continue;
    const layout = hexLayout(s.layoutId);
    const src = await levelSource(db, s.id);
    if (!layout.tiles.some((t) => t.tier !== 1 && tileOpenState(src, t.key, now, layout)?.open)) continue;
    const h = await humansActive(db, s, now);
    if (h < q.MIN_H) continue;
    const r = await db.execute<{ at: Date | string | null }>(sql`select max(created_at) as at from world_events where world_id = ${s.id}`);
    const last = r.rows[0]?.at ? new Date(r.rows[0].at).getTime() : null;
    if (last !== null && now - last < q.QUIET_MS) continue;
    quiet.push(s.id);
    if (due(now)) {
      const since = last === null ? "ever" : `${Math.round((now - last) / 60_000)} min`;
      await alert(`[SPOILS] world events: no plan on ${s.id} for ${since} with ${h} raiders on it (prime time) — is cron world-event-plan running? (HW §9.12)`);
    }
  }
  return quiet;
}

/** The plan's r for the reveal (after DONE), recomputed from the secret: the row keeps it in `seed` once revealed. */
export function revealSeed(worldId: string, tileKey: string, cycle: number): string {
  return planSeed(worldId, tileKey, cycle).toString("hex");
}
