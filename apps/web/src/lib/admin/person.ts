import { sql, type SQL } from "drizzle-orm";
import { countedActorUnless } from "./exclude";

/**
 * One human = one "person" in the player metrics (Vlad 13.10). An actor (raid_entries.user_id,
 * activity_days.actor_id…) is a users.id or a guest session id; the person is the account at the end
 * of its merge chain (users.merged_into, lib/account/merged.ts):
 * - an account → the end of its merge chain;
 * - a guest an account was registered from (users.guest_origin) → that account's person;
 * - any other guest → itself.
 * The SQL helper and resolvePersons (its mirror for the backfill report and the tests) must agree.
 */

/**
 * The CTEs `person_chain` and `person_map(actor_id, person_id)`, for a `with recursive` list. Only
 * actors that map elsewhere or are accounts are listed; use personOf() for the fallback to itself.
 * A merge cycle (never written by the app) leaves those accounts unmapped, i.e. themselves.
 */
export const PERSON_MAP_CTES: SQL = sql`
  person_chain(id, root) as (
    select id, id from users where merged_into is null
    union all
    select u.id, c.root from users u join person_chain c on u.merged_into = c.id
  ),
  person_map(actor_id, person_id) as (
    select distinct on (actor_id) actor_id, person_id from (
      select id as actor_id, root as person_id from person_chain
      union all
      select u.guest_origin, c.root from users u join person_chain c on c.id = u.id where u.guest_origin is not null
    ) m
    order by actor_id, person_id
  )`;

/** The person of the actor in `actor`, given `pm` = person_map left-joined on it. */
export const personOf = (actor: SQL, pm = sql`pm`): SQL => sql`coalesce(${pm}.person_id, ${actor})`;

/** Our own traffic out (lib/admin/exclude.ts) on both the actor and its person, unless `include`. */
export function countedPerson(include: boolean, actor: SQL, pm = sql`pm`): SQL {
  if (include) return sql`true`;
  return sql`${countedActorUnless(false, actor)} and ${countedActorUnless(false, personOf(actor, pm))}`;
}

export interface PersonUserRow {
  id: string;
  mergedInto: string | null;
  guestOrigin: string | null;
}

/** TS mirror of PERSON_MAP_CTES: actor → person (unknown actors map to themselves). */
export function resolvePersons(users: readonly PersonUserRow[]): (actor: string) => string {
  const byId = new Map(users.map((u) => [u.id.toLowerCase(), u]));
  const root = new Map<string, string | null>();
  const rootOf = (id: string): string | null => {
    if (root.has(id)) return root.get(id)!;
    const seen = new Set<string>();
    let cur = id;
    for (;;) {
      const u = byId.get(cur);
      if (!u) break;
      if (!u.mergedInto) {
        root.set(id, cur);
        return cur;
      }
      if (seen.has(cur)) break; // a cycle: unmapped, like the SQL
      seen.add(cur);
      cur = u.mergedInto.toLowerCase();
    }
    root.set(id, null);
    return null;
  };
  const fromGuest = new Map<string, string>();
  for (const u of [...users].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    if (!u.guestOrigin) continue;
    const r = rootOf(u.id.toLowerCase());
    const g = u.guestOrigin.toLowerCase();
    if (r && (!fromGuest.has(g) || r < fromGuest.get(g)!)) fromGuest.set(g, r);
  }
  return (actor: string) => {
    const a = actor.toLowerCase();
    if (byId.has(a)) return rootOf(a) ?? a;
    return fromGuest.get(a) ?? a;
  };
}
