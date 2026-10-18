/**
 * The guild base (WP-12; docs/GUILD_SEASON_RULES.md §4, rules book @extract/shared guild-base.ts): its level,
 * its store (BP by resource), the upgrade (B-3), the economy params of B-1 and the Base tab's state
 * (GET /api/guild/base, GuildBaseDto). The ration (B-4, B-5) is ration.ts, the shared storage (B-6)
 * storage.ts; donations (B-2) are WP-10's (lib/guild/donate.ts): they add to guild_base_store, and the tab reads the
 * Donate window's state from there (`donate`).
 * The base gives no points, multipliers, seats or combat power (§4.1, §4.7).
 */
import { sql } from "drizzle-orm";
import {
  BASE,
  RESOURCE_KEYS,
  RESOURCE_NAME,
  SEASON_RULES,
  baseAsleep,
  baseLevel,
  baseLevelLabel,
  bpLabel,
  cosmeticDef,
  gateResourceLive,
  gateRowLabel,
  guildDesign,
  isGuildSlot,
  itemDef,
  poweredLabel,
  rationDenyLabel,
  rationKit,
  rationKitLabel,
  releasedResourcesAt,
  roundBp,
  storageDepositDecision,
  storageDenyLabel,
  storageSlotsLabel,
  storageTakenLabel,
  storeTotalBp,
  upgradeCostLabel,
  upgradeDenyLabel,
  upgradePlan,
  type BaseStore,
  type ReleasedAt,
  type ResourceKey,
  type UpgradeDeny,
} from "@extract/shared";
import type { Db, Tx } from "../inventory/db";
import { PARAM } from "../economy/params";
import { seasonNow, type SeasonInfo } from "../season/config";
import { lockUsers, ms, type Q } from "../social/common";
import { chatWorld } from "../chat/channels";
import { postFeed } from "../world/events";
import { lockLiveGuild, memberRow, runDuePending, systemLine } from "./members";
import { rationCheck } from "./ration";
import { donateState } from "./donate";
import { cosmeticsState, returnDeadOrders } from "./cosmetics";
import { isOfficer } from "./rules";
import { depositCandidates, storageRows, storageUsedSlots, takenToday, tenureNow } from "./storage";
import type { GuildBaseDto, GuildBaseLogDto, GuildBasePollDto, GuildErrCode } from "./types";
import type { GuildBaseLogKind } from "../../db/schema";

const DAY = 86_400_000;

export type BaseResult<T extends object = object> = ({ ok: true } & T) | { ok: false; code: GuildErrCode };

// ---------------------------------------------------------------------------- params (economy_params)

/** The season's first day (the release schedule counts from it); null in the preseason or without an end. */
export function seasonStartOf(season: Pick<SeasonInfo, "endsAt" | "preseason">): number | null {
  if (season.preseason || season.endsAt === null) return null;
  return season.endsAt - SEASON_RULES.LENGTH_DAYS * DAY;
}

export interface BaseParams {
  /** economy_params.base_cost_scale (1 by default). */
  scale: number;
  /** economy_params.released_resources read with the season start (B-1, releasedResourcesAt). */
  released: ReleasedAt;
}

/** Reads base_cost_scale and released_resources (missing rows: 1 and the schedule). */
export async function baseParams(q: Q, seasonIn?: SeasonInfo): Promise<BaseParams> {
  const season = seasonIn ?? (await seasonNow(q));
  const r = await q.execute<{ key: string; value: unknown }>(sql`
    select key, value from economy_params where key in (${PARAM.BASE_COST_SCALE}, ${PARAM.RELEASED_RESOURCES})`);
  const byKey = new Map(r.rows.map((x) => [x.key, x.value]));
  const s = byKey.get(PARAM.BASE_COST_SCALE);
  return {
    scale: typeof s === "number" && Number.isFinite(s) && s > 0 ? s : BASE.COST_SCALE_DEFAULT,
    released: releasedResourcesAt(byKey.has(PARAM.RELEASED_RESOURCES) ? byKey.get(PARAM.RELEASED_RESOURCES) : null, seasonStartOf(season)),
  };
}

// ---------------------------------------------------------------------------- the base row and its store

/** The guild's base level, creating the L1 row when missing (a guild founded before migration 038). */
export async function ensureBase(q: Q, guildId: string): Promise<number> {
  await q.execute(sql`insert into guild_bases (guild_id) values (${guildId}::uuid) on conflict (guild_id) do nothing`);
  const r = await q.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${guildId}::uuid`);
  return Number(r.rows[0]?.level ?? 1);
}

/** The base level for a read, without a write: the row foundGuild made or 038 backfilled; ensureBase only when missing. */
export async function readBaseLevel(q: Q, guildId: string): Promise<number> {
  const r = await q.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${guildId}::uuid`);
  return r.rows[0] ? Number(r.rows[0].level) : ensureBase(q, guildId);
}

/** Inside a transaction: the base level under a row lock. */
export async function lockBase(tx: Tx, guildId: string): Promise<number> {
  await ensureBase(tx, guildId);
  const r = await tx.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${guildId}::uuid for update`);
  return Number(r.rows[0]?.level ?? 1);
}

/** The store as BP by resource (`forUpdate` locks its rows). */
export async function readStore(q: Q, guildId: string, forUpdate = false): Promise<BaseStore> {
  const r = await q.execute<{ resource: ResourceKey; bp: string | number }>(sql`
    select resource, bp from guild_base_store where guild_id = ${guildId}::uuid ${forUpdate ? sql`for update` : sql``}`);
  const out: Partial<Record<ResourceKey, number>> = {};
  for (const x of r.rows) out[x.resource] = roundBp(Number(x.bp));
  return out;
}

/** Adds (or, negative, takes) BP of a resource; false when the store would go below zero (nothing written). */
export async function addStoreBp(tx: Tx, guildId: string, resource: ResourceKey, bp: number, now: number): Promise<boolean> {
  const v = roundBp(bp);
  if (v === 0) return true;
  if (v > 0) {
    await tx.execute(sql`
      insert into guild_base_store (guild_id, resource, bp, updated_at) values (${guildId}::uuid, ${resource}, ${v}, ${new Date(now)})
      on conflict (guild_id, resource) do update set bp = guild_base_store.bp + excluded.bp, updated_at = excluded.updated_at`);
    return true;
  }
  const r = await tx.execute(sql`
    update guild_base_store set bp = bp - ${-v}, updated_at = ${new Date(now)}
    where guild_id = ${guildId}::uuid and resource = ${resource} and bp >= ${-v}`);
  return (r.rowCount ?? 0) === 1;
}

/** One line of the base journal the whole guild sees. */
export async function logBase(tx: Tx, guildId: string, userId: string | null, kind: GuildBaseLogKind, data: Record<string, unknown>, now: number): Promise<void> {
  await tx.execute(sql`
    insert into guild_base_log (guild_id, user_id, kind, data, at)
    values (${guildId}::uuid, ${userId}::uuid, ${kind}, ${JSON.stringify(data)}::jsonb, ${new Date(now)})`);
}

async function memberCount(q: Q, guildId: string): Promise<number> {
  const r = await q.execute<{ n: number }>(sql`select count(*)::int as n from guild_members where guild_id = ${guildId}::uuid`);
  return Number(r.rows[0]?.n ?? 0);
}

// ---------------------------------------------------------------------------- B-3 upgrade

const UPGRADE_ERR: Readonly<Record<UpgradeDeny, GuildErrCode>> = {
  max_level: "max_level",
  gate: "gate",
  bp: "not_enough_bp",
  oil_reserve: "oil_reserve",
};

/**
 * B-3: the leader or an officer raises the base to `to` — at once, under the guild and base row locks, only
 * from level to − 1 (a double click or a race upgrades once). The step's BP leave the store by
 * upgradePlan (the gate's resources first; oil never below 7 days of rations). No points move.
 * After the commit the world feed gets `base_level` (HW §11.1: "[ABC] base reached level 3", also in Global;
 * lib/world/events.ts postFeed with its gaps and merging) — a feed failure never undoes the upgrade.
 */
export async function upgradeBase(db: Db, me: string, to: number, now: number, seasonIn?: SeasonInfo): Promise<BaseResult<{ level: number; label: string }>> {
  const season = seasonIn ?? (await seasonNow(db, now));
  const self = me.toLowerCase();
  const m = await memberRow(db, self);
  if (!m) return { ok: false, code: "no_guild" };
  if (!isOfficer(m.role)) return { ok: false, code: "not_officer" };
  const params = await baseParams(db, season);
  /** The guild's tag under the guild's lock (the feed line names the guild as it is at the upgrade). */
  let tag = m.tag;
  const r = await db.transaction(async (tx) => {
    await lockUsers(tx, [self]);
    if (!(await lockLiveGuild(tx, m.guildId))) return { ok: false, code: "no_guild" } as const;
    const mine = await memberRow(tx, self);
    if (!mine || mine.guildId !== m.guildId || !isOfficer(mine.role)) return { ok: false, code: "not_officer" } as const;
    const level = await lockBase(tx, m.guildId);
    if (level >= BASE.MAX_LEVEL) return { ok: false, code: "max_level" } as const;
    if (!Number.isInteger(to) || to !== level + 1) return { ok: false, code: "level_changed" } as const;
    const store = await readStore(tx, m.guildId, true);
    const plan = upgradePlan({ level, store, released: params.released, now, scale: params.scale, claimants: await memberCount(tx, m.guildId) });
    if (!plan.ok) return { ok: false, code: UPGRADE_ERR[plan.code] } as const;
    for (const [r, bp] of Object.entries(plan.spend) as Array<[ResourceKey, number]>) {
      if (!(await addStoreBp(tx, m.guildId, r, -bp, now))) throw new Error(`upgrade: store ${r} short`);
    }
    await tx.execute(sql`update guild_bases set level = ${plan.to}, upgraded_at = ${new Date(now)} where guild_id = ${m.guildId}::uuid`);
    await logBase(tx, m.guildId, self, "upgrade", { from: level, to: plan.to, costBp: plan.costBp, spend: plan.spend }, now);
    const label = baseLevelLabel(plan.to);
    await systemLine(tx, m.guildId, `The base is now ${label}`, now);
    tag = mine.tag;
    return { ok: true, level: plan.to, label } as const;
  });
  // The world feed line `base_level` (HW §11.1, plan §5 п. 143: WP-12 produces it, WP-14 calls postFeed) — after the
  // commit, so the feed never tells of an upgrade that rolled back and a feed failure never undoes one.
  if (r.ok) await feedBaseLevel(db, m.guildId, tag, r.level, now);
  return r;
}

/**
 * The `base_level` line of the world feed: "[ABC] base reached level 3" in the feed and Global (postFeed: its
 * gaps, queue and merging; meta — the guild and its tag at the moment of the upgrade). The server — the default
 * world (chatWorld) until WP-7 gives the guild a home server.
 */
async function feedBaseLevel(db: Db, guildId: string, tag: string, level: number, now: number): Promise<void> {
  try {
    await postFeed(db, { kind: "base_level", world: chatWorld(), fields: { level }, guildId, tag }, now);
  } catch (e) {
    console.error("[guild] the base_level feed line failed", e);
  }
}

// ---------------------------------------------------------------------------- GET /api/guild/base

const LOG_KEEP = 40;

function logText(kind: GuildBaseLogKind, d: Record<string, unknown>): string {
  const n = (k: string) => Number(d[k] ?? 0);
  const name = (def: unknown) => (typeof def === "string" ? (itemDef(def)?.name ?? def) : "");
  switch (kind) {
    case "upgrade":
      return `Upgraded the base to ${baseLevelLabel(n("to"))} (${bpLabel(n("costBp"))})`;
    case "ration":
      return "Claimed the daily ration";
    case "deposit":
      return `Deposited ${n("qty") > 1 ? `${n("qty")} × ` : ""}${name(d.def)}`;
    case "withdraw":
      return `Took ${n("qty") > 1 ? `${n("qty")} × ` : ""}${name(d.def)}`;
    case "donate": {
      const r = d.resource as ResourceKey;
      return `Donated ${RESOURCE_NAME[r] ?? "resources"} (${bpLabel(n("bp"))})`;
    }
    case "design":
      return `Bought the design ${guildDesign(d.design)?.name ?? "?"}`;
    case "equip": {
      const slot = isGuildSlot(d.slot) ? (BASE.UNLOCK_LABEL[BASE.SLOT_UNLOCK[d.slot]] ?? d.slot) : "a slot";
      return d.design ? `Put ${guildDesign(d.design)?.name ?? "?"} in the ${slot.toLowerCase()}` : `Cleared the ${slot.toLowerCase()}`;
    }
    case "print": {
      const skin = cosmeticDef(d.skin)?.name ?? "a skin";
      const spent = bpLabel(Object.values((d.spend ?? {}) as Record<string, number>).reduce((a, b) => a + Number(b), 0));
      return d.returned ? `The print of ${skin} was not paid: ${spent} back in the store` : `Printed ${skin} (${spent})`;
    }
  }
}

/** The Base tab of the caller's guild (GuildBaseDto); null without a guild. Runs the guild's due delayed actions first. */
export async function getBaseState(db: Db, me: string, now: number, seasonIn?: SeasonInfo): Promise<GuildBaseDto | null> {
  const season = seasonIn ?? (await seasonNow(db, now));
  return (await readBase(db, me, now, season, true)) as GuildBaseDto | null;
}

/**
 * The Base tab's 15 s poll (GET /api/guild/base?poll=1, GuildBasePollDto): the same read without the cosmetics
 * (5 queries), the caller's deposit candidates (2) and the Donate window's state (WP-10: the caller's resource units, 1–3)
 * — they change by the caller's own actions or rarely, and
 * the tab keeps its last full read of them (a full read on open, after each action and every 4th poll).
 */
export async function getBasePoll(db: Db, me: string, now: number, seasonIn?: SeasonInfo): Promise<GuildBasePollDto | null> {
  const season = seasonIn ?? (await seasonNow(db, now));
  return (await readBase(db, me, now, season, false)) as GuildBasePollDto | null;
}

/**
 * One read of the Base tab. Writes only when something is due: a delayed action (runDuePending, one indexed
 * query otherwise), a dead print order (returnDeadOrders, one query otherwise); the base row is read, not
 * upserted; the caller's membership spans are read once (tenure for the ration and the storage).
 */
async function readBase(db: Db, me: string, now: number, season: SeasonInfo, full: boolean): Promise<GuildBaseDto | GuildBasePollDto | null> {
  const self = me.toLowerCase();
  let m = await memberRow(db, self);
  if (!m) return null;
  if ((await runDuePending(db, now, m.guildId, season)) > 0) {
    m = await memberRow(db, self);
    if (!m) return null;
  }
  // A print whose payment died gives its BP back before the store is read (GS §4.6).
  await returnDeadOrders(db, now, m.guildId);
  const level = await readBaseLevel(db, m.guildId);
  const store = await readStore(db, m.guildId);
  const params = await baseParams(db, season);
  const claimants = await memberCount(db, m.guildId);
  const plan = upgradePlan({ level, store, released: params.released, now, scale: params.scale, claimants });
  const oil = store.oil ?? 0;
  const asleep = baseAsleep(oil, level);
  const tenure = await tenureNow(db, self, m.guildId, now);
  const rationDeny = await rationCheck(db, self, m.guildId, level, oil, now, tenure);
  const rows = await storageRows(db, m.guildId);
  const officer = isOfficer(m.role);
  const taken = officer ? 0 : await takenToday(db, self, now);
  const depositDeny = storageDepositDecision({ tenureMs: tenure, bound: false, usedSlots: storageUsedSlots(rows), addSlots: 1, level });
  const log = await db.execute<{ at: Date | string; kind: GuildBaseLogKind; nickname: string | null; data: Record<string, unknown> }>(sql`
    select l.at, l.kind, u.nickname, l.data from guild_base_log l left join users u on u.id = l.user_id
    where l.guild_id = ${m.guildId}::uuid order by l.id desc limit ${LOG_KEEP}`);
  const nameOf = (def: string) => itemDef(def)?.name ?? def;
  const poll: GuildBasePollDto = {
    serverTime: now,
    tag: m.tag,
    level,
    levelLabel: baseLevelLabel(level),
    maxLevel: BASE.MAX_LEVEL,
    myRole: m.role,
    store: RESOURCE_KEYS.map((r) => ({
      resource: r,
      name: RESOURCE_NAME[r],
      bp: store[r] ?? 0,
      label: bpLabel(store[r] ?? 0),
      released: gateResourceLive(params.released[r] ?? null, now),
    })),
    totalLabel: bpLabel(storeTotalBp(store)),
    next:
      level >= BASE.MAX_LEVEL
        ? null
        : {
            to: plan.to,
            label: upgradeCostLabel(plan.to, plan.costBp),
            gates: plan.gate.rows.map((g) => ({ label: gateRowLabel(g), ok: g.ok, replaced: g.kind === "any" })),
            canUpgrade: plan.ok && officer,
            deny: plan.ok ? (officer ? null : "Officers and the leader upgrade the base") : upgradeDenyLabel(plan.code),
            keepOilLabel: bpLabel(plan.keepOilBp),
          },
    power: { asleep, label: poweredLabel(oil, level), hint: asleep ? BASE.RATION.REFUEL_LABEL : null },
    ration: {
      claimable: rationDeny === null,
      deny: rationDeny === null ? null : rationDenyLabel(rationDeny),
      kits: BASE.RATION.AMMO.map((a) => ({ ammo: a, label: rationKitLabel(rationKit(a), nameOf) })),
    },
    storage: {
      label: storageSlotsLabel(storageUsedSlots(rows), level),
      rows,
      takenLabel: officer ? null : storageTakenLabel(taken),
      canDeposit: depositDeny === null,
      depositDeny: depositDeny === null ? null : storageDenyLabel(depositDeny),
      mine: null,
    },
    cosmetics: null,
    log: log.rows.map(
      (x): GuildBaseLogDto => ({ at: ms(x.at) ?? 0, kind: x.kind, nickname: x.nickname ?? "", text: logText(x.kind, x.data ?? {}) }),
    ),
    // WP-10 (GS B-2, P-4): the Donate window's state (lib/guild/donate.ts) — in the full read only (below).
    donate: null,
  };
  if (!full) return poll;
  return {
    ...poll,
    donate: await donateState(db, self, m.guildId, now),
    storage: { ...poll.storage, mine: depositDeny === null ? await depositCandidates(db, self) : [] },
    cosmetics: await cosmeticsState(db, m.guildId, self, level, officer, params.scale),
  };
}

/** Level of a guild's base for readers outside the base (the guild tab, the board): 1 when none yet. */
export async function baseLevelOf(q: Q, guildId: string): Promise<number> {
  const r = await q.execute<{ level: number }>(sql`select level from guild_bases where guild_id = ${guildId}::uuid`);
  return baseLevel(Number(r.rows[0]?.level ?? 1)).level;
}
