/**
 * Donations to the guild base and their season points (WP-10; GS §4.3 B-2, P-4, P-5, P-9, P-10; HW §9.9):
 *
 *   POST /api/guild/base/donate {requestId, resource, units}: the member's in_stash units of that resource → donated
 *   (resource_units FOR UPDATE, the scoring units with the nearest deadline first), the BP to guild_base_store at
 *   once (B-2: the base grows whatever the points), a guild_donations row (unique per user and requestId: a double
 *   click donates once and both answers are the same) and a `donate` line in the base journal. Answer
 *   {units, bp, scoredUnits, points}.
 *   Points: one row per (donation, event, source) — `donate` (own units, P-4) and `trophy` (P-5), ref
 *   `<donation_id>:<event_id>` — written now when the event is DONE (its `contested` is known), else by the
 *   resource-score job when the DONE comes (lib/season/resource-score.ts; ≤ 30 min). Rows go in the week of the
 *   extract (P-4 p. 4) through award.ts awardRows (P-11, §8.7, staff and sanctions): units of one event extracted in
 *   two weeks give a row set per week (`<donation_id>:<event_id>:2` for the later one, scoreDonationEvent).
 *
 * Per unit (season-rules.ts unitPoints): extracted by the donor (p. 1), minted to G and only passed inside G (p. 2) or a
 * trophy of G's counted kill (P-5), the donor in G at the exit and now (p. 3), minted this season and donated by the
 * deadline of its extract week (p. 4), the event contested for G (p. 5, else ×0.5), extracted on G's home server
 * (P-9). A unit that went through the guild storage (clean = false) or the market never scores (§4.5). P-5: the
 * guild's trophy points of a UTC day ≤ TROPHY_DAILY_MAX (trophyDailyCredit; a guild-day lock), P-10: a row above
 * rowCap(source, tier, kind) counts 0.
 */
import { sql } from "drizzle-orm";
import {
  RESOURCE_KEYS,
  RESOURCE_NAME,
  SEASON_RULES,
  bpLabel,
  donateDeadline,
  donatePendingLabel,
  donateSplitLabel,
  isResEventKind,
  pvpVictimStakeMin,
  resDefId,
  rowCap,
  sumPoints,
  trophyDailyCredit,
  unitPoints,
  type DonatedUnit,
  type ResAcq,
  type ResourceKey,
  type TileTier,
  type UnitPoints,
  type ZeroReason,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { awardRows } from "../season/award";
import { seasonAt, weekDateOf, type SeasonInfo } from "../season/config";
import type { PointRowDraft } from "../season/points";
import { memberRow } from "./members";
import { journalUnits, unitKeys } from "../world/resource-journal";
import type { GuildErrCode } from "./types";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

const DAY_MS = 86_400_000;
/** P-5 guild-day lock namespace (award.ts uses 727_101…727_105). */
const TROPHY_LOCK_NS = 727_110;

/** One unit as the book holds it, with its event's facts. */
interface UnitRow {
  eventId: string;
  seq: number;
  def: string;
  w: number;
  worldId: string;
  mintGuild: string | null;
  mintedAt: number;
  acq: ResAcq[];
  tk: string | null;
  tg: string | null;
  kid: string | null;
  extractedBy: string | null;
  extractedGuildId: string | null;
  extractedAt: number | null;
  clean: boolean;
  /** The event: kind, tier, state (DONE / VOID decide `contested`). */
  kind: string;
  tier: number;
  /** world_events.cap: the row cap counts the event's own cap (RES_EVENTS.CAP_MODE when it was planned). */
  cap: number;
  eventState: string;
}

const lower = (v: unknown): string | null => (v ? String(v).toLowerCase() : null);
const msOf = (v: unknown): number | null => (v ? new Date(v as string).getTime() : null);

function unitRow(r: Record<string, unknown>): UnitRow {
  return {
    eventId: String(r.event_id).toLowerCase(),
    seq: Number(r.seq),
    def: String(r.def),
    w: Number(r.w),
    worldId: String(r.world_id),
    mintGuild: lower(r.mint_guild),
    mintedAt: msOf(r.minted_at) ?? 0,
    acq: (Array.isArray(r.acq) ? r.acq : String(r.acq ?? "").replace(/[{}]/g, "").split(",")).filter(Boolean) as ResAcq[],
    tk: lower(r.tk),
    tg: lower(r.tg),
    kid: r.kid ? String(r.kid) : null,
    extractedBy: lower(r.extracted_by),
    extractedGuildId: lower(r.extracted_guild_id),
    extractedAt: msOf(r.extracted_at),
    clean: r.clean !== false,
    kind: String(r.kind ?? ""),
    tier: Number(r.tier ?? 0),
    cap: Number(r.cap ?? 0),
    eventState: String(r.event_state ?? ""),
  };
}

const UNIT_COLS = sql`u.event_id, u.seq, u.def, u.w, u.world_id, u.mint_guild, u.minted_at, u.acq, u.tk, u.tg, u.kid,
  u.extracted_by, u.extracted_guild_id, u.extracted_at, u.clean, e.kind, e.tier, e.cap, e.state as event_state`;

/**
 * P-5: the kill of a corpse_kill unit passes the P-7 victim requirements — a pvp_kills row of that killer and the
 * victim's session (`kid`), ranked, the victim's session guild another guild ≥ 72 h old with ≥ LEGIT_MIN_POINTS non-PvP
 * points over the 7 days before the kill, and the victim's stake ≥ pvpVictimStakeMin of the tier.
 * `pending` — no pvp_kills row yet while the killer is still in a session that began before the unit's extract: the row
 * is written at the killer's own exit (raids.ts recordPvpKills), so a carrier who walked out first and donated must not
 * lose the trophy for good — its points wait for that exit (scoreDonationEvent defers, the resource-score sweep retries).
 */
type KillVerdict = boolean | "pending";
async function killCounts(q: Q, tk: string | null, kid: string | null, tg: string | null, extractedAt: number | null): Promise<KillVerdict> {
  if (!tk || !kid || !/^[0-9a-f-]{36}$/i.test(kid) || !/^[0-9a-f-]{36}$/i.test(tk)) return false;
  const p = SEASON_RULES.PVP;
  const r = await q.execute<{ ranked: boolean; victim_guild_id: string | null; stake: number | null; tier: number | null; at: Date | string; created_at: Date | string | null }>(sql`
    select k.ranked, k.victim_guild_id::text as victim_guild_id, k.victim_stake_cents as stake, k.tier,
      coalesce(k.killed_at, k.at) as at, g.created_at
    from pvp_kills k left join guilds g on g.id = k.victim_guild_id
    where k.killer_id = ${tk}::uuid and k.victim_entry_id = ${kid}::uuid
    order by k.id limit 1`);
  const k = r.rows[0];
  if (!k) {
    const live = await q.execute(sql`
      select 1 from raid_entries where user_id = ${tk}::uuid and status = 'active'
        ${extractedAt !== null ? sql`and created_at <= ${new Date(extractedAt)}` : sql``} limit 1`);
    return live.rows.length > 0 ? "pending" : false;
  }
  if (!k.ranked || !k.victim_guild_id || k.victim_guild_id.toLowerCase() === tg || !k.created_at) return false;
  const at = new Date(k.at).getTime();
  if (!(at - new Date(k.created_at).getTime() >= p.VICTIM_GUILD_MIN_AGE_MS)) return false;
  const tier = (Number(k.tier) >= 1 && Number(k.tier) <= 4 ? Number(k.tier) : 2) as TileTier;
  if (!(Number(k.stake ?? 0) >= pvpVictimStakeMin(tier))) return false;
  const legit = await q.execute<{ s: number }>(sql`
    select coalesce(sum(points), 0)::int as s from season_points
    where guild_id = ${k.victim_guild_id}::uuid and source <> 'pvp' and at >= ${new Date(at - p.LEGIT_WINDOW_DAYS * DAY_MS)} and at < ${new Date(at)}`);
  return Number(legit.rows[0]?.s ?? 0) >= p.LEGIT_MIN_POINTS;
}

/** The guild's home server (GS §5.6, P-9); null — not set yet (every server counts while it is the only one). */
async function homeServer(q: Q, guildId: string): Promise<string | null> {
  const r = await q.execute<{ home: string | null }>(sql`select home_server_id as home from guilds where id = ${guildId}::uuid`);
  return r.rows[0]?.home ?? null;
}

/** `contested` of G's side in the events (world_event_participants at DONE); a VOID event — uncontested. */
async function contestedOf(q: Q, eventIds: readonly string[], guildId: string): Promise<Map<string, boolean>> {
  const out = new Map<string, boolean>();
  if (eventIds.length === 0) return out;
  const r = await q.execute<{ event_id: string; contested: boolean }>(sql`
    select event_id::text as event_id, contested from world_event_participants
    where event_id = any(${`{${eventIds.join(",")}}`}::uuid[]) and guild_id = ${guildId}::uuid`);
  for (const x of r.rows) out.set(x.event_id.toLowerCase(), Boolean(x.contested));
  return out;
}

/** A unit as unitPoints reads it, with the season of its extract (the season its points go to). */
interface JudgedUnit {
  u: UnitRow;
  d: DonatedUnit;
  season: SeasonInfo;
  /** Its corpse_kill's pvp_kills row is not written yet (killCounts `pending`): d.killCounts is false meanwhile. */
  killPending: boolean;
}

/**
 * What a unit is shown / ordered as before its facts are all in: an event not yet DONE counts as contested and a
 * pending kill as counted (shown, not promised: the rows are written once both are known).
 */
const hopeful = (j: JudgedUnit): DonatedUnit => ({ ...j.d, contested: decided(j.u.eventState) ? j.d.contested : true, killCounts: j.killPending ? true : j.d.killCounts });

/**
 * The units as unitPoints reads them. Each unit is judged against the season of its own extract (P-4 p. 4: «единица
 * выдана в этом сезоне», the deadline of its extract week, the rows in that week); a unit never extracted (no
 * extracted_at) takes the season at `fallbackAt` and a deadline that has passed.
 */
async function donatedUnits(q: Q, units: readonly UnitRow[], guildId: string, fallbackAt: number): Promise<JudgedUnit[]> {
  const home = await homeServer(q, guildId);
  const contested = await contestedOf(q, [...new Set(units.map((u) => u.eventId))], guildId);
  const kills = new Map<string, KillVerdict>();
  const seasons = new Map<number, SeasonInfo>();
  const out: JudgedUnit[] = [];
  for (const u of units) {
    let kv: KillVerdict = false;
    if (u.acq.includes("corpse_kill")) {
      const k = `${u.tk}|${u.kid}|${u.tg}|${u.extractedAt}`;
      if (!kills.has(k)) kills.set(k, await killCounts(q, u.tk, u.kid, u.tg, u.extractedAt));
      kv = kills.get(k)!;
    }
    const kc = kv === true;
    const at = u.extractedAt ?? fallbackAt;
    if (!seasons.has(at)) seasons.set(at, await seasonAt(q, at));
    const season = seasons.get(at)!;
    const start = season.startsAt;
    const extractAt = u.extractedAt ?? 0;
    out.push({
      u,
      season,
      killPending: kv === "pending",
      d: {
        w: u.w,
        mg: u.mintGuild,
        acq: u.acq,
        tg: u.tg,
        killCounts: kc,
        extractedBy: u.extractedBy ?? "",
        exitGuildId: u.extractedGuildId,
        inGuildAtExit: u.extractedGuildId !== null,
        mintedThisSeason: start !== null && u.mintedAt >= start && (season.endsAt === null || u.mintedAt < season.endsAt),
        deadlineAt: start === null ? -Infinity : donateDeadline(start, extractAt),
        homeServer: home === null || home === u.worldId,
        contested: contested.get(u.eventId) ?? false,
        clean: u.clean,
      },
    });
  }
  return out;
}

/** An event that decided its `contested`: DONE (participants written) or VOID (never: uncontested). */
const decided = (state: string) => state === "DONE" || state === "VOID";

// ---------------------------------------------------------------- the donate window

export interface DonateRowDto {
  resource: ResourceKey;
  name: string;
  /** Units of the resource in the caller's stash, and their BP. */
  units: number;
  bp: number;
  bpLabel: string;
  /** Of them: units that count for points now (Counts for points) and the rest (Base only). */
  counted: number;
  baseOnly: number;
  splitLabel: string;
}

export interface DonateStateDto {
  rows: DonateRowDto[];
  /** "Pending: 90 pts · donate by Jan 8" — the points the counted units would give now; null when none. */
  pending: string | null;
}

/** The caller's stash resources split into Counts for points / Base only (the donate window, GS P-4). */
export async function donateState(db: Q, userId: string, guildId: string, now: number): Promise<DonateStateDto> {
  const me = userId.toLowerCase();
  const r = await db.execute<Record<string, unknown>>(sql`
    select ${UNIT_COLS} from resource_units u join world_events e on e.id = u.event_id
    where u.owner = ${me}::uuid and u.state = 'in_stash' order by u.extracted_at, u.event_id, u.seq`);
  const units = r.rows.map(unitRow);
  if (units.length === 0) return { rows: [], pending: null };
  const judged = await donatedUnits(db, units, guildId, now);
  let pending = 0;
  let deadline: number | null = null;
  const rows: DonateRowDto[] = [];
  for (const res of RESOURCE_KEYS) {
    const mine = judged.filter((j) => j.u.def === resDefId(res));
    if (mine.length === 0) continue;
    let counted = 0;
    for (const j of mine) {
      // Before DONE the contest is not known (nor a trophy's kill before the killer's exit): the unit counts at its full
      // value until then (shown, not promised).
      const pts = unitPoints(hopeful(j), { donorId: me, guildId, donorInGuild: true, donatedAt: now });
      if (pts.points > 0) {
        counted++;
        pending += pts.points;
        deadline = deadline === null ? j.d.deadlineAt : Math.min(deadline, j.d.deadlineAt);
      }
    }
    const bp = mine.reduce((s, j) => s + j.u.w, 0);
    rows.push({ resource: res, name: RESOURCE_NAME[res], units: mine.length, bp, bpLabel: bpLabel(bp), counted, baseOnly: mine.length - counted, splitLabel: donateSplitLabel(counted, mine.length - counted) });
  }
  return { rows, pending: donatePendingLabel(pending, deadline) };
}

/**
 * GET /api/guild/base/donate: the Donate window's state of the caller (donateState for the caller's guild), or null when
 * the caller is in no guild. The window reads it itself (guild-donate-dialog.tsx), so the Base tab's read (WP-12) does
 * not carry it.
 */
export async function donateWindow(db: Db, userId: string, now: number): Promise<DonateStateDto | null> {
  const me = userId.toLowerCase();
  const m = await memberRow(db, me);
  if (!m) return null;
  return donateState(db, me, m.guildId.toLowerCase(), now);
}

// ---------------------------------------------------------------- POST /api/guild/base/donate

export interface DonateResult {
  units: number;
  bp: number;
  /** Units that score (now, or at their event's DONE). */
  scoredUnits: number;
  /** Points written now (events already DONE); the rest come with resource-score. */
  points: number;
}

/**
 * A donation's refusal: a guild error (no_guild …) or `nothing_to_donate` — the stash holds none of that resource. The
 * last one is WP-10's own (the route answers it 409 with DONATE_ERR), so the guild's error table (WP-12) is not touched.
 */
export type DonateErrCode = GuildErrCode | "nothing_to_donate";
export const DONATE_ERR = { nothing_to_donate: { status: 409, message: "You have none of that resource in your stash." } } as const;

export type DonateOutcome = ({ ok: true } & DonateResult) | { ok: false; code: DonateErrCode };

/** pg_advisory_xact_lock namespace of a member's donations (the trophy cap uses 727_110). */
const DONATE_LOCK = 727_111;

/**
 * One donation (module doc). Idempotent per (user, requestId): a repeat answers what the first one did and moves
 * nothing. Units are taken FOR UPDATE: two donations of the same units never both get them.
 */
export async function donate(db: Db, userId: string, body: { requestId: string; resource: ResourceKey; units: number }, now: number): Promise<DonateOutcome> {
  const me = userId.toLowerCase();
  const m = await memberRow(db, me);
  if (!m) return { ok: false, code: "no_guild" };
  const guildId = m.guildId.toLowerCase();
  const want = Math.max(1, Math.floor(body.units));
  return db.transaction(async (tx) => {
    // One donation of a member at a time: a twin with the same requestId waits here and then reads the first's answer
    // (without it, it would wait on the units' row locks and find them donated: nothing_to_donate).
    await tx.execute(sql`select pg_advisory_xact_lock(${DONATE_LOCK}, hashtext(${me}))`);
    const seen = await tx.execute<{ id: number; units: number; bp: string | number }>(sql`
      select id, units, bp from guild_donations where user_id = ${me}::uuid and request_id = ${body.requestId}`);
    if (seen.rows[0]) return { ok: true, ...(await donationResult(tx, Number(seen.rows[0].id))) } as const;
    // P-4 p. 3 «D в G … при донате»: the membership read above, held now. A leave, a kick and a disband take the guild
    // row FOR UPDATE before they delete the member (guild.ts lockGuild, members.ts): the KEY SHARE lock makes one of
    // them wait for this donation, or this donation for it — and the membership is read again after the lock (a new
    // statement sees what that one committed). Never a donation to a guild the donor has just left; the guild row
    // first, then the store row, as the base upgrade and the disband take them.
    const live = await tx.execute(sql`select 1 from guilds where id = ${guildId}::uuid and disbanded_at is null for key share`);
    const held = live.rows.length > 0
      ? await tx.execute(sql`select 1 from guild_members where user_id = ${me}::uuid and guild_id = ${guildId}::uuid`)
      : { rows: [] };
    if (held.rows.length === 0) return { ok: false, code: "no_guild" } as const;
    const r = await tx.execute<Record<string, unknown>>(sql`
      select ${UNIT_COLS} from resource_units u join world_events e on e.id = u.event_id
      where u.owner = ${me}::uuid and u.state = 'in_stash' and u.def = ${resDefId(body.resource)}
      order by u.event_id, u.seq
      for update of u`);
    if (r.rows.length === 0) return { ok: false, code: "nothing_to_donate" } as const;
    const judged = await donatedUnits(tx, r.rows.map(unitRow), guildId, now);
    // The scoring units with the nearest deadline first (P-4 «Порядок списания»), then the rest oldest first.
    const scored = (j: (typeof judged)[number]) =>
      unitPoints(hopeful(j), { donorId: me, guildId, donorInGuild: true, donatedAt: now }).points > 0;
    const order = judged
      .map((j) => ({ j, s: scored(j) }))
      .sort((a, b) => Number(b.s) - Number(a.s) || (a.s ? a.j.d.deadlineAt - b.j.d.deadlineAt : 0) || (a.j.u.extractedAt ?? 0) - (b.j.u.extractedAt ?? 0) || a.j.u.seq - b.j.u.seq);
    const take = order.slice(0, want);
    const bp = take.reduce((s, x) => s + x.j.u.w, 0);
    const ins = await tx.execute<{ id: number }>(sql`
      insert into guild_donations (guild_id, user_id, request_id, resource, units, bp, at)
      values (${guildId}::uuid, ${me}::uuid, ${body.requestId}, ${body.resource}, ${take.length}, ${bp}, ${new Date(now)})
      on conflict (user_id, request_id) do nothing returning id`);
    const id = ins.rows[0]?.id;
    if (id === undefined) {
      // A concurrent twin with the same requestId won the insert: its answer is ours.
      const twin = await tx.execute<{ id: number }>(sql`select id from guild_donations where user_id = ${me}::uuid and request_id = ${body.requestId}`);
      return { ok: true, ...(await donationResult(tx, Number(twin.rows[0]!.id))) } as const;
    }
    for (const ev of [...new Set(take.map((x) => x.j.u.eventId))]) {
      const seqs = take.filter((x) => x.j.u.eventId === ev).map((x) => x.j.u.seq);
      const up = await tx.execute<{ event_id: string; seq: number }>(sql`
        update resource_units set state = 'donated', owner = null, donation_id = ${Number(id)}, updated_at = ${new Date(now)}
        where event_id = ${ev}::uuid and seq = any(${`{${seqs.join(",")}}`}::int[]) and state = 'in_stash' and owner = ${me}::uuid
        returning event_id::text as event_id, seq`);
      await journalUnits(tx, unitKeys(up.rows), { reason: "donate", from: "in_stash", to: "donated", userId: me, ref: String(id) }, new Date(now));
    }
    await tx.execute(sql`
      insert into guild_base_store (guild_id, resource, bp, updated_at) values (${guildId}::uuid, ${body.resource}, ${bp}, ${new Date(now)})
      on conflict (guild_id, resource) do update set bp = guild_base_store.bp + excluded.bp, updated_at = excluded.updated_at`);
    await tx.execute(sql`
      insert into guild_base_log (guild_id, user_id, kind, data, at)
      values (${guildId}::uuid, ${me}::uuid, 'donate', ${JSON.stringify({ resource: body.resource, units: take.length, bp, donation: Number(id) })}::jsonb, ${new Date(now)})`);
    // Points of the events that are already decided; the others wait for their DONE (resource-score).
    for (const ev of [...new Set(take.filter((x) => decided(x.j.u.eventState)).map((x) => x.j.u.eventId))]) {
      await scoreDonationEvent(tx, Number(id), ev, now);
    }
    return { ok: true, ...(await donationResult(tx, Number(id))) } as const;
  });
}

/** What a donation did: its units and BP, the units that score, the points already written for it. */
async function donationResult(q: Q, donationId: number): Promise<DonateResult> {
  const d = await q.execute<{ units: number; bp: string | number; guild_id: string; user_id: string; at: Date | string }>(sql`
    select units, bp, guild_id::text as guild_id, user_id::text as user_id, at from guild_donations where id = ${donationId}`);
  const row = d.rows[0]!;
  const p = await q.execute<{ s: number }>(sql`
    select coalesce(sum(points), 0)::int as s from season_points
    where source in ('donate', 'trophy') and ref_id like ${`${donationId}:%`} and voids_id is null`);
  const units = await q.execute<Record<string, unknown>>(sql`
    select ${UNIT_COLS} from resource_units u join world_events e on e.id = u.event_id where u.donation_id = ${donationId}`);
  const at = new Date(row.at).getTime();
  const judged = await donatedUnits(q, units.rows.map(unitRow), row.guild_id.toLowerCase(), at);
  const scoredUnits = judged.filter((j) =>
    unitPoints(hopeful(j), { donorId: row.user_id.toLowerCase(), guildId: row.guild_id.toLowerCase(), donorInGuild: true, donatedAt: at }).points > 0,
  ).length;
  return { units: Number(row.units), bp: Number(row.bp), scoredUnits, points: Number(p.rows[0]?.s ?? 0) };
}

/**
 * The rows of one donation's units of one decided event (DONE / VOID): `donate` and `trophy` in the week of each unit's
 * extract (P-4 p. 4), through awardRows. Units of one event carried out in two sessions on either side of a week (or
 * season) boundary give a row set per week: the earliest week's rows have ref `<donation>:<event>` (the resource-score
 * sweep looks for it), a later week's `<donation>:<event>:<n>` (n = 2, 3, … in extract order). All are written in one
 * transaction. Idempotent (season_points is unique on (source, ref)). Returns the points written. The donor's guild is
 * the donation's; a unit judged at the donation's time (its deadline).
 */
export async function scoreDonationEvent(tx: Tx, donationId: number, eventId: string, now: number): Promise<number> {
  const ref = `${donationId}:${eventId.toLowerCase()}`;
  const have = await tx.execute(sql`select 1 from season_points where source in ('donate', 'trophy') and ref_id = ${ref} limit 1`);
  if (have.rows.length > 0) return 0;
  const d = await tx.execute<{ guild_id: string; user_id: string; at: Date | string }>(sql`
    select guild_id::text as guild_id, user_id::text as user_id, at from guild_donations where id = ${donationId}`);
  const don = d.rows[0];
  if (!don) return 0;
  const guildId = don.guild_id.toLowerCase();
  const donor = don.user_id.toLowerCase();
  const donatedAt = new Date(don.at).getTime();
  const r = await tx.execute<Record<string, unknown>>(sql`
    select ${UNIT_COLS} from resource_units u join world_events e on e.id = u.event_id
    where u.donation_id = ${donationId} and u.event_id = ${eventId}::uuid order by u.seq`);
  const units = r.rows.map(unitRow);
  if (units.length === 0 || !decided(units[0]!.eventState)) return 0;
  const judged = await donatedUnits(tx, units, guildId, donatedAt);
  // P-5: a trophy whose kill is not on record yet (the killer is still in his session) — the pair waits: nothing is
  // written now (a row would fix 0 for good), the resource-score sweep scores it after the killer's exit.
  // (Only a trophy the kill would make count: one that scores 0 for another reason is written now.)
  const waits = (j: JudgedUnit) => {
    const p = unitPoints(hopeful(j), { donorId: donor, guildId, donorInGuild: true, donatedAt });
    return p.source === "trophy" && p.points > 0;
  };
  if (judged.some((j) => j.killPending && waits(j))) return 0;
  // P-4 p. 4: by the season and week of each unit's extract (a unit outside any season writes nothing).
  const weeks = new Map<string, { season: SeasonInfo; at: number; results: Array<{ u: UnitRow; p: UnitPoints }> }>();
  for (const j of judged) {
    if (j.season.startsAt === null) continue;
    const at = j.u.extractedAt ?? donatedAt;
    const key = `${j.season.pointsId}|${weekDateOf(j.season, at)}`;
    const w = weeks.get(key) ?? { season: j.season, at, results: [] };
    w.at = Math.min(w.at, at);
    w.results.push({ u: j.u, p: unitPoints(j.d, { donorId: donor, guildId, donorInGuild: true, donatedAt }) });
    weeks.set(key, w);
  }
  const kind = units[0]!.kind;
  const tier = (units[0]!.tier >= 1 && units[0]!.tier <= 4 ? units[0]!.tier : 4) as TileTier;
  // P-10 by the event's own kind and cap (electronics T4: 133 × 3 × 3 = 1 197).
  const cap = (source: "donate" | "trophy") => rowCap(source, tier, isResEventKind(kind) ? kind : undefined, units[0]!.cap > 0 ? units[0]!.cap : undefined);
  let total = 0;
  for (const [n, w] of [...weeks.values()].sort((a, b) => a.at - b.at).entries()) {
    const wref = n === 0 ? ref : `${ref}:${n + 1}`;
    const drafts: PointRowDraft[] = [];
    for (const source of ["donate", "trophy"] as const) {
      const mine = w.results.filter((x) => x.p.source === source);
      if (mine.length === 0) continue;
      const sum = sumPoints(mine.map((x) => x.p));
      const reason: ZeroReason | null = mine.find((x) => x.p.reason !== null)?.p.reason ?? null;
      let draft: PointRowDraft = { source, ref: wref, raw: sum.raw, points: sum.points, reason, guildId, tier, legNo: null, at: w.at };
      if (draft.raw > cap(source)) draft = { ...draft, points: 0, reason: "row_cap" };
      if (source === "trophy" && draft.points > 0) {
        // P-5: the guild's trophy points of the UTC day of the row, under a guild-day lock (days in ascending order).
        const day = Math.floor(w.at / DAY_MS) * DAY_MS;
        await tx.execute(sql`select pg_advisory_xact_lock(${TROPHY_LOCK_NS}, hashtext(${`${guildId}:${day}`}))`);
        const today = await tx.execute<{ s: number }>(sql`
          select coalesce(sum(points), 0)::int as s from season_points
          where guild_id = ${guildId}::uuid and source = 'trophy' and at >= ${new Date(day)} and at < ${new Date(day + DAY_MS)}`);
        const c = trophyDailyCredit(draft.points, Number(today.rows[0]?.s ?? 0));
        if (c.points < draft.points) draft = { ...draft, points: c.points, reason: "trophy_daily" };
      }
      drafts.push(draft);
    }
    const written = await awardRows(tx, w.season, donor, drafts, new Date(now));
    total += written.reduce((s, x) => s + x, 0);
  }
  return total;
}

/**
 * The units of one (donation, event) judged again at the donation's time (the review's per-unit check, GS §7.4 item 6):
 * each unit's reason (null = counted in full; `uncontested` = counted ×0.5).
 */
export async function judgeDonationUnits(q: Q, donationId: number, eventId: string): Promise<Array<{ seq: number; reason: ZeroReason | null }>> {
  if (!/^[0-9a-f-]{36}$/i.test(eventId)) return [];
  const d = await q.execute<{ guild_id: string; user_id: string; at: Date | string }>(sql`
    select guild_id::text as guild_id, user_id::text as user_id, at from guild_donations where id = ${donationId}`);
  const don = d.rows[0];
  if (!don) return [];
  const r = await q.execute<Record<string, unknown>>(sql`
    select ${UNIT_COLS} from resource_units u join world_events e on e.id = u.event_id
    where u.donation_id = ${donationId} and u.event_id = ${eventId}::uuid order by u.seq`);
  const units = r.rows.map(unitRow);
  if (units.length === 0) return [];
  const donatedAt = new Date(don.at).getTime();
  const judged = await donatedUnits(q, units, don.guild_id.toLowerCase(), donatedAt);
  return judged.map((j) => ({ seq: j.u.seq, reason: unitPoints(j.d, { donorId: don.user_id.toLowerCase(), guildId: don.guild_id.toLowerCase(), donorInGuild: true, donatedAt }).reason }));
}
