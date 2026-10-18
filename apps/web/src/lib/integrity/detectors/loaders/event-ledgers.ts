import { sql } from "drizzle-orm";
import type { EventPair, EventRound, EventSide } from "@extract/shared";
import type { Db } from "../../../inventory/db";

/**
 * The EventLedgers of the resource events done in a window (WP-10, HW §9.11): world_events.summary.ledger as the room
 * posted it at DONE (lib/world/resource-events.ts finishEvent) — the input of the A-3, A-4 and A-15 loaders.
 */
export interface DoneLedger {
  eventId: string;
  kind: string;
  cap: number;
  doneAt: number;
  sides: EventSide[];
  pairs: EventPair[];
  rounds: EventRound[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A side key that is a guild (HW §9.4: a guild side is keyed by its guild id; solo and party keys are not). */
export const isGuildSide = (side: string): boolean => UUID.test(side);

export async function doneLedgers(db: Pick<Db, "execute">, from: Date, to: Date, guilds?: readonly string[]): Promise<DoneLedger[]> {
  const only = guilds?.filter((g) => UUID.test(g)) ?? null;
  if (only && only.length === 0) return [];
  // The DONE-time run (ctx.guilds): only the events those guilds were a side of (world_event_participants.guild_id).
  const scope = only
    ? sql`and id in (select event_id from world_event_participants where guild_id in (${sql.join(only.map((g) => sql`${g}::uuid`), sql`, `)}))`
    : sql``;
  const r = await db.execute<{ id: string; kind: string; cap: number; done_at: Date | string; ledger: Record<string, unknown> | null }>(sql`
    select id::text as id, kind, cap, done_at, summary->'ledger' as ledger from world_events
    where state = 'DONE' and done_at >= ${from} and done_at <= ${to} ${scope} order by done_at, id`);
  return r.rows.map((x) => {
    const l = (x.ledger ?? {}) as { sides?: EventSide[]; pairs?: EventPair[]; rounds?: EventRound[] };
    return {
      eventId: x.id.toLowerCase(),
      kind: x.kind,
      cap: Number(x.cap),
      doneAt: new Date(x.done_at).getTime(),
      sides: Array.isArray(l.sides) ? l.sides : [],
      pairs: Array.isArray(l.pairs) ? l.pairs : [],
      rounds: Array.isArray(l.rounds) ? l.rounds : [],
    };
  });
}
