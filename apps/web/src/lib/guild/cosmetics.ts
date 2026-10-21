/**
 * Guild cosmetics and the workshop (WP-12; docs/GUILD_SEASON_RULES.md §4.6, B-7). Rules: @extract/shared
 * guild-base.ts (the slots a level opens, BASE.WORKSHOP, printPlan); catalog: guild-designs.ts (designs, the
 * print fee — Vlad's prices); workshop skins: economy.ts (grant "workshop"), drawn in the raid through
 * pass.ts SKIN_CODES / skinTint.
 *   designs   the leader or an officer buys a design for the guild in the store for SPOILS: a payment intent
 *             (reason guild_design, ref = a guild_cosmetic_orders id, the default splits 50/50 owner / season
 *             pool); the grant gives it to the guild (guild_designs). A design nobody priced is shown, not
 *             sold. One live order per guild and design: a second buyer is refused while the first can pay.
 *   slots     the leader or an officer wears an owned design in a slot the base level opened (guild_slots),
 *             or clears it. The look (guildLooks) shows on /g/<TAG>, in the guild tab and the Join list; the
 *             raid draws the extract animation and the tag colour with the hex-world client (WP-9).
 *   workshop  the leader or an officer prints a workshop skin for a member (themselves included): the BP
 *             leave the base store at the start (printPlan: fullest first, oil last, the week of ration oil
 *             kept) and are held by the order; the print fee is a payment intent (reason guild_print); the
 *             grant gives the skin to the member (pass_unlocks 'workshop' — bound to them, worn like any skin).
 *             An intent that dies unpaid gives the BP back (returnDeadOrders: the base read, the guild-pending
 *             cron). No print while the fee is not set.
 * Every step writes the base journal (guild_base_log design / equip / print). Looks only: no power, no points.
 */
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  BASE,
  GUILD_PRINT_FEE_USD_CENTS,
  cosmeticDef,
  designOffLabel,
  designOnSale,
  guildDesign,
  guildSlots,
  printBp,
  printCostLabel,
  printDenyLabel,
  printPlan,
  rationOilBp,
  slotDesigns,
  slotOpen,
  slotOpensLabel,
  workshopLabel,
  workshopSkins,
  workshopTier,
  type GuildSlot,
  type PrintDeny,
  type ResourceKey,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { createIntent, getIntent, type CreateDeps, type IntentDto } from "../spoils-pay/ledger";
import type { GrantIntent } from "../spoils-pay/grants";
import { seasonNow, type SeasonInfo } from "../season/config";
import { findUserByNickname, lockUsers, type Q } from "../social/common";
import { addStoreBp, baseParams, lockBase, logBase, readStore } from "./base";
import { lockLiveGuild, memberRow, systemLine } from "./members";
import { isOfficer } from "./rules";
import type { GuildCosmeticsDto, GuildErrCode, GuildLookDto } from "./types";

export const GUILD_DESIGN_REASON = "guild_design";
export const GUILD_PRINT_REASON = "guild_print";

export type CosmeticResult<T extends object = object> = ({ ok: true } & T) | { ok: false; code: GuildErrCode };

const PRINT_ERR: Readonly<Record<PrintDeny, GuildErrCode>> = {
  workshop: "print_workshop",
  fee: "print_fee",
  owned: "print_owned",
  bp: "not_enough_bp",
  oil_reserve: "oil_reserve",
};

// ---------------------------------------------------------------------------- the look (what the guild wears)

const EMPTY_LOOK: GuildLookDto = { tagColor: null, tagFrame: null, emblem: null, flag: null, banner: null, extractAnim: null, baseLook: null };

/** The look of one guild from its worn designs (slot → design id). */
export function lookOf(worn: ReadonlyMap<string, string>): GuildLookDto {
  const d = (slot: GuildSlot) => {
    const id = worn.get(slot);
    const x = id ? guildDesign(id) : null;
    return x && x.slot === slot ? x : null;
  };
  const tag = d("tag_color");
  const frame = d("tag_frame");
  const emblem = d("emblem");
  const flag = d("flag");
  const banner = d("banner");
  const ext = d("extract_anim");
  const base = d("base_look");
  return {
    tagColor: tag?.hex ?? null,
    tagFrame: frame?.style ? { hex: frame.hex, style: frame.style } : null,
    emblem: emblem?.glyph ? { hex: emblem.hex, glyph: emblem.glyph } : null,
    flag: flag?.pattern ? { hex: flag.hex, hex2: flag.hex2 ?? flag.hex, pattern: flag.pattern } : null,
    banner: banner?.pattern ? { hex: banner.hex, hex2: banner.hex2 ?? banner.hex, pattern: banner.pattern } : null,
    extractAnim: ext?.name ?? null,
    baseLook: base ? { name: base.name, icon: base.art === false ? null : (base.icon ?? null) } : null,
  };
}

/** The looks of many guilds (guild id → look; guilds wearing nothing get the empty look). */
export async function guildLooks(q: Q, guildIds: readonly string[]): Promise<Map<string, GuildLookDto>> {
  const ids = [...new Set(guildIds.map((g) => g.toLowerCase()))];
  const out = new Map<string, GuildLookDto>(ids.map((g) => [g, EMPTY_LOOK]));
  if (ids.length === 0) return out;
  const r = await q.execute<{ guild_id: string; slot: string; design_id: string }>(sql`
    select guild_id::text as guild_id, slot, design_id from guild_slots where guild_id = any(${`{${ids.join(",")}}`}::uuid[])`);
  const by = new Map<string, Map<string, string>>();
  for (const x of r.rows) {
    const g = x.guild_id.toLowerCase();
    if (!by.has(g)) by.set(g, new Map());
    by.get(g)!.set(x.slot, x.design_id);
  }
  for (const [g, worn] of by) out.set(g, lookOf(worn));
  return out;
}

export async function guildLook(q: Q, guildId: string): Promise<GuildLookDto> {
  return (await guildLooks(q, [guildId])).get(guildId.toLowerCase()) ?? EMPTY_LOOK;
}

// ---------------------------------------------------------------------------- orders and their intents

type OrderRow = {
  id: string;
  user_id: string;
  kind: "design" | "print";
  item_id: string;
  target_id: string | null;
  intent_id: string;
  spend: Record<string, number>;
  status: "pending" | "done" | "returned";
  i_status: string;
  expires_at: Date | string;
  backend: string | null;
  last_signature: string | null;
};

/** The guild's pending orders with their intents (`forUpdate` locks the order rows). */
async function pendingOrders(q: Q, guildId: string, forUpdate = false): Promise<OrderRow[]> {
  const r = await q.execute<OrderRow>(sql`
    select o.id::text as id, o.user_id::text as user_id, o.kind, o.item_id, o.target_id::text as target_id,
      o.intent_id::text as intent_id, o.spend, o.status, i.status as i_status, i.expires_at, i.backend, i.last_signature
    from guild_cosmetic_orders o join spoils_intents i on i.id = o.intent_id
    where o.guild_id = ${guildId}::uuid and o.status = 'pending' order by o.created_at
    ${forUpdate ? sql`for update of o` : sql``}`);
  return r.rows;
}

/** A started payment keeps an order alive this long after its price expired (a late landing). */
const STARTED_GRACE_MS = 10 * 60_000;

/** The order's intent can still be paid at `now` (or is paid). */
function orderAlive(o: { status: "pending" | "paid"; expires_at: Date | string; backend: string | null; last_signature: string | null }, now: number): boolean {
  if (o.status === "paid") return true;
  const exp = new Date(o.expires_at).getTime();
  const started = o.backend !== null || o.last_signature !== null;
  return exp > now || (started && exp + STARTED_GRACE_MS > now);
}

/** An order's intent can still be paid (or is paid and delivering): it holds the design / the printed BP. */
function live(o: OrderRow, now: number): boolean {
  if (o.i_status === "granted") return true;
  if (o.i_status === "cancelled" || o.i_status === "refund_owed") return false;
  return orderAlive({ status: o.i_status === "paid" ? "paid" : "pending", expires_at: o.expires_at, backend: o.backend, last_signature: o.last_signature }, now);
}

/**
 * Inside the guild lock: orders whose intent died unpaid (expired, cancelled, refunded) close as `returned`;
 * a print gives its BP back to the base store, with a journal line. Returns how many.
 */
async function returnDeadInGuild(tx: Tx, guildId: string, now: number): Promise<number> {
  let n = 0;
  for (const o of await pendingOrders(tx, guildId, true)) {
    if (live(o, now)) continue;
    if (o.kind === "print") {
      for (const [r, bp] of Object.entries(o.spend ?? {})) await addStoreBp(tx, guildId, r as ResourceKey, Number(bp), now);
      await logBase(tx, guildId, o.user_id, "print", { skin: o.item_id, returned: true, spend: o.spend }, now);
    }
    await tx.execute(sql`update guild_cosmetic_orders set status = 'returned', closed_at = ${new Date(now)} where id = ${o.id}::uuid`);
    n++;
  }
  return n;
}

/**
 * Orders of dead intents give their BP back (one guild, or every guild with a pending order): the base read
 * and the guild-pending cron. Each guild in its own transaction under its lock. Returns how many closed.
 */
export async function returnDeadOrders(db: Db, now: number, guildId: string | null = null): Promise<number> {
  // The cron: only guilds with an order whose intent can still die. A paid intent whose grant keeps failing
  // (guild_disbanded, design_owned: on record for a refund) leaves its order pending for good; without the filter
  // such guilds would fill the 500 and starve the rest.
  const gs = guildId
    ? [guildId.toLowerCase()]
    : (
        await db.execute<{ guild_id: string }>(sql`
          select distinct o.guild_id::text as guild_id from guild_cosmetic_orders o join spoils_intents i on i.id = o.intent_id
          where o.status = 'pending' and i.status not in ('paid', 'granted') limit 500`)
      ).rows.map((x) => x.guild_id);
  let n = 0;
  for (const g of gs) {
    // The base read runs this on every poll: lock and write only when an order is dead now (one query otherwise,
    // also while a live order waits for its payment).
    if (!(await pendingOrders(db, g)).some((o) => !live(o, now))) continue;
    n += await db.transaction(async (tx) => {
      await tx.execute(sql`select 1 from guilds where id = ${g}::uuid for update`);
      return returnDeadInGuild(tx, g, now);
    });
  }
  return n;
}

// ---------------------------------------------------------------------------- B-7 designs

/**
 * POST /api/guild/design/buy `{ design }`: the leader or an officer starts buying a design for the guild — an
 * order and its payment intent (the client pays it with PayBox). The same caller's live order for the design
 * comes back (a retry, another device); someone else's live order refuses (cosmetic_pending).
 */
export async function startDesignBuy(
  db: Db,
  me: string,
  designId: string,
  now: number,
  deps: CreateDeps & { usdCents?: number | null } = {},
): Promise<CosmeticResult<{ intent: IntentDto; name: string }>> {
  const self = me.toLowerCase();
  const found = guildDesign(designId);
  if (!found) return { ok: false, code: "design_unknown" };
  // `usdCents`: a price in place of the catalog's (tests; the catalog carries Vlad's prices).
  const d = deps.usdCents === undefined ? found : { ...found, usdCents: deps.usdCents };
  if (!designOnSale(d)) return { ok: false, code: "design_off_sale" };
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  if (!isOfficer(m.role)) return { ok: false, code: "not_officer" };
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId || !isOfficer(mine.role)) return { ok: false, code: "not_officer" } as const;
    await returnDeadInGuild(tx, m.guildId, now);
    const owned = await tx.execute(sql`select 1 from guild_designs where guild_id = ${m.guildId}::uuid and design_id = ${d.id}`);
    if (owned.rows.length > 0) return { ok: false, code: "design_owned" } as const;
    const open = (await pendingOrders(tx, m.guildId)).find((o) => o.kind === "design" && o.item_id === d.id);
    if (open) {
      if (open.user_id.toLowerCase() !== self) return { ok: false, code: "cosmetic_pending" } as const;
      const it = await getIntent(tx as unknown as Db, self, open.intent_id);
      if (it) return { ok: true, intent: it, name: d.name } as const;
    }
    const id = randomUUID();
    const intent = await createIntent(tx as unknown as Db, { userId: self, reason: GUILD_DESIGN_REASON, refId: id, usdCents: d.usdCents! }, deps);
    await tx.execute(sql`
      insert into guild_cosmetic_orders (id, guild_id, user_id, kind, item_id, intent_id, created_at)
      values (${id}::uuid, ${m.guildId}::uuid, ${self}::uuid, 'design', ${d.id}, ${intent.id}::uuid, ${new Date(now)})`);
    return { ok: true, intent, name: d.name } as const;
  });
}

async function orderOfIntent(tx: Tx, intent: GrantIntent, kind: "design" | "print") {
  const r = await tx.execute<{ id: string; guild_id: string; item_id: string; target_id: string | null; status: string; spend: Record<string, number> }>(sql`
    select id::text as id, guild_id::text as guild_id, item_id, target_id::text as target_id, status, spend
    from guild_cosmetic_orders where id = ${intent.refId}::uuid and intent_id = ${intent.id}::uuid and kind = ${kind} for update`);
  const o = r.rows[0];
  if (!o) throw new Error(`guild ${kind}: no order for intent ${intent.id}`);
  return o;
}

/**
 * The grant of a paid design (lib/spoils-pay/grants.ts, reason guild_design): the guild owns it, once. A payment
 * that would buy nothing — the guild was disbanded meanwhile (disband.ts cancels the unstarted orders; a payment
 * already under way can still land), or it already owns the design through another order — throws, like a second
 * season pass: the intent stays paid with grant_error (`guild_disbanded`, `design_owned`), on record for a refund.
 */
export async function grantGuildDesign(tx: Tx, intent: GrantIntent): Promise<Record<string, unknown>> {
  const o = await orderOfIntent(tx, intent, "design");
  const now = Date.now();
  // A plain read, no guild lock: the grant holds the order row, and returnDeadInGuild takes the guild then the orders.
  const live = await tx.execute(sql`select 1 from guilds where id = ${o.guild_id}::uuid and disbanded_at is null`);
  if (live.rows.length === 0) throw new Error("guild_disbanded");
  const ins = await tx.execute(sql`
    insert into guild_designs (guild_id, design_id, bought_by, order_id, at)
    values (${o.guild_id}::uuid, ${o.item_id}, ${intent.userId}::uuid, ${o.id}::uuid, ${new Date(now)})
    on conflict (guild_id, design_id) do nothing returning design_id`);
  if (ins.rows.length === 0) throw new Error("design_owned");
  await tx.execute(sql`update guild_cosmetic_orders set status = 'done', closed_at = ${new Date(now)} where id = ${o.id}::uuid`);
  await logBase(tx, o.guild_id, intent.userId, "design", { design: o.item_id }, now);
  await systemLine(tx, o.guild_id, `The guild owns a new design: ${guildDesign(o.item_id)?.name ?? o.item_id}`, now);
  return { guild: o.guild_id, design: o.item_id };
}

/**
 * POST /api/guild/design/equip `{ slot, design | null }`: the leader or an officer wears an owned design of that
 * slot (the slot open at the base level), or clears the slot.
 */
export async function equipDesign(db: Db, me: string, slot: GuildSlot, designId: string | null, now: number): Promise<CosmeticResult<{ name: string | null }>> {
  const self = me.toLowerCase();
  const d = designId === null ? null : guildDesign(designId);
  if (designId !== null && (!d || d.slot !== slot)) return { ok: false, code: "design_unknown" };
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  if (!isOfficer(m.role)) return { ok: false, code: "not_officer" };
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId || !isOfficer(mine.role)) return { ok: false, code: "not_officer" } as const;
    const level = await lockBase(tx, m.guildId);
    if (!slotOpen(slot, level)) return { ok: false, code: "slot_locked" } as const;
    if (d) {
      const owned = await tx.execute(sql`select 1 from guild_designs where guild_id = ${m.guildId}::uuid and design_id = ${d.id}`);
      if (owned.rows.length === 0) return { ok: false, code: "design_not_owned" } as const;
      await tx.execute(sql`
        insert into guild_slots (guild_id, slot, design_id, set_by, at) values (${m.guildId}::uuid, ${slot}, ${d.id}, ${self}::uuid, ${new Date(now)})
        on conflict (guild_id, slot) do update set design_id = excluded.design_id, set_by = excluded.set_by, at = excluded.at`);
    } else {
      await tx.execute(sql`delete from guild_slots where guild_id = ${m.guildId}::uuid and slot = ${slot}`);
    }
    await logBase(tx, m.guildId, self, "equip", { slot, design: d?.id ?? null }, now);
    return { ok: true, name: d?.name ?? null } as const;
  });
}

// ---------------------------------------------------------------------------- the workshop (GS §4.6)

/** The members' owned workshop skins (user id → skin ids). */
async function ownedSkins(q: Q, guildId: string): Promise<Map<string, Set<string>>> {
  const ids = workshopSkins().map((s) => s.id);
  const r = await q.execute<{ user_id: string; reward_id: string }>(sql`
    select p.user_id::text as user_id, p.reward_id from pass_unlocks p join guild_members m on m.user_id = p.user_id
    where m.guild_id = ${guildId}::uuid and p.reward_id = any(${`{${ids.join(",")}}`}::text[])`);
  const out = new Map<string, Set<string>>();
  for (const x of r.rows) {
    const u = x.user_id.toLowerCase();
    if (!out.has(u)) out.set(u, new Set());
    out.get(u)!.add(x.reward_id);
  }
  return out;
}

/**
 * POST /api/guild/workshop/print `{ skin, nickname }`: the leader or an officer prints a workshop skin for a
 * member. Refused without the workshop tier, without a fee (Vlad's), for a member who owns the skin or has one
 * printing, or when the store is short (the week of ration oil is kept). The BP leave the store now and wait
 * with the order; the fee is the intent. The same caller's live order for the same member and skin comes back.
 */
export async function startPrint(
  db: Db,
  me: string,
  skinId: string,
  targetNick: string,
  now: number,
  deps: CreateDeps & { fee?: number | null } = {},
  seasonIn?: SeasonInfo,
): Promise<CosmeticResult<{ intent: IntentDto; name: string; nickname: string }>> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const self = me.toLowerCase();
  const skin = workshopSkins().find((s) => s.id === skinId);
  if (!skin || !skin.workshop) return { ok: false, code: "design_unknown" };
  const fee = deps.fee === undefined ? GUILD_PRINT_FEE_USD_CENTS : deps.fee;
  if (fee === null || !Number.isInteger(fee) || fee <= 0) return { ok: false, code: "print_fee" };
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  if (!isOfficer(m.role)) return { ok: false, code: "not_officer" };
  const target = await findUserByNickname(db, targetNick);
  if (!target) return { ok: false, code: "not_member" };
  const them = target.id.toLowerCase();
  const params = await baseParams(db, season);
  return db.transaction(async (tx) => {
    await lockUsers(tx, [self, them]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId || !isOfficer(mine.role)) return { ok: false, code: "not_officer" } as const;
    const theirs = await memberRow(tx, them);
    if (!theirs || theirs.guildId !== m.guildId) return { ok: false, code: "not_member" } as const;
    const level = await lockBase(tx, m.guildId);
    if (workshopTier(level) < skin.workshop!) return { ok: false, code: "print_workshop" } as const;
    await returnDeadInGuild(tx, m.guildId, now);
    const owns = await tx.execute(sql`select 1 from pass_unlocks where user_id = ${them}::uuid and reward_id = ${skin.id}`);
    if (owns.rows.length > 0) return { ok: false, code: "print_owned" } as const;
    const open = (await pendingOrders(tx, m.guildId)).find((o) => o.kind === "print" && o.item_id === skin.id && o.target_id?.toLowerCase() === them);
    if (open) {
      if (open.user_id.toLowerCase() !== self) return { ok: false, code: "cosmetic_pending" } as const;
      const it = await getIntent(tx as unknown as Db, self, open.intent_id);
      if (it) return { ok: true, intent: it, name: skin.name, nickname: target.nickname } as const;
    }
    const store = await readStore(tx, m.guildId, true);
    const claimants = Number((await tx.execute<{ n: number }>(sql`select count(*)::int as n from guild_members where guild_id = ${m.guildId}::uuid`)).rows[0]?.n ?? 0);
    const plan = printPlan({ store, bp: printBp(skin.workshop!, params.scale), keepOilBp: rationOilBp(level, claimants, BASE.UPGRADE_KEEP_OIL_DAYS) });
    if (!plan.ok) return { ok: false, code: PRINT_ERR[plan.code] } as const;
    const id = randomUUID();
    const intent = await createIntent(tx as unknown as Db, { userId: self, reason: GUILD_PRINT_REASON, refId: id, usdCents: fee }, deps);
    for (const [r, bp] of Object.entries(plan.spend) as Array<[ResourceKey, number]>) {
      if (!(await addStoreBp(tx, m.guildId, r, -bp, now))) throw new Error(`print: store ${r} short`);
    }
    await tx.execute(sql`
      insert into guild_cosmetic_orders (id, guild_id, user_id, kind, item_id, target_id, intent_id, spend, created_at)
      values (${id}::uuid, ${m.guildId}::uuid, ${self}::uuid, 'print', ${skin.id}, ${them}::uuid, ${intent.id}::uuid,
              ${JSON.stringify(plan.spend)}::jsonb, ${new Date(now)})`);
    return { ok: true, intent, name: skin.name, nickname: target.nickname } as const;
  });
}

/**
 * The grant of a paid print (lib/spoils-pay/grants.ts, reason guild_print): the member owns the skin
 * (pass_unlocks 'workshop' — bound to them; worn like any skin, drawn in the raid by its tint). An order the
 * sweep had returned (the payment landed after its intent was counted dead) takes its BP again where the store
 * still has them; the skin is delivered either way (the fee is paid).
 */
export async function grantGuildPrint(tx: Tx, intent: GrantIntent): Promise<Record<string, unknown>> {
  const o = await orderOfIntent(tx, intent, "print");
  const now = Date.now();
  if (!o.target_id) throw new Error(`guild print: order ${o.id} has no member`);
  if (o.status === "returned") {
    for (const [r, bp] of Object.entries(o.spend ?? {})) await addStoreBp(tx, o.guild_id, r as ResourceKey, -Number(bp), now);
  }
  await tx.execute(sql`
    insert into pass_unlocks (user_id, reward_id, source) values (${o.target_id}::uuid, ${o.item_id}, 'workshop')
    on conflict (user_id, reward_id) do nothing`);
  await tx.execute(sql`update guild_cosmetic_orders set status = 'done', closed_at = ${new Date(now)} where id = ${o.id}::uuid`);
  await logBase(tx, o.guild_id, intent.userId, "print", { skin: o.item_id, target: o.target_id, spend: o.spend }, now);
  return { guild: o.guild_id, skin: o.item_id, member: o.target_id };
}

// ---------------------------------------------------------------------------- the Base tab's part

/** The slots, the designs and the workshop for the Base tab (GuildBaseDto.cosmetics). */
export async function cosmeticsState(q: Q, guildId: string, me: string, level: number, officer: boolean, scale: number): Promise<GuildCosmeticsDto> {
  const self = me.toLowerCase();
  const owned = new Set(
    (await q.execute<{ design_id: string }>(sql`select design_id from guild_designs where guild_id = ${guildId}::uuid`)).rows.map((x) => x.design_id),
  );
  const worn = new Map(
    (await q.execute<{ slot: string; design_id: string }>(sql`select slot, design_id from guild_slots where guild_id = ${guildId}::uuid`)).rows.map(
      (x) => [x.slot, x.design_id] as const,
    ),
  );
  const tier = workshopTier(level);
  const skins = await ownedSkins(q, guildId);
  const members = await q.execute<{ user_id: string; nickname: string }>(sql`
    select m.user_id::text as user_id, u.nickname from guild_members m join users u on u.id = m.user_id
    where m.guild_id = ${guildId}::uuid order by lower(u.nickname)`);
  const orders = await q.execute<{ id: string; kind: "design" | "print"; item_id: string; intent_id: string; nickname: string | null }>(sql`
    select o.id::text as id, o.kind, o.item_id, o.intent_id::text as intent_id, t.nickname
    from guild_cosmetic_orders o join spoils_intents i on i.id = o.intent_id left join users t on t.id = o.target_id
    where o.guild_id = ${guildId}::uuid and o.user_id = ${self}::uuid and o.status = 'pending' and i.status = 'pending'
      and i.expires_at > now() order by o.created_at`);
  const fee = GUILD_PRINT_FEE_USD_CENTS;
  return {
    canManage: officer,
    look: lookOf(worn),
    slots: guildSlots().map((slot) => ({
      slot,
      label: BASE.UNLOCK_LABEL[BASE.SLOT_UNLOCK[slot]] ?? slot,
      open: slotOpen(slot, level),
      opensLabel: slotOpen(slot, level) ? null : slotOpensLabel(slot),
      worn: worn.get(slot) ?? null,
      designs: slotDesigns(slot).map((d) => ({
        id: d.id,
        name: d.name,
        hex: d.hex,
        hex2: d.hex2 ?? null,
        pattern: d.pattern ?? null,
        style: d.style ?? null,
        glyph: d.glyph ?? null,
        owned: owned.has(d.id),
        worn: worn.get(slot) === d.id,
        usdCents: d.usdCents,
        off: owned.has(d.id) ? null : designOffLabel(d),
      })),
    })),
    workshop: {
      tier,
      label: workshopLabel(tier),
      feeUsdCents: fee,
      feeLabel: fee === null ? printDenyLabel("fee") : null,
      skins: workshopSkins().map((s) => {
        const t = s.workshop ?? 1;
        const deny: PrintDeny | null = tier < t ? "workshop" : fee === null ? "fee" : null;
        return { id: s.id, name: s.name, hex: s.hex ?? "#ffffff", tier: t, costLabel: printCostLabel(t, scale), deny: deny ? printDenyLabel(deny, t) : null };
      }),
      members: members.rows.map((x) => ({ nickname: x.nickname, owns: [...(skins.get(x.user_id.toLowerCase()) ?? [])] })),
    },
    orders: orders.rows.map((o) => ({
      id: o.id,
      kind: o.kind,
      itemId: o.item_id,
      name: o.kind === "design" ? (guildDesign(o.item_id)?.name ?? o.item_id) : (cosmeticDef(o.item_id)?.name ?? o.item_id),
      nickname: o.nickname,
      intentId: o.intent_id,
    })),
  };
}
