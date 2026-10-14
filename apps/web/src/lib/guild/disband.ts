/**
 * What a disbanding guild hands back (WP-12; docs/GUILD_SEASON_RULES.md §4.5, §4.6). Called by
 * members.ts disbandGuild inside the guild lock — every way a guild ends goes through it: the leader's
 * disband (at once or after 72 h), the last member out, an account deletion. Nobody can open a disbanded
 * guild's storage or pay for its orders any more, so without this:
 * - the shared storage (B-6) would keep its items for good: a unique in state `guild_store` with no owner, a
 *   stack nobody can take — the depositors' items lost with the guild;
 * - a design order (B-7) could still be paid after the disband and the SPOILS would buy nothing (a print
 *   still gives the member their skin, so a paid print is fine).
 * Raw SQL on purpose: members.ts imports this module, and base.ts / cosmetics.ts import members.ts.
 */
import { sql } from "drizzle-orm";
import type { Tx } from "../inventory/db";
import { addStack, applyMove, lockItem } from "../inventory/transition";

/**
 * B-6 on a disband: each storage row goes back to the member who put it there (`deposited_by`; a stack row —
 * merged from several deposits — to its latest depositor): a unique to their stash (`in_stash`, owner them;
 * it stays `clean = false`, GS §4.5), a stack onto their stash stack. A journal line per row (user_id NULL, so
 * it never counts as anyone's daily take). A row whose depositor is not a user any more stays (the nightly
 * guild_base check keeps watching it). Returns how many rows went back.
 */
export async function returnStorageOnDisband(tx: Tx, guildId: string, now: number): Promise<number> {
  const rows = await tx.execute<{ id: number; item_id: string | null; def_id: string; qty: number; to_id: string }>(sql`
    select s.id, s.item_id::text as item_id, s.def_id, s.qty, u.id::text as to_id
    from guild_storage s join users u on u.id = s.deposited_by
    where s.guild_id = ${guildId}::uuid order by s.id for update of s`);
  let n = 0;
  for (const r of rows.rows) {
    const to = r.to_id.toLowerCase();
    if (r.item_id) {
      const it = await lockItem(tx, r.item_id);
      // A broken pair (the item is not in the store): leave the row to the nightly guild_base check.
      if (!it || it.state !== "guild_store") continue;
      await applyMove(tx, it, { state: "in_stash", ownerId: to }, { reason: "guild_disband", refId: `gs:${r.id}` });
    } else {
      await addStack(tx, to, r.def_id, Number(r.qty));
    }
    await tx.execute(sql`delete from guild_storage where id = ${r.id}`);
    await tx.execute(sql`
      insert into guild_base_log (guild_id, user_id, kind, data, at)
      values (${guildId}::uuid, null, 'withdraw',
              ${JSON.stringify({ def: r.def_id, qty: Number(r.qty), ...(r.item_id ? { itemId: r.item_id } : {}), to, disband: true })}::jsonb,
              ${new Date(now)})`);
    n++;
  }
  return n;
}

/**
 * B-7 / §4.6 on a disband: the guild's pending design and print orders whose payment has not started (the intent
 * still pending, no backend chosen, no signature — the same test as the rails' own cancel) are closed: the intent
 * is cancelled (it can no longer be paid), the order is `returned`, a print's BP go back to the (archived) store.
 * An order whose payment already started stays: a print's grant still gives the member the skin; a design's grant
 * refuses a disbanded guild (cosmetics.ts grantGuildDesign: the payment stays on record for a refund). Returns how
 * many orders closed.
 */
export async function closeOrdersOnDisband(tx: Tx, guildId: string, now: number): Promise<number> {
  const at = new Date(now);
  const r = await tx.execute<{ id: string; kind: string; spend: Record<string, number> | null }>(sql`
    with cancelled as (
      update spoils_intents i set status = 'cancelled', updated_at = ${at}
      from guild_cosmetic_orders o
      where o.guild_id = ${guildId}::uuid and o.status = 'pending' and i.id = o.intent_id
        and i.status = 'pending' and i.backend is null and i.last_signature is null
      returning o.id
    )
    update guild_cosmetic_orders o set status = 'returned', closed_at = ${at}
    from cancelled c where o.id = c.id
    returning o.id::text as id, o.kind, o.spend`);
  for (const o of r.rows) {
    if (o.kind !== "print") continue;
    for (const [res, bp] of Object.entries(o.spend ?? {})) {
      if (!(Number(bp) > 0)) continue;
      await tx.execute(sql`
        insert into guild_base_store (guild_id, resource, bp, updated_at) values (${guildId}::uuid, ${res}, ${Number(bp)}, ${at})
        on conflict (guild_id, resource) do update set bp = guild_base_store.bp + excluded.bp, updated_at = excluded.updated_at`);
    }
  }
  return r.rows.length;
}
