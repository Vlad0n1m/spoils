/**
 * The daily guild ration and the base's fuel (WP-12; docs/GUILD_SEASON_RULES.md §4.4 B-4, B-5): once a UTC
 * day, personally, a member claims ammo of their gun for BASE.RATION.AMMO_CR at trader prices + a bandage
 * (≤ 150 CR-eq, the same on every level). Everything at once: the base is not asleep (its oil pays the
 * level's oil per ration, from L1), tenure in the guild ≥ 24 h, account ≥ 72 h, level ≥ 5, a counted
 * session (≥ 8 min on the map) in the last 24 h. The oil burns at the claim; without it the base sleeps
 * ("Asleep — donate oil") and keeps its level, store and slots.
 * The ration lands in the stash as `ration_*` stacks (bound: no trader, market or guild storage takes
 * them; in a raid the game server keeps them from dropping and from the body — @extract/shared item-defs).
 */
import { sql } from "drizzle-orm";
import { BASE, baseAsleep, baseLevel, rationDecision, rationKit, type AmmoType, type RationDeny } from "@extract/shared";
import type { Db } from "../inventory/db";
import { addStack } from "../inventory/transition";
import { lockUsers, ms, type Q } from "../social/common";
import { addStoreBp, lockBase, logBase } from "./base";
import { tenureOf } from "./holders";
import { lockLiveGuild, memberRow } from "./members";
import type { GuildErrCode } from "./types";

const dayOf = (now: number) => new Date(now).toISOString().slice(0, 10);

const RATION_ERR: Readonly<Record<RationDeny, GuildErrCode>> = {
  asleep: "ration_asleep",
  claimed: "ration_claimed",
  tenure: "ration_tenure",
  account_age: "ration_account_age",
  level: "ration_level",
  no_session: "ration_session",
};

export function isRationAmmo(v: unknown): v is AmmoType {
  return typeof v === "string" && (BASE.RATION.AMMO as readonly string[]).includes(v);
}

/** B-4 for `userId` in `guildId` now (null = they can claim). `oilBp` — the store's oil, `level` — the base level. */
export async function rationCheck(
  q: Q,
  userId: string,
  guildId: string,
  level: number,
  oilBp: number,
  now: number,
  /** The caller's tenure in the guild when already read (the base read reads the spans once); read here otherwise. */
  tenureMs?: number,
): Promise<RationDeny | null> {
  const u = await q.execute<{ level: number; created_at: Date | string; claimed: boolean; session: boolean }>(sql`
    select u.level, u.created_at,
      exists (select 1 from guild_rations r where r.user_id = u.id and r.day = ${dayOf(now)}::date) as claimed,
      exists (select 1 from raid_exits x where x.user_id = u.id and not x.guest and x.on_map_ms >= ${BASE.RATION.SESSION_MIN_MS}
        and x.at > ${new Date(now - BASE.RATION.SESSION_WITHIN_MS)} and x.at <= ${new Date(now)}) as session
    from users u where u.id = ${userId}::uuid`);
  const x = u.rows[0];
  if (!x) return "level";
  return rationDecision({
    asleep: baseAsleep(oilBp, level),
    claimedToday: Boolean(x.claimed),
    tenureMs: tenureMs ?? (await tenureOf(q, userId, guildId, 0, now)),
    accountAgeMs: now - (ms(x.created_at) ?? now),
    level: Number(x.level),
    recentSession: Boolean(x.session),
  });
}

/**
 * POST /api/guild/base/ration: claims today's ration with the kit of `ammo` — under the user lock, the
 * guild and base row locks and the oil row lock, so a double click claims once and two members never
 * burn the same last oil. Returns the stacks put in the stash.
 */
export async function claimRation(
  db: Db,
  me: string,
  ammo: unknown,
  now: number,
): Promise<{ ok: true; kit: Array<{ def: string; qty: number }> } | { ok: false; code: GuildErrCode }> {
  const self = me.toLowerCase();
  if (!isRationAmmo(ammo)) return { ok: false, code: "bad_kit" };
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId) return { ok: false, code: "no_guild" } as const;
    const level = await lockBase(tx, m.guildId);
    const oil = await tx.execute<{ bp: string | number }>(sql`
      select bp from guild_base_store where guild_id = ${m.guildId}::uuid and resource = 'oil' for update`);
    const oilBp = Number(oil.rows[0]?.bp ?? 0);
    const deny = await rationCheck(tx, self, m.guildId, level, oilBp, now);
    if (deny) return { ok: false, code: RATION_ERR[deny] } as const;
    const burn = baseLevel(level).oilPerRationBp;
    const ins = await tx.execute(sql`
      insert into guild_rations (user_id, day, guild_id, kit, oil_bp, at)
      values (${self}::uuid, ${dayOf(now)}::date, ${m.guildId}::uuid, ${ammo}, ${burn}, ${new Date(now)})
      on conflict (user_id, day) do nothing returning user_id`);
    if (ins.rows.length === 0) return { ok: false, code: "ration_claimed" } as const;
    if (!(await addStoreBp(tx, m.guildId, "oil", -burn, now))) throw new Error("ration: oil short under the lock");
    const kit = rationKit(ammo);
    for (const k of kit) await addStack(tx, self, k.def, k.qty);
    await logBase(tx, m.guildId, self, "ration", { kit: ammo, oilBp: burn }, now);
    return { ok: true, kit } as const;
  });
}
