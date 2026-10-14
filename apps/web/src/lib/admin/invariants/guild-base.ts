import { sql } from "drizzle-orm";
import { countAndSample, type CheckDef } from "./check";

/**
 * WP-12 (migration 038, GS §4–§5): the guild base and membership stay consistent —
 * - every item in state guild_store has exactly one guild_storage row, and every unique row names an item
 *   in guild_store (an item never sits in a guild storage and a stash at once; it went through it clean = false);
 * - every current guild member has an open history span in that guild, and no open span outlives its
 *   membership (holders.ts / WP-11's score and WP-16's prizes read the spans).
 * Sample ids: item ids, `span:<user>` for a membership without its span (or the reverse).
 */
export const guildBaseCheck: CheckDef = {
  key: "guild_base",
  title: "База гильдии: вещи склада гильдии на своих местах, у каждого участника открыт промежуток истории",
  run: (tx) =>
    countAndSample(
      tx,
      sql`
      select i.id::text as id from items i left join guild_storage s on s.item_id = i.id
      where i.state = 'guild_store' and (s.id is null or i.owner_id is not null or i.clean)
      union all
      select s.item_id::text from guild_storage s left join items i on i.id = s.item_id
      where s.item_id is not null and (i.id is null or i.state <> 'guild_store')
      union all
      select 'span:' || m.user_id::text from guild_members m
      where not exists (select 1 from guild_member_history h where h.user_id = m.user_id and h.guild_id = m.guild_id and h.ended_at is null)
      union all
      select 'span:' || h.user_id::text from guild_member_history h
      where h.ended_at is null and not exists (select 1 from guild_members m where m.user_id = h.user_id and m.guild_id = h.guild_id)`,
    ),
};
