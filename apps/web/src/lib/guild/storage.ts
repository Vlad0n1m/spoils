/**
 * The guild's shared storage (WP-12; docs/GUILD_SEASON_RULES.md §4.5 B-6, decision of 13.10): a member with
 * tenure ≥ 24 h puts a stash item in (a unique: items.state 'guild_store', owner NULL, a guild_storage row;
 * a stack of ammo / meds / grenades: one row per def); an officer takes without a limit, a member up to
 * BASE.STORAGE.MEMBER_TAKE_PER_DAY items a UTC day (a stack take is one item, at most one slot of it).
 * Bound items and guild rations never go in. Anything that went through the storage is items.clean = false
 * forever — never "found" (P-2) — and a resource from it scores 0 (WP-10, `foreign_resource`). Slots by
 * the base level (BASE.LEVELS storageSlots). Every move is in the journal the whole guild sees.
 */
import { sql } from "drizzle-orm";
import { itemDef, storageDepositDecision, storageSlotsFor, storageTakeDecision, type StorageDeny } from "@extract/shared";
import type { Db } from "../inventory/db";
import { addStack, applyMove, isUuid, lockItem, takeStack } from "../inventory/transition";
import { lockUsers, ms, type Q } from "../social/common";
import { lockBase, logBase } from "./base";
import { tenureOf } from "./holders";
import { lockLiveGuild, memberRow } from "./members";
import { isOfficer } from "./rules";
import type { GuildErrCode, GuildStorageRowDto } from "./types";

const STORAGE_ERR: Readonly<Record<StorageDeny, GuildErrCode>> = {
  tenure: "storage_tenure",
  bound: "storage_bound",
  full: "storage_full",
  take_limit: "storage_take_limit",
  not_officer_take: "storage_take_limit",
};

/**
 * Stash stacks the storage takes: ammo, meds, grenades. An allowlist, not "anything but junk": a stash stack
 * carries no `clean` flag, so a new kind of stack needs its own bookkeeping first. Handoff to WP-10 (plan
 * line "переход единицы в guild_store ставит resource_units.clean = false"): resource units are not stash
 * stacks today (WP-10 keeps them as resource_units rows, state in_stash), so the storage takes none. If they
 * ever become stash stacks, `resource` goes here in the same change that marks the moved units
 * resource_units.clean = false on the deposit — otherwise a withdrawn resource would lose its storage history
 * and score at the donation (GS §4.5, `foreign_resource`).
 */
const STACK_CATS: ReadonlySet<string> = new Set(["ammo", "med", "throwable"]);

const dayStart = (now: number) => Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate());

/** The guild's storage, uniques first then stacks, newest first. */
export async function storageRows(q: Q, guildId: string): Promise<GuildStorageRowDto[]> {
  const r = await q.execute<{
    id: number;
    item_id: string | null;
    def_id: string;
    qty: number;
    rarity: number | null;
    durability: number | null;
    nickname: string | null;
    deposited_at: Date | string;
  }>(sql`
    select s.id, s.item_id::text as item_id, s.def_id, s.qty, i.rarity, i.durability, u.nickname, s.deposited_at
    from guild_storage s left join items i on i.id = s.item_id left join users u on u.id = s.deposited_by
    where s.guild_id = ${guildId}::uuid order by (s.item_id is null), s.deposited_at desc, s.id desc`);
  return r.rows.map((x) => ({
    id: Number(x.id),
    def: x.def_id,
    name: itemDef(x.def_id)?.name ?? x.def_id,
    qty: Number(x.qty),
    itemId: x.item_id,
    rarity: Number(x.rarity ?? itemDef(x.def_id)?.rarity ?? 0),
    dur: x.durability === null ? null : Number(x.durability),
    by: x.nickname ?? "",
    at: ms(x.deposited_at) ?? 0,
  }));
}

/** Slots the rows take (a unique 1, a stack ceil(qty / stack)). */
export function storageUsedSlots(rows: ReadonlyArray<{ def: string; qty: number; itemId: string | null }>): number {
  return rows.reduce((s, r) => s + storageSlotsFor(itemDef(r.def)?.stack ?? 1, r.itemId !== null, r.qty), 0);
}

/** Storage items `userId` took today (UTC), from the journal. */
export async function takenToday(q: Q, userId: string, now: number): Promise<number> {
  const r = await q.execute<{ n: number }>(sql`
    select count(*)::int as n from guild_base_log
    where user_id = ${userId}::uuid and kind = 'withdraw' and at >= ${new Date(dayStart(now))} and at <= ${new Date(now)}`);
  return Number(r.rows[0]?.n ?? 0);
}

/** Tenure of `userId` in `guildId` up to now (all its spans: a kick and a return do not reset it). */
export function tenureNow(q: Q, userId: string, guildId: string, now: number): Promise<number> {
  return tenureOf(q, userId, guildId, 0, now);
}

/** What the caller could deposit: unbound uniques in the stash and stacks of STACK_CATS that are not rations. */
export async function depositCandidates(q: Q, userId: string): Promise<Array<{ itemId: string | null; def: string; name: string; qty: number; rarity: number }>> {
  const u = await q.execute<{ id: string; def_id: string; rarity: number }>(sql`
    select id::text as id, def_id, rarity from items where owner_id = ${userId}::uuid and state = 'in_stash' and not bound
    order by rarity desc, def_id, id limit 100`);
  const st = await q.execute<{ def_id: string; qty: number }>(sql`
    select def_id, qty from stash_stacks where user_id = ${userId}::uuid and qty > 0 order by def_id`);
  return [
    ...u.rows.map((x) => ({ itemId: x.id, def: x.def_id, name: itemDef(x.def_id)?.name ?? x.def_id, qty: 1, rarity: Number(x.rarity) })),
    ...st.rows
      .filter((x) => {
        const d = itemDef(x.def_id);
        return d !== undefined && !d.ration && STACK_CATS.has(d.cat);
      })
      .map((x) => ({ itemId: null, def: x.def_id, name: itemDef(x.def_id)!.name, qty: Number(x.qty), rarity: itemDef(x.def_id)!.rarity })),
  ];
}

export type StorageInput = { itemId: string } | { def: string; qty: number };

type StorageResult = { ok: true; name: string; qty: number } | { ok: false; code: GuildErrCode };

/**
 * POST /api/guild/storage/deposit: `{ itemId }` (a unique of the caller's stash) or `{ def, qty }` (a stash
 * stack). Under the user, guild and base locks: tenure, not bound, not a ration, within the slots.
 */
export async function depositToStorage(db: Db, me: string, input: StorageInput, now: number): Promise<StorageResult> {
  const self = me.toLowerCase();
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId) return { ok: false, code: "no_guild" } as const;
    const level = await lockBase(tx, m.guildId);
    const rows = await storageRows(tx, m.guildId);
    const used = storageUsedSlots(rows);
    const tenure = await tenureNow(tx, self, m.guildId, now);
    if ("itemId" in input) {
      if (!isUuid(input.itemId)) return { ok: false, code: "storage_gone" } as const;
      const it = await lockItem(tx, input.itemId);
      if (!it || it.state !== "in_stash" || it.ownerId?.toLowerCase() !== self) return { ok: false, code: "storage_gone" } as const;
      const deny = storageDepositDecision({ tenureMs: tenure, bound: it.bound, usedSlots: used, addSlots: 1, level });
      if (deny) return { ok: false, code: STORAGE_ERR[deny] } as const;
      const row = await tx.execute<{ id: number }>(sql`
        insert into guild_storage (guild_id, item_id, def_id, qty, deposited_by, deposited_at)
        values (${m.guildId}::uuid, ${it.id}::uuid, ${it.defId}, 1, ${self}::uuid, ${new Date(now)}) returning id`);
      await applyMove(tx, it, { state: "guild_store", ownerId: null }, { reason: "guild_deposit", refId: `gs:${row.rows[0]!.id}` });
      await tx.execute(sql`update items set clean = false where id = ${it.id}::uuid`);
      await logBase(tx, m.guildId, self, "deposit", { def: it.defId, qty: 1, itemId: it.id }, now);
      return { ok: true, name: itemDef(it.defId)?.name ?? it.defId, qty: 1 } as const;
    }
    const d = itemDef(input.def);
    if (!d || d.unique || !STACK_CATS.has(d.cat) || !Number.isSafeInteger(input.qty) || input.qty <= 0) return { ok: false, code: "storage_gone" } as const;
    if (d.ration) return { ok: false, code: "storage_bound" } as const;
    const cur = rows.find((r) => r.itemId === null && r.def === d.id);
    const add = storageSlotsFor(d.stack, false, (cur?.qty ?? 0) + input.qty) - storageSlotsFor(d.stack, false, cur?.qty ?? 0);
    const deny = storageDepositDecision({ tenureMs: tenure, bound: false, usedSlots: used, addSlots: add, level });
    if (deny) return { ok: false, code: STORAGE_ERR[deny] } as const;
    if (!(await takeStack(tx, self, d.id, input.qty))) return { ok: false, code: "storage_gone" } as const;
    await tx.execute(sql`
      insert into guild_storage (guild_id, item_id, def_id, qty, deposited_by, deposited_at)
      values (${m.guildId}::uuid, null, ${d.id}, ${input.qty}, ${self}::uuid, ${new Date(now)})
      on conflict (guild_id, def_id) where item_id is null
      do update set qty = guild_storage.qty + excluded.qty, deposited_by = excluded.deposited_by, deposited_at = excluded.deposited_at`);
    await logBase(tx, m.guildId, self, "deposit", { def: d.id, qty: input.qty }, now);
    return { ok: true, name: d.name, qty: input.qty } as const;
  });
}

/**
 * POST /api/guild/storage/withdraw: `{ id, qty? }` — a storage row of the caller's guild into their stash.
 * Officers take anything; a member up to BASE.STORAGE.MEMBER_TAKE_PER_DAY items a UTC day, a stack at most
 * one slot (its stack size) per take.
 */
export async function withdrawFromStorage(db: Db, me: string, input: { id: number; qty?: number }, now: number): Promise<StorageResult> {
  const self = me.toLowerCase();
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId) return { ok: false, code: "no_guild" } as const;
    const officer = isOfficer(mine.role);
    const deny = storageTakeDecision({ officer, takenToday: officer ? 0 : await takenToday(tx, self, now) });
    if (deny) return { ok: false, code: STORAGE_ERR[deny] } as const;
    const r = await tx.execute<{ id: number; item_id: string | null; def_id: string; qty: number }>(sql`
      select id, item_id::text as item_id, def_id, qty from guild_storage where id = ${input.id} and guild_id = ${m.guildId}::uuid for update`);
    const row = r.rows[0];
    if (!row) return { ok: false, code: "storage_gone" } as const;
    const d = itemDef(row.def_id);
    if (row.item_id) {
      const it = await lockItem(tx, row.item_id);
      if (!it || it.state !== "guild_store") throw new Error(`guild storage ${row.id}: item ${row.item_id} is not in the store`);
      await tx.execute(sql`delete from guild_storage where id = ${row.id}`);
      await applyMove(tx, it, { state: "in_stash", ownerId: self }, { reason: "guild_withdraw", refId: `gs:${row.id}` });
      await logBase(tx, m.guildId, self, "withdraw", { def: row.def_id, qty: 1, itemId: row.item_id }, now);
      return { ok: true, name: d?.name ?? row.def_id, qty: 1 } as const;
    }
    const want = input.qty === undefined ? Number(row.qty) : input.qty;
    if (!Number.isSafeInteger(want) || want <= 0 || want > Number(row.qty)) return { ok: false, code: "storage_gone" } as const;
    const qty = officer ? want : Math.min(want, d?.stack ?? 1);
    if (qty === Number(row.qty)) await tx.execute(sql`delete from guild_storage where id = ${row.id}`);
    else await tx.execute(sql`update guild_storage set qty = qty - ${qty} where id = ${row.id}`);
    await addStack(tx, self, row.def_id, qty);
    await logBase(tx, m.guildId, self, "withdraw", { def: row.def_id, qty }, now);
    return { ok: true, name: d?.name ?? row.def_id, qty } as const;
  });
}
