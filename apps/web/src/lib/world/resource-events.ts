/**
 * The resource book on the web (HW §9.9; WP-10): every unit of every resource event is one resource_units row,
 * (event_id, seq), and every move of it is a guarded UPDATE inside the transaction that settles the move:
 *
 *   mint      POST /api/world/resource-mint (a round, a crate, a terminal…): upsert in_raid, match_id = the room;
 *   hop       the commit of A → B (lib/inventory/hop.ts): match_id A → B where in_raid ∧ match_id = A; a unit without a
 *             row (its mint post still buffered by the host, HW §9.12) is inserted with match_id = B when its seq ≤ cap
 *             and the event is this server's; a conflict drops the seq (`hop_dropped`) and alerts (severity 3);
 *   extract   applyExit: in_raid → in_stash where match_id = the report's room; owner = extracted_by = the extractor,
 *             extracted_guild_id = the session's guild while the extractor is still in it (else null); the stack's
 *             provenance (acq chain, ground, the corpse_kill) is written with it (P-4 p. 1–2, P-5);
 *   death     the units that broke → destroyed `break`; the rest stay in the body (in_raid, the room);
 *   end       applyEnd: every in_raid unit of the room → destroyed (`expire` the ones the room says expired, else `mia`);
 *   crash     void-orphans (voidRaidTx): every in_raid unit of the room → `void`, its event → VOID.
 * Donations (lib/guild/donate.ts) take in_stash units → donated; the guild storage would set clean = false forever.
 * Every move is journaled next to its UPDATE (resource_unit_events, ./resource-journal.ts: HW §9.11 «каждая seq: выдача,
 * match_id, цепочка acq, судьба»). Event invariant (lib/admin/invariants/resources.ts): Σ states = count(*) ≤ cap.
 *
 * DONE (POST /api/world/event-summary): the room's EventLedger lands here — world_events.state DONE with its end
 * state, the participants (one row per side) with `contested` decided by W (contestedFor over the hits of the summary
 * and the qualified rivals, GS P-4 p. 5), r revealed, the feed's `event_done` line, the donation points waiting
 * for this DONE are written (lib/season/resource-score.ts) and the event rules A-3, A-4, A-5, A-15 run
 * (lib/integrity/event-done.ts).
 */
import { sql } from "drizzle-orm";
import {
  RES_EVENTS,
  RES_PLAN,
  SEASON_RULES,
  contestDamage,
  hexLayout,
  isResEventKind,
  resDefId,
  resourceOfDef,
  resourceW,
  unitsWord,
  type ContestGuild,
  type ContestHit,
  type EventSummaryRequest,
  type EventSummaryResponse,
  type PlayerExitReport,
  type ResStack,
  type ResStateReport,
  type ResourceKey,
  type ResourceMintRequest,
  type ResourceMintResponse,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { sendAlert } from "../integrity/alert";
import { postFeedSafe } from "./feed-post";
import { revealSeed } from "./event-planner";
import { stashResources } from "./resource-stash";
import { journalUnits, unitKeys } from "./resource-journal";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const intArr = (xs: readonly number[]) => `{${xs.map((x) => Math.trunc(x)).join(",")}}`;
const txtArr = (xs: readonly string[]) => `{${xs.map((x) => `"${x.replace(/["\\]/g, "")}"`).join(",")}}`;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuidOrNull = (v: string | null | undefined): string | null => (v && uuidRe.test(v) ? v.toLowerCase() : null);

interface EventHead {
  id: string;
  worldId: string;
  kind: string;
  tier: number;
  tileKey: string;
  tileCycle: number;
  state: string;
  cap: number;
  matchId: string | null;
  startsAt: number;
  endsAt: number;
}

async function eventHead(q: Q, id: string, lock = false): Promise<EventHead | null> {
  if (!uuidRe.test(id)) return null;
  const r = await q.execute<Record<string, unknown>>(lock
    ? sql`select id, world_id, kind, tier, tile_key, tile_cycle, state, cap, match_id, starts_at, ends_at from world_events where id = ${id}::uuid for update`
    : sql`select id, world_id, kind, tier, tile_key, tile_cycle, state, cap, match_id, starts_at, ends_at from world_events where id = ${id}::uuid`);
  const x = r.rows[0];
  if (!x) return null;
  return {
    id: String(x.id).toLowerCase(),
    worldId: String(x.world_id),
    kind: String(x.kind),
    tier: Number(x.tier),
    tileKey: String(x.tile_key),
    tileCycle: Number(x.tile_cycle),
    state: String(x.state),
    cap: Number(x.cap),
    matchId: x.match_id ? String(x.match_id).toLowerCase() : null,
    startsAt: new Date(x.starts_at as string).getTime(),
    endsAt: new Date(x.ends_at as string).getTime(),
  };
}

/** The resource (def, w) an event's units are. */
function eventResource(kind: string): { def: string; w: number; resource: ResourceKey } | null {
  if (!isResEventKind(kind)) return null;
  const resource = RES_EVENTS.KINDS[kind].resource;
  return { def: resDefId(resource), w: resourceW(resource), resource };
}

/** The world of a room (raids.world_id). */
async function roomWorld(q: Q, matchId: string): Promise<string | null> {
  if (!uuidRe.test(matchId)) return null;
  const r = await q.execute<{ world_id: string | null }>(sql`select world_id from raids where match_id = ${matchId}::uuid`);
  return r.rows[0]?.world_id ?? null;
}

// ---------------------------------------------------------------- mint

/**
 * The room of a mint, its key locked (FOR KEY SHARE: applyEnd and the crash void take the raids row FOR UPDATE, so a
 * mint and the room's end never interleave — whichever comes second sees the other's rows). null — no such room.
 */
async function lockMintRoom(q: Q, matchId: string): Promise<{ worldId: string | null; status: string } | null> {
  if (!uuidRe.test(matchId)) return null;
  const r = await q.execute<{ world_id: string | null; status: string }>(sql`select world_id, status from raids where match_id = ${matchId}::uuid for key share`);
  const x = r.rows[0];
  return x ? { worldId: x.world_id ?? null, status: String(x.status) } : null;
}

/**
 * POST /api/world/resource-mint: the units a room granted, each by seq (idempotent: a repeat writes nothing). The event
 * must be this room's world's, not void, and the seq ≤ cap; the event takes the room as its match and leaves PLANNED.
 * A mint that lands after its room ended (the host's mint lane and its end report travel separately, HW §9.12: W was
 * away, the end report won the race) writes its units as the room's end would have left them — destroyed `mia` (a
 * settled room) or `void` (a crashed one) — never in_raid in a room that no longer runs. Units the hop or the exit
 * already carried out have their rows and are not touched (on conflict do nothing).
 */
export async function mintResources(db: Db, req: ResourceMintRequest, now: number = Date.now()): Promise<ResourceMintResponse> {
  return db.transaction(async (tx) => {
    // The room's lock first, then the event's (applyEnd / voidRaidTx: the room, then its events — one order, no deadlock).
    const roomRow = await lockMintRoom(tx, req.matchId);
    const ev = await eventHead(tx, req.eventId, true);
    const world = roomRow?.worldId ?? null;
    const res = ev ? eventResource(ev.kind) : null;
    if (!ev || !res || !world || world !== ev.worldId || ev.state === "VOID") return { status: "unknown_event", written: 0 };
    if (ev.matchId && ev.matchId !== req.matchId.toLowerCase()) return { status: "unknown_event", written: 0 };
    let written = 0;
    const byUser = new Map<string, number[]>();
    for (const u of req.units) {
      if (!(u.seq >= 1 && u.seq <= ev.cap) || !uuidRe.test(u.userId)) continue;
      const ins = await tx.execute(sql`
        insert into resource_units (event_id, seq, world_id, def, w, state, match_id, minted_to, mint_guild, mint_entry, minted_at)
        values (${ev.id}::uuid, ${u.seq}, ${ev.worldId}, ${res.def}, ${res.w}, 'in_raid', ${req.matchId}::uuid, ${u.userId}::uuid,
          ${uuidOrNull(u.guildId)}::uuid, ${uuidOrNull(u.entryId)}::uuid, ${new Date(now)})
        on conflict (event_id, seq) do nothing`);
      if ((ins.rowCount ?? 0) > 0) {
        written++;
        (byUser.get(u.userId) ?? byUser.set(u.userId, []).get(u.userId)!).push(u.seq);
      }
    }
    // The journal: one statement per recipient of this post (a round grants to a handful of holders).
    for (const [userId, seqs] of byUser) {
      await journalUnits(tx, seqs.map((seq) => ({ eventId: ev.id, seq })), { reason: "mint", from: null, to: "in_raid", userId, matchId: req.matchId, ref: req.matchId.toLowerCase() }, new Date(now));
    }
    if (roomRow && roomRow.status !== "running" && written > 0) {
      // The room is over: these units stayed in it to its end (anything carried out has its row already).
      const seqs = [...byUser.values()].flat();
      const crash = roomRow.status === "voided";
      const up = await tx.execute<{ event_id: string; seq: number }>(sql`
        update resource_units set state = ${crash ? "void" : "destroyed"}, end_reason = ${crash ? "void" : "mia"}, match_id = null, updated_at = ${new Date(now)}
        where event_id = ${ev.id}::uuid and seq = any(${intArr(seqs)}::int[]) and state = 'in_raid' and match_id = ${req.matchId}::uuid
        returning event_id::text as event_id, seq`);
      await journalUnits(tx, unitKeys(up.rows), { reason: crash ? "void" : "mia", from: "in_raid", to: crash ? "void" : "destroyed", matchId: req.matchId, ref: req.matchId.toLowerCase() }, new Date(now));
    }
    await tx.execute(sql`
      update world_events set match_id = coalesce(match_id, ${req.matchId}::uuid),
        state = case when state in ('PLANNED', 'ANNOUNCED') then 'ACTIVE' else state end
      where id = ${ev.id}::uuid`);
    // An event already DONE keeps minted = its book's rows (HW §9.9, the nightly resource_event_equation).
    if (ev.state === "DONE" && written > 0) await tx.execute(sql`update world_events set ${MINTED_FROM_BOOK} where id = ${ev.id}::uuid`);
    return { status: "ok", written };
  });
}

/**
 * Units of a stack that have no row yet (their mint is still on its way, HW §9.12): inserted as `state` in `matchId`
 * when the seq ≤ cap and the event is this world's. Returns the seqs it wrote.
 */
async function insertMissing(tx: Tx, s: ResStack, worldId: string, set: { state: "in_raid" | "in_stash"; matchId: string | null; ref?: string }, now: Date): Promise<number[]> {
  const ev = await eventHead(tx, s.ev);
  const res = ev ? eventResource(ev.kind) : null;
  if (!ev || !res || ev.worldId !== worldId || ev.state === "VOID" || res.def !== s.def || !uuidRe.test(s.mu)) return [];
  const out: number[] = [];
  for (const q of s.seqs) {
    if (!(q >= 1 && q <= ev.cap)) continue;
    const ins = await tx.execute(sql`
      insert into resource_units (event_id, seq, world_id, def, w, state, match_id, minted_to, mint_guild, minted_at)
      values (${ev.id}::uuid, ${q}, ${worldId}, ${res.def}, ${res.w}, ${set.state}, ${set.matchId}::uuid, ${s.mu}::uuid,
        ${uuidOrNull(s.mg)}::uuid, ${now})
      on conflict (event_id, seq) do nothing`);
    if ((ins.rowCount ?? 0) > 0) out.push(q);
  }
  await journalUnits(tx, out.map((q) => ({ eventId: ev.id, seq: q })), { reason: "mint_late", from: null, to: set.state, userId: s.mu, matchId: set.matchId, ref: (set.ref ?? set.matchId ?? "stash").toLowerCase() }, now);
  // A unit whose mint post was dropped (older than the host's buffer) reaches the book after the event's DONE: minted
  // follows the book (HW §9.9 «minted = count(*)», the nightly resource_event_equation).
  if (out.length > 0 && ev.state === "DONE") await tx.execute(sql`update world_events set ${MINTED_FROM_BOOK} where id = ${ev.id}::uuid`);
  return out;
}

// ---------------------------------------------------------------- hop A → B

/**
 * The commit of a hop (lib/inventory/hop.ts, inside its transaction): every unit of the snapshot moves A → B. Returns
 * the units moved and the seqs dropped (a conflict: the unit is not in A — a duplicated seq, alert severity 3).
 */
export async function hopResources(tx: Tx, a: { fromMatch: string; toMatch: string; worldId: string; hopId: string }, res: readonly ResStack[], now: Date): Promise<{ moved: number; dropped: Array<{ ev: string; seq: number }> }> {
  let moved = 0;
  const dropped: Array<{ ev: string; seq: number }> = [];
  for (const s of res) {
    if (!uuidRe.test(s.ev) || s.seqs.length === 0) continue;
    const up = await tx.execute<{ seq: number }>(sql`
      update resource_units set match_id = ${a.toMatch}::uuid, updated_at = ${now}
      where event_id = ${s.ev}::uuid and seq = any(${intArr(s.seqs)}::int[]) and state = 'in_raid' and match_id = ${a.fromMatch}::uuid
      returning seq`);
    const done = new Set(up.rows.map((r) => Number(r.seq)));
    await journalUnits(tx, [...done].map((q) => ({ eventId: s.ev, seq: q })), { reason: "hop", from: "in_raid", to: "in_raid", userId: s.mu, matchId: a.toMatch, ref: a.hopId }, now);
    const rest = s.seqs.filter((q) => !done.has(q));
    // A unit the hop writes (its mint still buffered) journals under the hop too: the hop check reads both by the hop id.
    const ins = rest.length ? await insertMissing(tx, { ...s, seqs: rest }, a.worldId, { state: "in_raid", matchId: a.toMatch, ref: a.hopId }, now) : [];
    moved += done.size + ins.length;
    for (const q of rest) if (!ins.includes(q)) dropped.push({ ev: s.ev, seq: q });
  }
  if (dropped.length) {
    void sendAlert(`resources: hop ${a.hopId} dropped ${dropped.length} unit(s) that were not in room ${a.fromMatch} (hop_dropped, severity 3): ${dropped.slice(0, 8).map((d) => `${d.ev}:${d.seq}`).join(", ")}`);
  }
  return { moved, dropped };
}

// ---------------------------------------------------------------- exit, death, end, crash

/**
 * The extractor's guild for P-4 p. 3: the session's guild (raid_entries.guild_id) while the extractor is still in that
 * membership (joined it at or before the entry), else null.
 */
export async function extractGuildOf(q: Q, entryId: string, userId: string): Promise<string | null> {
  if (!uuidRe.test(entryId) || !uuidRe.test(userId)) return null;
  const r = await q.execute<{ guild_id: string | null }>(sql`
    select e.guild_id::text as guild_id from raid_entries e
    join guild_members m on m.user_id = e.user_id and m.guild_id = e.guild_id and m.joined_at <= e.created_at
    join guilds g on g.id = e.guild_id and g.disbanded_at is null
    where e.entry_id = ${entryId}::uuid and e.user_id = ${userId}::uuid`);
  return r.rows[0]?.guild_id ? String(r.rows[0].guild_id).toLowerCase() : null;
}

/**
 * WorldAssignment.guildLeft (HW §9.4 «Вышел из гильдии посреди сессии — до конца сессии одиночка»): the active sessions of
 * the world whose player is no longer in the session's guild (left, kicked, the guild disbanded). The host makes each a
 * solo side for good (game-server world/event-runner.ts makeSolo: a rejoin later does not undo it); W's extractGuildOf
 * gives such an extract no guild even after a rejoin (a new membership, P-4 p. 3). Bounded: the host ignores entries it
 * does not hold.
 */
export async function guildLeftEntries(q: Q, worldId: string, limit = 500): Promise<string[]> {
  const r = await q.execute<{ entry_id: string }>(sql`
    select e.entry_id::text as entry_id from raid_entries e
    where e.status = 'active' and e.world_id = ${worldId} and e.guild_id is not null
      and not exists (
        select 1 from guild_members m join guilds g on g.id = m.guild_id and g.disbanded_at is null
        where m.user_id = e.user_id and m.guild_id = e.guild_id)
    order by e.created_at limit ${Math.max(1, Math.floor(limit))}`);
  return r.rows.map((x) => x.entry_id.toLowerCase());
}

/**
 * applyExit of an extract: the report's stacks in_raid → in_stash (match_id = the report's room). Returns the units
 * stashed by def and the seqs refused (not in this room: a duplicated or foreign seq — dropped, alert).
 */
export async function extractResources(
  tx: Tx,
  report: Pick<PlayerExitReport, "matchId" | "userId" | "entryId" | "resources">,
  now: Date,
): Promise<{ stashed: Record<string, number>; refused: number }> {
  const stashed: Record<string, number> = {};
  let refused = 0;
  const stacks = report.resources ?? [];
  if (stacks.length === 0) return { stashed, refused };
  const worldId = await roomWorld(tx, report.matchId);
  const guild = report.entryId ? await extractGuildOf(tx, report.entryId, report.userId) : null;
  for (const s of stacks) {
    if (!uuidRe.test(s.ev) || s.seqs.length === 0 || !resourceOfDef(s.def)) continue;
    const acq = s.acq.length ? s.acq : ["mint"];
    const set = sql`state = 'in_stash', match_id = null, owner = ${report.userId}::uuid, extracted_by = ${report.userId}::uuid,
      extracted_guild_id = ${guild}::uuid, extracted_entry = ${uuidOrNull(report.entryId)}::uuid, extracted_at = ${now},
      acq = ${txtArr(acq)}::text[], ground = ${!!s.ground}, tk = ${uuidOrNull(s.tk)}::uuid, tv = ${uuidOrNull(s.tv)}::uuid,
      tg = ${uuidOrNull(s.tg ?? null)}::uuid, kid = ${s.kid ?? null}, updated_at = ${now}`;
    const up = await tx.execute<{ seq: number }>(sql`
      update resource_units set ${set}
      where event_id = ${s.ev}::uuid and seq = any(${intArr(s.seqs)}::int[]) and state = 'in_raid' and match_id = ${report.matchId}::uuid
      returning seq`);
    const done = new Set(up.rows.map((r) => Number(r.seq)));
    let n = done.size;
    const move = { reason: "extract", from: "in_raid", to: "in_stash", userId: report.userId, matchId: report.matchId, ref: (uuidOrNull(report.entryId) ?? report.matchId).toLowerCase(), acq } as const;
    await journalUnits(tx, [...done].map((q) => ({ eventId: s.ev, seq: q })), move, now);
    const rest = s.seqs.filter((q) => !done.has(q));
    if (rest.length && worldId) {
      // The mint post never landed (the host buffered it, HW §9.12): the row is written here, already stashed.
      const ins = await insertMissing(tx, { ...s, seqs: rest }, worldId, { state: "in_raid", matchId: report.matchId }, now);
      if (ins.length) {
        const up2 = await tx.execute<{ seq: number }>(sql`
          update resource_units set ${set}
          where event_id = ${s.ev}::uuid and seq = any(${intArr(ins)}::int[]) and state = 'in_raid' and match_id = ${report.matchId}::uuid
          returning seq`);
        n += up2.rows.length;
        await journalUnits(tx, up2.rows.map((r) => ({ eventId: s.ev, seq: Number(r.seq) })), move, now);
      }
      refused += rest.length - ins.length;
    } else refused += rest.length;
    if (n > 0) stashed[s.def] = (stashed[s.def] ?? 0) + n;
  }
  if (refused > 0) void sendAlert(`resources: exit of ${report.userId} in ${report.matchId} refused ${refused} unit(s) not in that room (duplicate seq, severity 3)`);
  return { stashed, refused };
}

/** Death: the units that broke → destroyed `break` (the rest stay in the body, in the room). */
export async function breakResources(tx: Tx, matchId: string, broken: ReadonlyArray<{ ev: string; seqs: number[] }>, now: Date): Promise<number> {
  let n = 0;
  for (const b of broken) {
    if (!uuidRe.test(b.ev) || b.seqs.length === 0) continue;
    const up = await tx.execute<{ event_id: string; seq: number }>(sql`
      update resource_units set state = 'destroyed', end_reason = 'break', match_id = null, updated_at = ${now}
      where event_id = ${b.ev}::uuid and seq = any(${intArr(b.seqs)}::int[]) and state = 'in_raid' and match_id = ${matchId}::uuid
      returning event_id::text as event_id, seq`);
    n += up.rows.length;
    await journalUnits(tx, unitKeys(up.rows), { reason: "break", from: "in_raid", to: "destroyed", matchId, ref: matchId.toLowerCase() }, now);
  }
  return n;
}

/** applyEnd: every unit still in the room → destroyed (`expire` for those the room says expired, else `mia`). */
export async function endRoomResources(tx: Tx, matchId: string, expired: ReadonlyArray<{ ev: string; seqs: number[] }>, now: Date): Promise<{ expired: number; mia: number }> {
  let ex = 0;
  for (const e of expired) {
    if (!uuidRe.test(e.ev) || e.seqs.length === 0) continue;
    const up = await tx.execute<{ event_id: string; seq: number }>(sql`
      update resource_units set state = 'destroyed', end_reason = 'expire', match_id = null, updated_at = ${now}
      where event_id = ${e.ev}::uuid and seq = any(${intArr(e.seqs)}::int[]) and state = 'in_raid' and match_id = ${matchId}::uuid
      returning event_id::text as event_id, seq`);
    ex += up.rows.length;
    await journalUnits(tx, unitKeys(up.rows), { reason: "expire", from: "in_raid", to: "destroyed", matchId, ref: matchId.toLowerCase() }, now);
  }
  const mia = await tx.execute<{ event_id: string; seq: number }>(sql`
    update resource_units set state = 'destroyed', end_reason = 'mia', match_id = null, updated_at = ${now}
    where state = 'in_raid' and match_id = ${matchId}::uuid
    returning event_id::text as event_id, seq`);
  await journalUnits(tx, unitKeys(mia.rows), { reason: "mia", from: "in_raid", to: "destroyed", matchId, ref: matchId.toLowerCase() }, now);
  // The room's plan that never started (the room ended first, no unit minted): VOID now, not at the sweep.
  const never = await tx.execute<VoidedRow>(sql`
    update world_events set state = 'VOID', end_state = 'never_ran', done_at = ${now}
    where match_id = ${matchId}::uuid and state in ('PLANNED', 'ANNOUNCED')
      and not exists (select 1 from resource_units u where u.event_id = world_events.id)
    returning ${VOIDED_COLS}`);
  await revealVoided(tx, never.rows);
  return { expired: ex, mia: mia.rows.length };
}

/**
 * The events W gives up on (WP-10; the resource-score cron, every 5 min): not DONE / VOID RES_PLAN.STUCK_AFTER_MS
 * after their end — a room that never opened (no match), a plan that never ran, a summary lost past the host's buffer —
 * become VOID (`never_ran` / `no_summary`) and reveal their seed; their donated units then score as uncontested. Also
 * reveals the seed of a VOID event whose end has passed (a crashed room's). Returns the events voided.
 */
export async function sweepStuckEvents(db: Db, now: number, limit = 200): Promise<number> {
  const r = await db.execute<{ id: string; world_id: string; tile_key: string; tile_cycle: number; state: string }>(sql`
    select id::text as id, world_id, tile_key, tile_cycle, state from world_events
    where ends_at < ${new Date(now - RES_PLAN.STUCK_AFTER_MS)} and (state not in ('DONE', 'VOID') or (state = 'VOID' and seed is null))
    order by ends_at limit ${Math.max(1, Math.floor(limit))}`);
  let voided = 0;
  for (const e of r.rows) {
    const seed = revealSeed(e.world_id, e.tile_key, Number(e.tile_cycle));
    if (e.state === "VOID") {
      await db.execute(sql`update world_events set seed = ${seed} where id = ${e.id}::uuid and seed is null`);
      continue;
    }
    const why = e.state === "PLANNED" || e.state === "ANNOUNCED" ? "never_ran" : "no_summary";
    const up = await db.execute(sql`
      update world_events set state = 'VOID', end_state = ${why}, seed = ${seed}, done_at = ${new Date(now)}, ${MINTED_FROM_BOOK}
      where id = ${e.id}::uuid and state not in ('DONE', 'VOID')`);
    voided += up.rowCount ?? 0;
  }
  return voided;
}

/** world_events.minted of an event that ends VOID: the book's count (HW §9.9: minted = count(*) of its units), ≤ cap. */
const MINTED_FROM_BOOK = sql`minted = least(cap, (select count(*)::int from resource_units u where u.event_id = world_events.id))`;

/** What an UPDATE that voids events returns, to reveal their r (revealVoided). */
type VoidedRow = { id: string; world_id: string; tile_key: string; tile_cycle: number };
const VOIDED_COLS = sql`id::text as id, world_id, tile_key, tile_cycle`;

/**
 * HW §9.12–§9.13: r is revealed after DONE or VOID. Every path that voids an event (a room crash, a plan the room skipped,
 * a plan that never ran before its room ended) writes r at once, as DONE does; the sweep still reveals any VOID left
 * without it (an older row).
 */
async function revealVoided(q: Q, rows: readonly VoidedRow[]): Promise<void> {
  for (const e of rows) {
    await q.execute(sql`update world_events set seed = ${revealSeed(e.world_id, e.tile_key, Number(e.tile_cycle))} where id = ${e.id}::uuid and seed is null`);
  }
}

/** A room that crashed (void-orphans): its units → void; its event → VOID (units in other rooms and stashes stay). */
export async function voidRoomResources(tx: Tx, matchId: string, now: Date): Promise<{ units: number; events: number }> {
  const u = await tx.execute<{ event_id: string; seq: number }>(sql`
    update resource_units set state = 'void', end_reason = 'void', match_id = null, updated_at = ${now}
    where state = 'in_raid' and match_id = ${matchId}::uuid
    returning event_id::text as event_id, seq`);
  await journalUnits(tx, unitKeys(u.rows), { reason: "void", from: "in_raid", to: "void", matchId, ref: matchId.toLowerCase() }, now);
  const e = await tx.execute<VoidedRow>(sql`
    update world_events set state = 'VOID', end_state = 'crash', done_at = ${now}, ${MINTED_FROM_BOOK}
    where match_id = ${matchId}::uuid and state not in ('DONE', 'VOID')
    returning ${VOIDED_COLS}`);
  await revealVoided(tx, e.rows);
  return { units: u.rows.length, events: e.rows.length };
}

/** Units of a session voided in room `matchId` (a corrupt hop, HW §7.6 step 8) → void. */
export async function voidUnits(tx: Tx, matchId: string, res: ReadonlyArray<{ ev: string; seqs: number[] }>, now: Date): Promise<number> {
  let n = 0;
  for (const r of res) {
    if (!uuidRe.test(r.ev) || r.seqs.length === 0) continue;
    const up = await tx.execute<{ event_id: string; seq: number }>(sql`
      update resource_units set state = 'void', end_reason = 'void', match_id = null, updated_at = ${now}
      where event_id = ${r.ev}::uuid and seq = any(${intArr(r.seqs)}::int[]) and state = 'in_raid' and match_id = ${matchId}::uuid
      returning event_id::text as event_id, seq`);
    n += up.rows.length;
    await journalUnits(tx, unitKeys(up.rows), { reason: "void", from: "in_raid", to: "void", matchId, ref: matchId.toLowerCase() }, now);
  }
  return n;
}

// ---------------------------------------------------------------- the room's state reports

/** POST /api/world/event (res_state): `skipped` voids the plan (nothing shows on the map); `active` marks the room's start. */
export async function eventState(db: Db, r: ResStateReport, now: number = Date.now()): Promise<{ status: "ok" | "unknown_event" }> {
  const ev = await eventHead(db, r.eventId);
  const world = await roomWorld(db, r.matchId);
  if (!ev || !world || world !== ev.worldId) return { status: "unknown_event" };
  // Only the event's own room speaks for it (as the mint and the summary): another room of the world never voids it.
  if (ev.matchId && ev.matchId !== r.matchId.toLowerCase()) return { status: "unknown_event" };
  if (r.state === "skipped") {
    const v = await db.execute<VoidedRow>(sql`
      update world_events set state = 'VOID', end_state = 'skipped', done_at = ${new Date(now)}
      where id = ${ev.id}::uuid and state in ('PLANNED', 'ANNOUNCED')
      returning ${VOIDED_COLS}`);
    await revealVoided(db, v.rows);
  } else {
    await db.execute(sql`
      update world_events set match_id = coalesce(match_id, ${r.matchId}::uuid), state = 'ACTIVE'
      where id = ${ev.id}::uuid and state in ('PLANNED', 'ANNOUNCED')`);
  }
  return { status: "ok" };
}

// ---------------------------------------------------------------- DONE

/** The guilds of the event as P-4 p. 5 rival candidates: age, members of level ≥ 5, strong account links to others. */
export async function contestGuilds(q: Q, guildIds: readonly string[], at: number): Promise<ContestGuild[]> {
  const ids = guildIds.filter((g) => uuidRe.test(g));
  if (ids.length === 0) return [];
  const list = sql.join(ids.map((g) => sql`${g}::uuid`), sql`, `);
  const g = await q.execute<{ id: string; created_at: Date | string; n: number }>(sql`
    select g.id::text as id, g.created_at,
      (select count(*)::int from guild_members m join users u on u.id = m.user_id
        where m.guild_id = g.id and u.level >= ${SEASON_RULES.CONTEST_RIVAL.MEMBER_MIN_LEVEL}) as n
    from guilds g where g.id in (${list})`);
  const links = await q.execute<{ a: string; b: string }>(sql`
    select distinct ma.guild_id::text as a, mb.guild_id::text as b
    from account_links l
    join guild_members ma on ma.user_id = l.user_lo
    join guild_members mb on mb.user_id = l.user_hi
    where l.linked and ma.guild_id <> mb.guild_id and (ma.guild_id in (${list}) or mb.guild_id in (${list}))`);
  const linked = new Map<string, Set<string>>();
  for (const l of links.rows) {
    const a = l.a.toLowerCase();
    const b = l.b.toLowerCase();
    (linked.get(a) ?? linked.set(a, new Set()).get(a)!).add(b);
    (linked.get(b) ?? linked.set(b, new Set()).get(b)!).add(a);
  }
  return g.rows.map((x) => {
    const id = x.id.toLowerCase();
    return { guildId: id, ageMs: at - new Date(x.created_at).getTime(), membersAtLevel: Number(x.n), linkedGuilds: [...(linked.get(id) ?? [])] };
  });
}

/** A side key that is a guild id (sides are guild ids by session snapshot; `u:` / `p:` keys are not guilds). */
const guildOfSide = (side: string, guildId: string | null): string | null => uuidOrNull(guildId) ?? uuidOrNull(side);

/**
 * POST /api/world/event-summary (HW §9.11): the room's EventLedger at DONE. The event (not void, of this room's world)
 * becomes DONE with its end state and its minted count (the book's count — the ledger's own number is only a hint), r
 * is revealed, one participant row per side with `contested` (P-4 p. 5), then the feed and the donation points that
 * waited for this DONE. A repeat answers `already`.
 */
export async function finishEvent(db: Db, req: EventSummaryRequest, now: number = Date.now()): Promise<EventSummaryResponse> {
  const out = await db.transaction(async (tx) => {
    const ev = await eventHead(tx, req.eventId, true);
    const world = await roomWorld(tx, req.matchId);
    if (!ev || !world || world !== ev.worldId) return { status: "unknown_event" as const };
    if (ev.state === "DONE" || ev.state === "VOID") return { status: "already" as const };
    if (ev.matchId && ev.matchId !== req.matchId.toLowerCase()) return { status: "unknown_event" as const };
    const minted = await tx.execute<{ n: number }>(sql`select count(*)::int as n from resource_units where event_id = ${ev.id}::uuid`);
    const n = Math.min(ev.cap, Number(minted.rows[0]?.n ?? 0));
    const sides = req.sides.slice(0, 256);
    const guildIds = [...new Set(sides.map((s) => guildOfSide(s.side, s.guildId)).filter((g): g is string => !!g))];
    const rivals = await contestGuilds(tx, guildIds, now);
    const hits: ContestHit[] = req.hits.map((h) => ({ from: h.from, to: h.to, dmg: h.dmg, fromCanContest: h.fromCanContest }));
    let anyContested = false;
    for (const s of sides) {
      const g = guildOfSide(s.side, s.guildId);
      // contestDamage reads the side keys of the hits: a guild side's key is its guild id (HW §9.4).
      const cd = g ? contestDamage(g, hits, rivals) : 0;
      if (g !== null && cd >= SEASON_RULES.CONTEST_DMG) anyContested = true;
      const dealt = hits.filter((h) => h.from === s.side && h.to !== s.side && h.fromCanContest).reduce((a, h) => a + h.dmg, 0);
      const taken = hits.filter((h) => h.to === s.side && h.from !== s.side && h.fromCanContest).reduce((a, h) => a + h.dmg, 0);
      await tx.execute(sql`
        insert into world_event_participants (event_id, side, guild_id, units, holders, dmg_dealt, dmg_taken, contest_dmg, contested, quota_at_ms, first_unit_at_ms, last_in_zone_at_ms)
        values (${ev.id}::uuid, ${s.side.slice(0, 80)}, ${g}::uuid, ${Math.max(0, Math.trunc(s.units))}, ${s.holders.length},
          ${Math.round(dealt)}, ${Math.round(taken)}, ${Math.round(cd)}, ${g !== null && cd >= SEASON_RULES.CONTEST_DMG},
          ${s.quotaAtMs}, ${s.firstUnitAtMs}, ${s.lastInZoneAtMs})
        on conflict (event_id, side) do nothing`);
    }
    const ledger = { ...req, rounds: req.rounds.slice(0, 200), pairs: req.pairs.slice(0, 200), hits: req.hits.slice(0, 500) };
    await tx.execute(sql`
      update world_events set state = 'DONE', end_state = ${req.end}, minted = ${n}, contested = ${anyContested}, match_id = coalesce(match_id, ${req.matchId}::uuid),
        seed = ${revealSeed(ev.worldId, ev.tileKey, ev.tileCycle)}, done_at = ${new Date(now)},
        summary = summary || ${JSON.stringify({ ledger })}::jsonb
      where id = ${ev.id}::uuid`);
    const top = [...sides].filter((s) => guildOfSide(s.side, s.guildId)).sort((a, b) => b.units - a.units)[0];
    return { status: "done" as const, ev, top };
  });
  if (out.status !== "done") return { status: out.status };
  // The feed (after the commit): the guild that took the most units, if any took some.
  const { ev, top } = out;
  if (top && top.units > 0 && isResEventKind(ev.kind)) {
    const g = guildOfSide(top.side, top.guildId)!;
    const t = await db.execute<{ tag: string }>(sql`select tag from guilds where id = ${g}::uuid`);
    const tag = t.rows[0]?.tag ?? null;
    const name = hexLayout().byKey.get(ev.tileKey)?.name ?? ev.tileKey;
    if (tag) await postFeedSafe(db, { kind: "event_done", world: ev.worldId, guildId: g, tag, fields: { units: unitsWord(ev.kind), tile: name } }, now);
  }
  // Donations of units of this event made before DONE get their points now (≤ RESOURCE_SCORE every 5 min otherwise).
  const { scoreEvent } = await import("../season/resource-score");
  await scoreEvent(db, ev.id, now).catch((e) => console.error(`[resource-score] event ${ev.id} failed:`, e));
  // GS §8.3: A-3, A-4, A-5 and A-15 at the event's DONE (the nightly run repeats them: the flags are idempotent).
  const { eventDoneFlags } = await import("../integrity/event-done");
  await eventDoneFlags(db, now, undefined, ev.id).catch((e) => console.error(`[integrity] event ${ev.id} DONE rules failed:`, e));
  return { status: "done" };
}

// ---------------------------------------------------------------- reads

/** GET /api/world/events/<id>: the event's result and, after DONE or VOID, its revealed r (HW §9.2, §9.12). */
export interface WorldEventResultDto {
  id: string;
  worldId: string;
  tileKey: string;
  cycle: number;
  tier: number;
  kind: string;
  state: string;
  endState: string | null;
  startsAt: number;
  endsAt: number;
  cap: number;
  minted: number;
  seedHash: string;
  /** r (hex), only after DONE or VOID (HW §9.12–§9.13); sha256(r) = seedHash. */
  seed: string | null;
  /** The planner's inputs (H, Gd, the budgets) — enough to re-run decidePlan with r. */
  plan: Record<string, unknown> | null;
  /** By state of the book (in_raid, in_stash, donated, destroyed, …). */
  units: Record<string, number>;
  sides: Array<{ tag: string | null; units: number; contested: boolean }>;
}

export async function eventResult(db: Q, id: string): Promise<WorldEventResultDto | null> {
  if (!uuidRe.test(id)) return null;
  const r = await db.execute<Record<string, unknown>>(sql`select * from world_events where id = ${id}::uuid`);
  const x = r.rows[0];
  if (!x) return null;
  const units = await db.execute<{ state: string; n: number }>(sql`select state, count(*)::int as n from resource_units where event_id = ${id}::uuid group by state`);
  const sides = await db.execute<{ tag: string | null; units: number; contested: boolean }>(sql`
    select g.tag, p.units, p.contested from world_event_participants p left join guilds g on g.id = p.guild_id
    where p.event_id = ${id}::uuid order by p.units desc, p.side`);
  const summary = (x.summary as Record<string, unknown> | null) ?? {};
  // r is public once the event is over for good: DONE, or VOID (an older VOID row without it is revealed on read).
  const seed = x.state === "DONE" ? ((x.seed as string | null) ?? null)
    : x.state === "VOID" ? ((x.seed as string | null) ?? revealSeed(String(x.world_id), String(x.tile_key), Number(x.tile_cycle)))
    : null;
  return {
    id: String(x.id).toLowerCase(),
    worldId: String(x.world_id),
    tileKey: String(x.tile_key),
    cycle: Number(x.tile_cycle),
    tier: Number(x.tier),
    kind: String(x.kind),
    state: String(x.state),
    endState: (x.end_state as string | null) ?? null,
    startsAt: new Date(x.starts_at as string).getTime(),
    endsAt: new Date(x.ends_at as string).getTime(),
    cap: Number(x.cap),
    minted: Number(x.minted),
    seedHash: String(x.seed_hash),
    seed,
    plan: (summary.plan as Record<string, unknown> | undefined) ?? null,
    units: Object.fromEntries(units.rows.map((u) => [u.state, Number(u.n)])),
    // Solo sides have no guild: only the tag of a guild side is public.
    sides: sides.rows.map((s) => ({ tag: s.tag ?? null, units: Number(s.units), contested: Boolean(s.contested) })),
  };
}

/** The stash's Resources section (HW §9.8): units in the stash by def (resource_stash_v, migration 036; ./resource-stash.ts). */
export async function resourceStash(db: Q, userId: string): Promise<Array<{ def: string; units: number; bp: number }>> {
  return (await stashResources(db, userId)).filter((x) => x.units > 0).map((x) => ({ def: x.def, units: x.units, bp: x.bp }));
}

export { stashResources, type StashResourceDto } from "./resource-stash";
