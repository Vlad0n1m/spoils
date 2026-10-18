import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/**
 * loadout_match (docs/HEX_WORLD.md §7.6 H2, WP-8): a session's loadout is in the room where the session is —
 * `loadouts.match_id = raid_entries.match_id` for every active entry whose loadout is in the raid (a hop's commit
 * moves both in one transaction). Sample ids: the entry ids.
 */
export const loadoutMatchCheck: CheckDef = {
  key: "loadout_match",
  title: "Лоадаут в той комнате, где сессия (loadouts.match_id = raid_entries.match_id, HW §7.6 H2)",
  run: (tx) =>
    countAndSample(
      tx,
      sql`select e.entry_id as id from raid_entries e join loadouts l on l.id = e.loadout_id
        where e.status = 'active' and l.status = 'in_raid' and l.match_id is distinct from e.match_id`,
    ),
};
