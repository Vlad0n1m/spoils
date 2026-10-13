/**
 * Founding a guild for SPOILS (docs/SPOILS_ECONOMY_V2.md decision 7, «Цифры»: $10, default split 50 %
 * owner / 50 % season pool). Replaces the 5 000 CR price.
 *
 *   startGuildCreate  POST /api/guild/create: checks the caller can found a guild now (not in one, no
 *                     leave pause) and that the name and tag are free, then places an order
 *                     (guild_create_orders) with a payment intent (lib/spoils-pay createIntent, reason
 *                     `guild_create`, ref = the order id). The order holds the name and tag for the
 *                     intent's lifetime: nobody else can order them while it can still be paid (15 min,
 *                     + STARTED_GRACE_MS once the payment started), or once it is paid.
 *   grant             grantGuildCreate (guild.ts, registered in lib/spoils-pay/grants.ts) founds the
 *                     guild after the payment is confirmed, exactly once.
 *   settle            settlePaidGuildCreates (GET /api/guild): re-runs the grant of the caller's paid but
 *                     unfounded order (e.g. they had joined another guild meanwhile and left it since).
 * Name / tag races between two orders: both take the same advisory locks (name, then tag) before the
 * check and the insert.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { GUILD } from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { lockUsers } from "../social/common";
import { createIntent, getIntent, runGrant, type CreateDeps, type GrantDeps, type IntentDto } from "../spoils-pay/ledger";
import { joinDecision } from "./rules";
import { membershipOf } from "./guild";
import type { GuildErrCode } from "./types";

export const GUILD_CREATE_REASON = "guild_create";
/** A started payment keeps holding the name and tag this long after its price expired (a late landing). */
export const STARTED_GRACE_MS = 10 * 60_000;

type OrderRow = {
  id: string;
  user_id: string;
  name: string;
  tag: string;
  intent_id: string;
  status: "pending" | "paid";
  expires_at: Date | string;
  backend: string | null;
  last_signature: string | null;
};

/** The order still holds its name and tag at `now`. */
export function orderAlive(o: Pick<OrderRow, "status" | "expires_at" | "backend" | "last_signature">, now: number): boolean {
  if (o.status === "paid") return true;
  const exp = new Date(o.expires_at).getTime();
  const started = o.backend !== null || o.last_signature !== null;
  return exp > now || (started && exp + STARTED_GRACE_MS > now);
}

export type StartCreateResult = { ok: true; intent: IntentDto; name: string; tag: string } | { ok: false; code: GuildErrCode; until?: number };

async function cooldownOf(q: Tx, userId: string): Promise<number | null> {
  const r = await q.execute<{ until: Date | string }>(sql`select until from guild_cooldowns where user_id = ${userId}::uuid`);
  return r.rows[0] ? new Date(r.rows[0].until).getTime() : null;
}

/** POST /api/guild/create { name, tag } (already parsed by the route). */
export async function startGuildCreate(db: Db, me: string, name: string, tag: string, now: number, deps: CreateDeps = {}): Promise<StartCreateResult> {
  const self = me.toLowerCase();
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    const cd = await cooldownOf(tx, self);
    const err = joinDecision({ inGuild: (await membershipOf(tx, self)) !== null, cooldownUntil: cd, now, members: null });
    if (err) return { ok: false, code: err, ...(err === "cooldown" && cd ? { until: cd } : {}) } as const;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`spoils/guild-name/${name.toLowerCase()}`}, 0))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`spoils/guild-tag/${tag}`}, 0))`);

    const taken = await tx.execute<{ tag_taken: boolean; name_taken: boolean }>(sql`
      select exists (select 1 from guilds where tag = ${tag}
                       and (disbanded_at is null or disbanded_at > ${new Date(now - GUILD.TAG_HOLD_MS)})) as tag_taken,
             exists (select 1 from guilds where lower(name) = lower(${name}) and disbanded_at is null) as name_taken`);
    if (taken.rows[0]?.tag_taken) return { ok: false, code: "tag_taken" } as const;
    if (taken.rows[0]?.name_taken) return { ok: false, code: "name_taken" } as const;

    const open = await tx.execute<OrderRow>(sql`
      select o.id, o.user_id, o.name, o.tag, o.intent_id, i.status, i.expires_at, i.backend, i.last_signature
      from guild_create_orders o join spoils_intents i on i.id = o.intent_id
      where o.guild_id is null and i.status in ('pending', 'paid')
        and (o.tag = ${tag} or lower(o.name) = lower(${name}) or o.user_id = ${self}::uuid)
      order by o.created_at desc`);
    for (const o of open.rows) {
      const mine = String(o.user_id).toLowerCase() === self;
      const alive = orderAlive(o, now);
      if (!mine) {
        if (!alive) continue;
        return { ok: false, code: o.tag === tag ? "tag_taken" : "name_taken" } as const;
      }
      if (alive && o.tag === tag && o.name.toLowerCase() === name.toLowerCase()) {
        // The same order again (a retry, another device): its intent, while it can be paid.
        const it = await getIntent(tx as unknown as Db, self, String(o.intent_id));
        if (it) return { ok: true, intent: it, name: o.name, tag: o.tag } as const;
      }
      const startedOrPaid = o.status === "paid" || o.backend !== null || o.last_signature !== null;
      if (alive && startedOrPaid) return { ok: false, code: "create_pending" } as const;
      // An abandoned order of the caller (other name, or expired before any payment): let it go.
      await tx.execute(sql`
        update spoils_intents set status = 'cancelled', updated_at = ${new Date(now)}
        where id = ${o.intent_id}::uuid and status = 'pending' and backend is null and last_signature is null`);
    }

    const orderId = randomUUID();
    const intent = await createIntent(tx as unknown as Db, { userId: self, reason: GUILD_CREATE_REASON, refId: orderId, usdCents: GUILD.CREATE_USD_CENTS }, deps);
    await tx.execute(sql`
      insert into guild_create_orders (id, user_id, intent_id, name, tag, created_at)
      values (${orderId}::uuid, ${self}::uuid, ${intent.id}::uuid, ${name}, ${tag}, ${new Date(now)})`);
    return { ok: true, intent, name, tag } as const;
  });
}

/** GET /api/guild: founds the caller's paid orders whose grant failed earlier (once possible). */
export async function settlePaidGuildCreates(db: Db, me: string, deps: GrantDeps = {}): Promise<void> {
  const r = await db.execute<{ intent_id: string }>(sql`
    select o.intent_id from guild_create_orders o join spoils_intents i on i.id = o.intent_id
    where o.user_id = ${me.toLowerCase()}::uuid and o.guild_id is null and i.status = 'paid' limit 3`);
  for (const x of r.rows) {
    if ((await membershipOf(db, me.toLowerCase())) !== null) return;
    await runGrant(db, String(x.intent_id), deps).catch((e) => console.error("[guild] create grant retry", e));
  }
}
