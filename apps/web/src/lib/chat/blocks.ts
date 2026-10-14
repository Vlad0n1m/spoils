/**
 * «Block» by account (docs/HEX_WORLD.md §11.5): at most CHAT.BLOCK_MAX per account; the blocked account's
 * lines are cut on the server for the blocker (lines.ts), and neither may send the other a party invite or
 * a friend request (lib/social checks blockedEither); a block drops the pending ones between the two. Every
 * process's cached chat context of the blocker drops at once (`{blk}` on spoils_chat_ctl).
 */
import { sql } from "drizzle-orm";
import { CHAT } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { notifyCtl } from "./send";

type Q = Pick<Db, "execute"> | Pick<Tx, "execute">;

export interface BlockDto {
  nickname: string;
  at: number;
}

export type BlockError = "not_found" | "self" | "block_limit" | "not_blocked";

export async function listBlocks(q: Q, userId: string): Promise<BlockDto[]> {
  const r = await q.execute<{ nickname: string; created_at: Date | string }>(sql`
    select u.nickname, b.created_at from user_blocks b join users u on u.id = b.blocked_id
    where b.user_id = ${userId}::uuid order by b.created_at desc limit ${CHAT.BLOCK_MAX}`);
  return r.rows.map((x) => ({ nickname: x.nickname, at: new Date(x.created_at).getTime() }));
}

/** Either account blocked the other. */
export async function blockedEither(q: Q, a: string, b: string): Promise<boolean> {
  const r = await q.execute(sql`
    select 1 from user_blocks where (user_id = ${a}::uuid and blocked_id = ${b}::uuid) or (user_id = ${b}::uuid and blocked_id = ${a}::uuid) limit 1`);
  return r.rows.length > 0;
}

async function targetOf(q: Q, nickname: string): Promise<{ id: string; nickname: string } | null> {
  if (typeof nickname !== "string" || !/^[A-Za-z0-9_]{2,16}$/.test(nickname)) return null;
  const r = await q.execute<{ id: string; nickname: string }>(sql`
    select id::text as id, nickname from users where lower(nickname) = lower(${nickname}) and merged_into is null limit 1`);
  return r.rows[0] ? { id: r.rows[0].id.toLowerCase(), nickname: r.rows[0].nickname } : null;
}

export async function blockUser(db: Db, userId: string, nickname: string, now: number): Promise<{ ok: true; nickname: string } | { ok: false; error: BlockError }> {
  const me = userId.toLowerCase();
  const t = await targetOf(db, nickname);
  if (!t) return { ok: false, error: "not_found" };
  if (t.id === me) return { ok: false, error: "self" };
  const r = await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(727141, hashtext(${me}))`);
    const n = await tx.execute<{ n: number }>(sql`select count(*)::int as n from user_blocks where user_id = ${me}::uuid`);
    const already = await tx.execute(sql`select 1 from user_blocks where user_id = ${me}::uuid and blocked_id = ${t.id}::uuid`);
    if (already.rows.length === 0 && Number(n.rows[0]?.n ?? 0) >= CHAT.BLOCK_MAX) return { ok: false as const, error: "block_limit" as const };
    await tx.execute(sql`
      insert into user_blocks (user_id, blocked_id, created_at) values (${me}::uuid, ${t.id}::uuid, ${new Date(now)})
      on conflict do nothing`);
    // Pending invites and requests between the two go with the block (accepted friendships stay: removing a friend is its own action).
    await tx.execute(sql`
      delete from party_invites where (from_id = ${me}::uuid and to_id = ${t.id}::uuid) or (from_id = ${t.id}::uuid and to_id = ${me}::uuid)`);
    await tx.execute(sql`
      delete from friendships where status = 'pending'
        and user_lo = least(${me}::uuid, ${t.id}::uuid) and user_hi = greatest(${me}::uuid, ${t.id}::uuid)`);
    await notifyCtl(tx, { blk: me });
    return { ok: true as const, nickname: t.nickname };
  });
  return r;
}

export async function unblockUser(db: Db, userId: string, nickname: string): Promise<{ ok: true; nickname: string } | { ok: false; error: BlockError }> {
  const me = userId.toLowerCase();
  const t = await targetOf(db, nickname);
  if (!t) return { ok: false, error: "not_found" };
  return db.transaction(async (tx) => {
    const r = await tx.execute(sql`delete from user_blocks where user_id = ${me}::uuid and blocked_id = ${t.id}::uuid returning blocked_id`);
    if (r.rows.length === 0) return { ok: false as const, error: "not_blocked" as const };
    await notifyCtl(tx, { blk: me });
    return { ok: true as const, nickname: t.nickname };
  });
}
