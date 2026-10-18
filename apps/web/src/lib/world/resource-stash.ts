/**
 * The stash's Resources section (HW §9.8, §9.9; WP-10): the book seen as stashes — resource_stash_v (migration 036) per
 * owner, def, state, `own` and the donate deadline. A small module of its own: GET /api/stash (lib/inventory/stash.ts) reads it without the
 * resource events' imports.
 */
import { sql } from "drizzle-orm";
import { RESOURCE_KEYS, resDefId, resourceOfDef, type ResourceKey } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * One resource of the stash (HW §9.8 «секция склада Resources», GET /api/stash `resources`): the units in the stash and
 * their BP, how many of them are the owner's own (`own`: the static half of GS P-4 p. 1–2 — the deadline and the event's
 * contest decide the rest, the Donate window shows those), and the units up on the market.
 */
export interface StashResourceDto {
  resource: ResourceKey;
  def: string;
  units: number;
  bp: number;
  own: number;
  listed: number;
  /** The nearest donate deadline of the own units in the stash (P-4 p. 4, resource_stash_v.deadline_at), null — none. */
  donateBy: number | null;
}

/** The stash's resources from the book's view resource_stash_v (in_stash and listed), in RESOURCE order. */
export async function stashResources(db: Q, userId: string): Promise<StashResourceDto[]> {
  if (!uuidRe.test(userId)) return [];
  const r = await db.execute<{ def: string; state: string; own: boolean | null; units: number; bp: number; deadline_at: Date | string | null }>(sql`
    select def, state, own, units, bp, deadline_at from resource_stash_v where owner = ${userId}::uuid`);
  const by = new Map<string, StashResourceDto>();
  for (const x of r.rows) {
    const resource = resourceOfDef(x.def);
    if (!resource) continue;
    const d = by.get(x.def) ?? { resource, def: x.def, units: 0, bp: 0, own: 0, listed: 0, donateBy: null };
    if (x.state === "listed") d.listed += Number(x.units);
    else {
      d.units += Number(x.units);
      d.bp += Number(x.bp);
      if (x.own) {
        d.own += Number(x.units);
        const at = x.deadline_at === null ? null : new Date(x.deadline_at).getTime();
        if (at !== null && Number.isFinite(at)) d.donateBy = d.donateBy === null ? at : Math.min(d.donateBy, at);
      }
    }
    by.set(x.def, d);
  }
  return RESOURCE_KEYS.map((k) => by.get(resDefId(k))).filter((x): x is StashResourceDto => !!x);
}
