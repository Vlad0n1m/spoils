/**
 * The paid T2 extract (HW §8.1, §10.11; Vlad: only T1 has free extracts, T2 one paid, T3/T4 none):
 *   - the trader sells evac flares for CR: flarePriceCr(n) — CR_FLOW.FLARE.BASE_CR, + STEP_CR for every
 *     flare the same player bought the same UTC day (the count resets at 00:00 UTC). One flare per buy,
 *     into the stash (a stack: never tradable — bound);
 *   - a host asks W at the START of the paid channel (POST /api/world/evac): at most EVAC.PAID_PER_CYCLE
 *     uses per (world, tile, tile cycle), counted in tile_evac_uses under the room's raids row lock, so
 *     the 5th concurrent channel of a cycle is refused; one row per channel start (`useId`), so the
 *     host's retries count once. The flare burns at the start on the host and is never given back, even
 *     if the channel is cancelled;
 *   - flares are also found: 1.5 % of the containers of a T3/T4 tile (game server, sim/containers.ts).
 */
import { sql } from "drizzle-orm";
import { CR_FLOW, EVAC, EVAC_FLARE_DEF, flarePriceCr, hexLayout, layoutTile, type EvacUseRequest, type EvacUseResponse } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { addStack, isUuid } from "../inventory/transition";
import { credit } from "../economy/ledger";

const DAY = 86_400_000;

function utcDay(now: number): string {
  return new Date(Math.floor(now / DAY) * DAY).toISOString().slice(0, 10);
}

/** Flares the user bought on the UTC day of `now` (the trader's price step). */
export async function flaresBoughtToday(db: Pick<Db, "execute"> | Pick<Tx, "execute">, userId: string, now: number): Promise<number> {
  const r = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from credit_ledger
    where user_id = ${userId} and reason = 'evac_flare' and ref_id like ${`flare:${utcDay(now)}:%`}`);
  return Number(r.rows[0]?.n ?? 0);
}

export type FlareBuyResult =
  | { ok: true; applied: boolean; price: number; nextPrice: number; credits: number }
  | { ok: false; code: "bad_request" | "insufficient_credits" | "no_user"; price?: number };

/** GET /api/trader/flare: the price of the user's next flare today. */
export async function flareQuote(db: Db, userId: string, now: number): Promise<{ price: number; boughtToday: number; def: string }> {
  const n = await flaresBoughtToday(db, userId, now);
  return { price: flarePriceCr(n), boughtToday: n, def: CR_FLOW.FLARE.DEF };
}

/** POST /api/trader/flare {requestId}: one flare for CR (a replay of the same request changes nothing). */
export async function buyFlare(db: Db, userId: string, requestId: string, now: number): Promise<FlareBuyResult> {
  if (!isUuid(requestId)) return { ok: false, code: "bad_request" };
  return db.transaction(async (tx) => {
    // The user row first (credit() takes the same lock): two buys of one player serialize, so the second
    // pays the next step.
    const me = await tx.execute<{ credits: string }>(sql`select credits from users where id = ${userId} for update`);
    if (!me.rows[0]) return { ok: false, code: "no_user" } as const;
    const replay = await tx.execute<{ delta: string }>(sql`
      select delta from credit_ledger where user_id = ${userId} and reason = 'evac_flare' and ref_id like ${`flare:%:${requestId}`}`);
    const n = await flaresBoughtToday(tx, userId, now);
    if (replay.rows[0]) {
      const price = -Number(replay.rows[0].delta);
      return { ok: true, applied: false, price, nextPrice: flarePriceCr(n), credits: Number(me.rows[0].credits) } as const;
    }
    const price = flarePriceCr(n);
    const c = await credit(tx, userId, -price, "evac_flare", `flare:${utcDay(now)}:${requestId}`);
    if (!c.ok) return { ok: false, code: c.code, price } as const;
    await addStack(tx, userId, EVAC_FLARE_DEF, 1);
    return { ok: true, applied: true, price, nextPrice: flarePriceCr(n + 1), credits: c.balance } as const;
  });
}

/**
 * POST /api/world/evac (host, HMAC): one paid extract of the room's tile cycle starts. Refused when the
 * cycle's EVAC.PAID_PER_CYCLE are used (`used_up`) or the room is not a running T2 tile room, or the entry
 * is not an active session of it (`unknown`). Idempotent by `useId`: a retry of a channel already counted
 * answers `ok` with what is left and counts nothing (the unique tile_evac_uses.use_id backs it up).
 */
export async function useEvac(db: Db, req: EvacUseRequest, now: number): Promise<EvacUseResponse> {
  if (!isUuid(req.useId)) return { status: "unknown", left: 0 };
  return db.transaction(async (tx) => {
    const r = await tx.execute<{ world_id: string; tile_key: string; tile_cycle: number; layout_id: string | null; kind: string; status: string }>(sql`
      select world_id, tile_key, tile_cycle, layout_id, kind, status from raids where match_id = ${req.matchId} for no key update`);
    const row = r.rows[0];
    if (!row || row.kind !== "tile" || row.status !== "running") return { status: "unknown", left: 0 };
    // Only T2 has the paid extract (HW §8.1: T1 free ones, T3/T4 none).
    let tier: number | null = null;
    try {
      tier = layoutTile(hexLayout(row.layout_id ?? undefined), row.tile_key)?.tier ?? null;
    } catch {
      tier = null;
    }
    if (tier !== 2) return { status: "unknown", left: 0 };
    const count = async () => {
      const used = await tx.execute<{ n: number }>(sql`
        select count(*)::int as n from tile_evac_uses where world_id = ${row.world_id} and tile_key = ${row.tile_key} and tile_cycle = ${row.tile_cycle}`);
      return Number(used.rows[0]?.n ?? 0);
    };
    const again = await tx.execute<{ match_id: string; entry_id: string; user_id: string }>(sql`
      select match_id, entry_id, user_id from tile_evac_uses where use_id = ${req.useId}`);
    if (again.rows[0]) {
      // A retry is the same channel: same room, entry and user (anything else with a known use id gets nothing).
      const a = again.rows[0];
      const same = a.match_id === req.matchId && a.entry_id === req.entryId && String(a.user_id).toLowerCase() === String(req.userId).toLowerCase();
      return same ? { status: "ok", left: Math.max(0, EVAC.PAID_PER_CYCLE - (await count())) } : { status: "unknown", left: 0 };
    }
    const e = await tx.execute<{ n: number }>(sql`
      select count(*)::int as n from raid_entries
      where entry_id = ${req.entryId} and user_id = ${req.userId} and match_id = ${req.matchId} and status = 'active'`);
    if (Number(e.rows[0]?.n ?? 0) === 0) return { status: "unknown", left: 0 };
    const n = await count();
    if (n >= EVAC.PAID_PER_CYCLE) return { status: "used_up", left: 0 };
    await tx.execute(sql`
      insert into tile_evac_uses (world_id, tile_key, tile_cycle, match_id, entry_id, user_id, use_id, at)
      values (${row.world_id}, ${row.tile_key}, ${row.tile_cycle}, ${req.matchId}, ${req.entryId}, ${req.userId}, ${req.useId}, ${new Date(now)})`);
    return { status: "ok", left: EVAC.PAID_PER_CYCLE - n - 1 };
  });
}

/** Paid extracts left on (world, tile, cycle): raids/open answers it (a reopen keeps the count). */
export async function evacLeft(db: Pick<Db, "execute"> | Pick<Tx, "execute">, worldId: string, tileKey: string, tileCycle: number): Promise<number> {
  const used = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from tile_evac_uses where world_id = ${worldId} and tile_key = ${tileKey} and tile_cycle = ${tileCycle}`);
  return Math.max(0, EVAC.PAID_PER_CYCLE - Number(used.rows[0]?.n ?? 0));
}
