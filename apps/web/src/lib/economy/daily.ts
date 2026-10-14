import { sql } from "drizzle-orm";
import { AUTOSELL, REGULATOR, nextAutosellMult, regulatorStep, rvCents, rvTierClass, type NpcCounts, type OpenLevel, type TileTier } from "@extract/shared";
import { economyDaily, economyParamLog } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";
import { PARAM, getNumberParam, mintMultParam, setParam } from "./params";
import { announceLevelDrop, recalcServerLevel } from "../world/open-level";

/**
 * Veterans for the autosell regulator: accounts older than this that raided within the same window
 * with gear (a loadout holding at least one unique). v5 review: free-kit-only accounts (alt farms)
 * never spend on gear, so their hoards must not steer what junk pays everybody else.
 */
export const VETERAN_DAYS = 7;
const DAY_MS = 86_400_000;

/** One tier of the loot v2 regulator (HW §10.15): M / D over REGULATOR.WINDOW_DAYS and the step. */
export interface MintRegulatorTier {
  /** RV cents of budget mints of this found_tier extracted into a stash in the window (M_t). */
  mintedRv: number;
  minted: number;
  /** RV cents of tradable items of this class destroyed in the window (D_t) and their count. */
  destroyedRv: number;
  destroyed: number;
  /** M_t / D_t (null without destruction). */
  md: number | null;
  from: number;
  to: number;
}

export interface EconomyDailyResult {
  status: "applied" | "already";
  /** UTC day (YYYY-MM-DD). */
  day: string;
  autosell: { from: number; to: number };
  veterans: { sample: number; medianCr: number };
  /** Loot v2 (HW §10.15): the mint_mult regulator by tier (the Steppe is a T2 room). */
  mint: Record<TileTier, MintRegulatorTier>;
  /** Raids of the last 24 h (world entries + legacy matches), humans only (NPC MODEL v5). */
  raids: RaidKpis;
  /** Hex world (WP-7, HW §4.2): the daily open level recalculation of every world server (absent on "already"). */
  openLevels?: Record<string, { from: number; to: number; p75: number | null }>;
}

const TIERS: readonly TileTier[] = [1, 2, 3, 4];

/**
 * The regulator's M_t and D_t over (now − REGULATOR.WINDOW_DAYS, now] (HW §10.15; KEEP IN SYNC with the
 * benches' mint-mirror.ts MdBook):
 * - M_t: RV of the budget mints with found_tier = t created in a stash in the window (origin 'mint',
 *   not a field find — those are outside the budget);
 * - D_t: RV of the tradable (never bound) items destroyed in the window, by class: found_tier, else the
 *   tier of their RV (rvTierClass; shop and pre-v2 items). The one-off closures of migration 033
 *   (v2_pool_closed, v2_devnet_closed) are not counted.
 * RV is the reference value of the item (rvCents), without durability.
 */
export async function mintMd(db: Pick<Db, "execute">, now: Date): Promise<Record<TileTier, Omit<MintRegulatorTier, "md" | "from" | "to">>> {
  const since = new Date(now.getTime() - REGULATOR.WINDOW_DAYS * DAY_MS);
  const out = Object.fromEntries(TIERS.map((t) => [t, { mintedRv: 0, minted: 0, destroyedRv: 0, destroyed: 0 }])) as Record<
    TileTier,
    { mintedRv: number; minted: number; destroyedRv: number; destroyed: number }
  >;
  const tierOf = (v: unknown): TileTier | null => {
    const t = Number(v);
    return t >= 1 && t <= 4 ? (Math.floor(t) as TileTier) : null;
  };
  const m = await db.execute<{ def_id: string; rarity: number; found_tier: number; n: number }>(sql`
    select i.def_id, i.rarity, i.found_tier, count(*)::int as n from items i
    where i.found_tier is not null and i.found_at > ${since} and i.found_at <= ${now} and i.origin = 'mint'
      and not exists (select 1 from item_events e where e.item_id = i.id and e.reason = 'field_found')
    group by i.def_id, i.rarity, i.found_tier`);
  for (const r of m.rows) {
    const t = tierOf(r.found_tier);
    if (!t) continue;
    out[t].mintedRv += rvCents(r.def_id, Number(r.rarity)) * Number(r.n);
    out[t].minted += Number(r.n);
  }
  const d = await db.execute<{ def_id: string; rarity: number; found_tier: number | null; n: number }>(sql`
    select i.def_id, i.rarity, i.found_tier, count(distinct i.id)::int as n
    from item_events e join items i on i.id = e.item_id
    where e.to_state = 'destroyed' and e.at > ${since} and e.at <= ${now} and not i.bound
      and e.reason not in ('v2_pool_closed', 'v2_devnet_closed')
    group by i.def_id, i.rarity, i.found_tier`);
  for (const r of d.rows) {
    const rv = rvCents(r.def_id, Number(r.rarity));
    if (rv <= 0) continue;
    const t = tierOf(r.found_tier) ?? rvTierClass(rv);
    out[t].destroyedRv += rv * Number(r.n);
    out[t].destroyed += Number(r.n);
  }
  return out;
}

/** One automatic step of a public economy parameter: economy_param_log (HW §10.15 "Economy changes"). */
async function logParamStep(tx: Tx, key: string, from: number, to: number, reason: string, data: Record<string, unknown>, now: Date): Promise<void> {
  await tx.insert(economyParamLog).values({ key, fromValue: from, toValue: to, reason, data, at: now });
}

export interface RaidKpis {
  /**
   * Raids in the last 24 h (WORLD v6, spec §4.9, same rule as the /economy page): world entries
   * (raid_entries created in the window: one stay of one user) plus legacy roster matches that ended
   * in it. A world shard-cycle is not itself a raid a player plays, so it adds nothing here.
   */
  count: number;
  /**
   * Median distinct humans per ended map (match_results rows in the window: world shard-cycles and
   * legacy matches; participants with a userId that are not bots, NPCs never count). A world map's
   * re-entries of one user count once.
   */
  medianHumans: number;
  /** Share of those maps with exactly one human (a solo map against NPCs). */
  soloShare: number;
  /** Σ npcSummary of those maps (v5 servers; older reports add nothing). */
  npc: { spawned: NpcCounts; killedByHumans: NpcCounts };
}

/**
 * RaidKpis over (now − 24 h, now]: `count` from raid_entries + legacy match_results rows; the lobby
 * size, solo share and NPC totals over every match_results row. Bots of pre-v5 reports are skipped.
 */
export async function raidKpis(db: Pick<Db, "execute">, now: Date): Promise<RaidKpis> {
  const since = new Date(now.getTime() - DAY_MS);
  const r = await db.execute<Record<string, number | null>>(sql`
    with r as (
      select m.payload,
        coalesce(k.kind, 'match') as kind,
        (select count(distinct p->>'userId') from jsonb_array_elements(coalesce(m.payload->'participants', '[]'::jsonb)) p
          where coalesce((p->>'isBot')::boolean, false) = false and coalesce(p->>'userId', '') <> '')::int as humans
      from match_results m
      left join raids k on k.match_id = m.match_id
      where m.ended_at > ${since} and m.ended_at <= ${now}
    )
    select count(*)::int as maps,
      count(*) filter (where kind <> 'world')::int as legacy,
      (select count(*) from raid_entries e where e.created_at > ${since} and e.created_at <= ${now})::int as entries,
      percentile_cont(0.5) within group (order by humans)::float8 as median,
      count(*) filter (where humans = 1)::int as solo,
      coalesce(sum((payload#>>'{npcSummary,spawned,boss}')::int), 0)::int as sb,
      coalesce(sum((payload#>>'{npcSummary,spawned,guard}')::int), 0)::int as sg,
      coalesce(sum((payload#>>'{npcSummary,spawned,marauder}')::int), 0)::int as sm,
      coalesce(sum((payload#>>'{npcSummary,killedByHumans,boss}')::int), 0)::int as kb,
      coalesce(sum((payload#>>'{npcSummary,killedByHumans,guard}')::int), 0)::int as kg,
      coalesce(sum((payload#>>'{npcSummary,killedByHumans,marauder}')::int), 0)::int as km
    from r`);
  const row = r.rows[0] ?? {};
  const n = (k: string) => Number(row[k] ?? 0);
  const maps = n("maps");
  return {
    count: n("legacy") + n("entries"),
    medianHumans: maps ? n("median") : 0,
    soloShare: maps ? Math.round((n("solo") / maps) * 10_000) / 10_000 : 0,
    npc: {
      spawned: { boss: n("sb"), guard: n("sg"), marauder: n("sm") },
      killedByHumans: { boss: n("kb"), guard: n("kg"), marauder: n("km") },
    },
  };
}

/**
 * Daily economy controller (economy memo §3 / controller.ts; audit F3: the regulator was never
 * called). Once per UTC day, serialized by an advisory lock and the economy_params daily_ran_on
 * stamp:
 * - the veterans' (accounts older than VETERAN_DAYS with a raid exit in the last VETERAN_DAYS)
 *   median CR balance steers the junk autosell multiplier with nextAutosellMult (±5 %/day on the
 *   CR_FLOW.AUTOSELL band, floor CR_FLOW.AUTOSELL.MIN, no change below AUTOSELL.MIN_SAMPLE veterans);
 * - loot v2 (HW §10.15): each tier's mint_mult_t<N> takes one regulatorStep on its M / D of the last
 *   REGULATOR.WINDOW_DAYS (mintMd) — > 0.95 → × 0.95, < 0.8 → × 1.05, fewer than 50 destroyed → no
 *   move, inside 0.5–1.2 — and every move of either parameter is journaled in economy_param_log;
 * - a KPI snapshot (autosell, veterans, the regulator, raids of the last 24 h with the humans-only map
 *   size, solo share and NPC totals) goes to economy_daily. Meant for a daily cron.
 */
export async function runEconomyDaily(db: Db, now = new Date()): Promise<EconomyDailyResult> {
  const r = await runEconomyDailyTx(db, now);
  // Hex world (HW §4.2): a server whose level went down posts its sector_closes lines, after the commit.
  if (r.status === "applied") {
    for (const [id, l] of Object.entries(r.openLevels ?? {})) await announceLevelDrop(db, id, l.from as OpenLevel, l.to as OpenLevel, now.getTime());
  }
  return r;
}

function runEconomyDailyTx(db: Db, now: Date): Promise<EconomyDailyResult> {
  const day = now.toISOString().slice(0, 10);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('economy-daily'))`);
    const cur = await getNumberParam(tx, PARAM.AUTOSELL_MULT);
    const since = new Date(now.getTime() - VETERAN_DAYS * DAY_MS);
    const vet = await tx.execute<{ n: number; median: number | null }>(sql`
      select count(*)::int as n, percentile_cont(0.5) within group (order by u.credits)::float8 as median
      from users u
      where u.created_at < ${since}
        and exists (select 1 from raid_exits e where e.user_id = u.id and e.at > ${since})
        and exists (
          select 1 from loadouts l
          where l.user_id = u.id and l.started_at > ${since} and l.status in ('in_raid', 'settled')
            and exists (select 1 from jsonb_array_elements(l.entries) x where coalesce(x->>'uid', '') <> ''))`);
    const sample = Number(vet.rows[0]?.n ?? 0);
    const medianCr = Number(vet.rows[0]?.median ?? 0);
    const raids = await raidKpis(tx, now);
    const md = await mintMd(tx, now);
    const mint = {} as Record<TileTier, MintRegulatorTier>;
    for (const t of TIERS) {
      const v = md[t];
      const from = await getNumberParam(tx, mintMultParam(t));
      mint[t] = { ...v, md: v.destroyedRv > 0 ? Math.round((v.mintedRv / v.destroyedRv) * 10_000) / 10_000 : null, from, to: from };
    }

    const ran = await tx.execute<{ value: unknown }>(sql`select value from economy_params where key = ${PARAM.DAILY_RAN_ON}`);
    if (ran.rows[0]?.value === day) {
      return { status: "already", day, autosell: { from: cur, to: cur }, veterans: { sample, medianCr }, mint, raids };
    }
    const next = Math.round(nextAutosellMult(cur, medianCr, sample) * 10_000) / 10_000;
    await setParam(tx, PARAM.AUTOSELL_MULT, next);
    if (next !== cur) await logParamStep(tx, PARAM.AUTOSELL_MULT, cur, next, "autosell", { veterans: sample, medianCr }, now);
    for (const t of TIERS) {
      const r = mint[t];
      r.to = regulatorStep(r.from, r.mintedRv, r.destroyedRv, r.destroyed);
      if (r.to !== r.from) {
        await setParam(tx, mintMultParam(t), r.to);
        await logParamStep(tx, mintMultParam(t), r.from, r.to, "regulator", { md: r.md, mintedRv: r.mintedRv, destroyedRv: r.destroyedRv, destroyed: r.destroyed }, now);
      }
    }
    await setParam(tx, PARAM.DAILY_RAN_ON, day);
    // Hex world (WP-7, OPEN_LEVEL.RECALC_AT_UTC): each server's open level from its 7-day p75 of active sessions.
    const openLevels: NonNullable<EconomyDailyResult["openLevels"]> = {};
    const servers = await tx.execute<{ id: string }>(sql`select id from world_servers where status <> 'closed' order by sort, id`);
    for (const { id } of servers.rows) {
      const l = await recalcServerLevel(tx, id, now.getTime());
      openLevels[id] = { from: l.from, to: l.to, p75: Number.isFinite(l.p75) ? l.p75 : null };
    }
    const data = { autosell: { from: cur, to: next, minSample: AUTOSELL.MIN_SAMPLE }, veterans: { sample, medianCr }, mint, raids, openLevels };
    await tx
      .insert(economyDaily)
      .values({ day, data })
      .onConflictDoUpdate({ target: economyDaily.day, set: { data } });
    return { status: "applied", day, autosell: { from: cur, to: next }, veterans: { sample, medianCr }, mint, raids, openLevels };
  });
}
