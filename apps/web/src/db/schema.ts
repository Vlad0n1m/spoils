import { sql } from "drizzle-orm";
import type {
  BossKind,
  EntryResponse,
  ExitTelemetry,
  ExitType,
  JunkSellLine,
  LoadoutEntry,
  LoadoutSnapshot,
  MatchEndParticipant,
  MatchEndReport,
  PlayerExitReport,
  SanctionKind,
  SettledItem,
  XpLine,
  HopCommitted,
  TransitLeg,
  TransitSnapshot,
} from "@extract/shared";
import {
  pgTable,
  pgView,
  uuid,
  text,
  bigint,
  bigserial,
  timestamp,
  integer,
  smallint,
  boolean,
  doublePrecision,
  numeric,
  jsonb,
  date,
  pgEnum,
  uniqueIndex,
  index,
  primaryKey,
  check,
  customType,
  pgSequence,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

export const depositStatusEnum = pgEnum("deposit_status", [
  "pending",
  "confirmed",
  "swept",
  "failed",
]);

export const withdrawalStatusEnum = pgEnum("withdrawal_status", [
  "pending",
  "submitted",
  "confirmed",
  "failed",
]);

export const matchStatusEnum = pgEnum("match_status", [
  "lobby",
  "running",
  "settled",
]);

/** Legacy match_participants only (unused); raid_exits.exit is text and also holds "mia". */
export const exitTypeEnum = pgEnum("exit_type", [
  "extract",
  "dead",
  "timeout",
]);

export const users = pgTable(
  "users",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    nickname: text("nickname").notNull(),
    /** Custodial market money (minor units). Market prices, fees and trades use the same unit. */
    balanceCents: bigint("balance_cents", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    depositAddress: text("deposit_address").notNull(),
    /**
     * Soft currency (CR): never converts to money. Every change after the 1000 start balance goes
     * through credit_ledger, so credits = 1000 + Σ ledger.delta (audit invariant).
     */
    credits: bigint("credits", { mode: "number" }).notNull().default(1000),
    xp: integer("xp").notNull().default(0),
    level: integer("level").notNull().default(1),
    /** Raids with a settled exit report (registered users only). */
    matchesPlayed: integer("matches_played").notNull().default(0),
    /** First starter kit (old free-kit claims kept as they were); stamped once by buyStarterKit, gates nothing. */
    starterClaimedAt: timestamp("starter_claimed_at", { withTimezone: true }),
    /**
     * Self-custody Solana wallet the player proved they own (Sign-In with Solana, lib/wallet/link.ts).
     * Identity only: nothing is ever sent to or signed by it. Unrelated to depositAddress (custodial).
     */
    walletPubkey: text("wallet_pubkey"),
    walletLinkedAt: timestamp("wallet_linked_at", { withTimezone: true }),
    /**
     * Staff role (lib/admin/guard.ts, migration 006): 'admin' opens /admin and /api/admin/**; NULL for
     * everyone else. Granted by hand with SQL (README "Админка"), never from the app.
     */
    role: text("role").$type<"admin">(),
    /**
     * Equipped earn-only cosmetics (lib/quests, migration 008): ids from @extract/shared COSMETICS,
     * NULL = none. Set only through POST /api/quests/equip, which checks cosmeticUnlocked.
     */
    title: text("title"),
    nameColor: text("name_color"),
    badgeFrame: text("badge_frame"),
    /** Equipped character skin (Alpha Pass, migration 011), checked like the others. */
    skin: text("skin"),
    /** Worn kill-feed spray and banner (CR cosmetics, loot v2 HW §10.11, migration 033), checked like the others. */
    spray: text("spray"),
    killBanner: text("kill_banner"),
    /**
     * iDos Games edition only (app/api/idos/session, migration 013): `{TitleID}/{iDos UserID}` of the
     * iDos account this user was made for. NULL for every other account, so the main build never
     * reads or writes it.
     */
    idosUserId: text("idos_user_id"),
    /**
     * Last SPOILS game balance read live from iDos for this account (lib/idos/spoils-balance.ts,
     * migration 023), shown in the lobby top bar where no iDos ticket exists. Display only. NULL =
     * never read.
     */
    spoilsBalance: numeric("spoils_balance"),
    spoilsBalanceAt: timestamp("spoils_balance_at", { withTimezone: true }),
    /**
     * Account linking (lib/account, migration 020): set on the secondary account of a merge to the
     * account it was merged into. Such a row keeps only history; every sign-in that lands on it is
     * resolved to the end of the chain, and its live sessions are dropped (lib/account/merged.ts).
     */
    mergedInto: uuid("merged_into").references((): AnyPgColumn => users.id),
    /**
     * Guest carry-over (migration 024): the guest session id this account was registered from (its
     * newest extraction moved in, lib/inventory/raids.ts carryGuestExtract). NULL when the sign-up
     * did not come from a guest. Audit and funnel only; nothing reads it to grant anything.
     */
    guestOrigin: uuid("guest_origin"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // --- WP-13 --- (migration 039, GS §8.8)
    /** Bumped by «Log out everywhere» and an admin reset: a session stamped with a lower epoch is over (caller()). */
    sessionEpoch: integer("session_epoch").notNull().default(0),
    /** SPOILS payout destination (Z-6): `sol:<wallet>` or `idos:<iDos user id>`; set with a re-auth (lib/integrity/payout-dest.ts). */
    payoutDest: text("payout_dest"),
    payoutDestAt: timestamp("payout_dest_at", { withTimezone: true }),
    // --- WP-14 --- (migration 040, HW §11.1)
    /** «Hide my name in the world feed»: the feed names this player CHAT.HIDE_NAME_AS (lib/world/events.ts postFeed). */
    feedHideName: boolean("feed_hide_name").notNull().default(false),
    // --- WP-7 --- (migration 034, HW §5.3): the world server the player picked in the lobby (world_servers.id).
    worldServer: text("world_server"),
    // --- WP-8 --- (migration 035, HW §8.5): `First crossing` done and its bound evac flare granted (once a player).
    firstCrossingAt: timestamp("first_crossing_at", { withTimezone: true }),
    /**
     * Wallet sign-up (lib/wallet/login.ts, migration 043): the account got a generated nickname and may pick
     * its own once until this time (POST /api/auth/wallet/nickname). NULL = no free pick.
     */
    nicknamePickUntil: timestamp("nickname_pick_until", { withTimezone: true }),
  },
  (t) => ({
    emailIdx: uniqueIndex("users_email_idx").on(t.email),
    nickIdx: uniqueIndex("users_nickname_idx").on(t.nickname),
    /** Case-insensitive nickname lookup (lib/social/common.ts findUserByNickname; migration 010). */
    nickLowerIdx: index("users_nickname_lower_idx").on(sql`lower(${t.nickname})`),
    depositIdx: uniqueIndex("users_deposit_idx").on(t.depositAddress),
    /** One account per wallet (NULLs do not collide). */
    walletIdx: uniqueIndex("users_wallet_pubkey_idx").on(t.walletPubkey),
    /** One account per iDos account (NULLs do not collide). */
    idosIdx: uniqueIndex("users_idos_user_id_idx").on(t.idosUserId),
    mergedIdx: index("users_merged_into_idx").on(t.mergedInto),
    /** WORLD v6 level board (xp desc). */
    xpIdx: index("users_xp_idx").on(t.xp.desc().nullsFirst()),
    creditsNonNeg: check("users_credits_non_negative", sql`${t.credits} >= 0`),
    /** A typo in the grant SQL ('Admin') fails loudly instead of silently granting nothing. */
    roleKnown: check("users_role_known", sql`${t.role} is null or ${t.role} = 'admin'`),
    // --- WP-13 --- (migration 039)
    payoutDestKind: check("users_payout_dest_kind", sql`${t.payoutDest} is null or ${t.payoutDest} ~ '^(sol|idos):.+$'`),
  }),
);

export const deposits = pgTable(
  "deposits",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    signature: text("signature").notNull(),
    amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
    status: depositStatusEnum("status").notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    sweptAt: timestamp("swept_at", { withTimezone: true }),
  },
  (t) => ({
    sigIdx: uniqueIndex("deposits_sig_idx").on(t.signature),
    userIdx: index("deposits_user_idx").on(t.userId),
  }),
);

export const withdrawals = pgTable(
  "withdrawals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    destination: text("destination").notNull(),
    amountCents: bigint("amount_cents", { mode: "bigint" }).notNull(),
    signature: text("signature"),
    status: withdrawalStatusEnum("status").notNull().default("pending"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => ({
    userIdx: index("withdrawals_user_idx").on(t.userId),
  }),
);

/**
 * Sign-In with Solana challenges for linking users.wallet_pubkey (lib/wallet/link.ts): issued to one
 * signed-in user, valid 10 minutes, single use (used_at is set by the first verify attempt that
 * carries it, whatever its outcome). Rows an hour past expiry are pruned when new ones are issued.
 */
export const walletLinkNonces = pgTable(
  "wallet_link_nonces",
  {
    nonce: text("nonce").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** SIWS domain (request Host) and URI (origin) the message must carry. */
    domain: text("domain").notNull(),
    uri: text("uri").notNull(),
    /** SIWS Chain ID: devnet | testnet | mainnet. */
    chainId: text("chain_id").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => ({
    userIdx: index("wallet_link_nonces_user_idx").on(t.userId),
    expiresIdx: index("wallet_link_nonces_expires_idx").on(t.expiresAt),
  }),
);

/**
 * Sign-In with Solana challenges of the wallet sign-in (lib/wallet/login.ts, migration 043): issued to
 * whoever asks (the signer may have no account yet), valid 10 minutes, single use (used_at is set by the
 * first verify attempt that carries it, whatever its outcome). Separate from wallet_link_nonces, so a link
 * signature can never be replayed as a sign-in. Rows an hour past expiry are pruned when new ones are issued.
 */
export const walletLoginNonces = pgTable(
  "wallet_login_nonces",
  {
    nonce: text("nonce").primaryKey(),
    /** SIWS domain (request Host) and URI (origin) the message must carry. */
    domain: text("domain").notNull(),
    uri: text("uri").notNull(),
    /** SIWS Chain ID: devnet | testnet | mainnet. */
    chainId: text("chain_id").notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => ({
    expiresIdx: index("wallet_login_nonces_expires_idx").on(t.expiresAt),
  }),
);

/**
 * Seeker Genesis Token checks (lib/seeker, migration 018): the last mainnet answer per wallet, a cache
 * of SEEKER.CACHE_MS. sgt_mint = the SGT the wallet held at checked_at, NULL = none. A mint is held by
 * one wallet at a time: a positive check clears it on every other wallet (the SGT moved). Keyed by the
 * wallet, not the user: unlinking hides the badge at once, relinking reuses the answer.
 */
export const seekerChecks = pgTable(
  "seeker_checks",
  {
    wallet: text("wallet").primaryKey(),
    sgtMint: text("sgt_mint"),
    /** SKR (base units, text) the wallet held at the check; "0" = none, null = checked before SKR was read. */
    skrAmount: text("skr_amount"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    mintIdx: index("seeker_checks_mint_idx").on(t.sgtMint),
  }),
);

/**
 * The Seeker perk's one-time cosmetic (SEEKER_FRAME): one claim per SGT mint (= per Seeker phone,
 * the docs' anti-sybil rule) and one per account (pass_unlocks primary key). Never removed.
 */
export const seekerClaims = pgTable("seeker_claims", {
  sgtMint: text("sgt_mint").primaryKey(),
  userId: uuid("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  wallet: text("wallet").notNull(),
  at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
});

/*
 * `matches`, `match_instant_payouts` and `match_participants` belong to the old buy-in money flow.
 * Nothing writes them any more; they stay declared so `db:push` does not drop existing data.
 */
export const matches = pgTable("matches", {
  id: uuid("id").defaultRandom().primaryKey(),
  entryTierCents: bigint("entry_tier_cents", { mode: "bigint" }).notNull(),
  status: matchStatusEnum("status").notNull().default("lobby"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  endedAt: timestamp("ended_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const matchInstantPayouts = pgTable(
  "match_instant_payouts",
  {
    matchId: uuid("match_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    payoutCents: bigint("payout_cents", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.matchId, t.userId] }),
  }),
);

export const matchParticipants = pgTable(
  "match_participants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    matchId: uuid("match_id")
      .notNull()
      .references(() => matches.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    isBot: boolean("is_bot").notNull().default(false),
    nickname: text("nickname").notNull(),
    entryCents: bigint("entry_cents", { mode: "bigint" }).notNull(),
    payoutCents: bigint("payout_cents", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    deltaCents: bigint("delta_cents", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    exitType: exitTypeEnum("exit_type").notNull(),
    exitOrder: integer("exit_order"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    matchIdx: index("mp_match_idx").on(t.matchId),
    userIdx: index("mp_user_idx").on(t.userId),
  }),
);

/**
 * Stored end report: MatchEndReport plus, per human, what their exit report extracted (the lobby
 * "recent raids" board reads `participants[].extracted`).
 */
export interface MatchResultPayload extends Omit<MatchEndReport, "participants"> {
  participants: Array<MatchEndParticipant & { extracted?: SettledItem[] }>;
}

/** One row per finished raid, written by applyEnd (POST /api/raids/end). */
export const matchResults = pgTable(
  "match_results",
  {
    matchId: uuid("match_id").primaryKey(),
    /** uint32 seed does not fit a signed int4. */
    mapSeed: bigint("map_seed", { mode: "number" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    payload: jsonb("payload").$type<MatchResultPayload>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (t) => ({
    endedIdx: index("match_results_ended_idx").on(t.endedAt),
  }),
);

// ============================================================================ items economy v2
//
// Item lifecycle (critique "Settlement and loadout flow", inventory memo §4.1):
//   in_stash → listed → in_stash            (market list / cancel)
//   in_stash → in_raid                      (loadout lock; match_id set by raids/enter)
//   in_raid  → in_stash                     (extract: owner = extractor | unlock / void: owner kept)
//   in_raid  → lost_pool                    (broke on death −8 dur, timeout, left on map, guest extract)
//   in_raid  → destroyed                    (durability 0, or a bound item that would enter the pool)
//   lost_pool → in_raid                     (raids/enter pool release / boss bag, owner NULL)
//   lost_pool → treasury                    (1% treasury tax)
// Every transition is a guarded UPDATE (WHERE state = expected …) plus an item_events row that is
// UNIQUE(item_id, reason, ref_id), so a replayed report can never apply twice.

export const itemStateEnum = pgEnum("item_state", [
  "in_stash",
  "listed",
  "in_raid",
  "lost_pool",
  "treasury",
  "destroyed",
  /** Sent to the owner's wallet as a SPOILS Metaplex Core asset (lib/onchain); chain_asset names it. */
  "onchain",
  // --- WP-12 --- (migration 038): in a guild's shared storage (guild_storage row, owner NULL; GS §4.5).
  "guild_store",
]);

export const itemOriginEnum = pgEnum("item_origin", [
  "giveaway",
  "seed",
  "primary_sale",
  "trader",
  /** ALPHA LOOT find (pre-v2): minted by the game server, created on extract; bound since migration 033. */
  "alpha",
  // --- WP-3 --- (migration 033): a unique the game created in a raid (loot v2 budget mint or Worn field find).
  "mint",
]);

export const loadoutStatusEnum = pgEnum("loadout_status", [
  "locked",
  "in_raid",
  "settled",
  "cancelled",
  "voided",
]);

export const raidStatusEnum = pgEnum("raid_status", ["running", "settled", "voided"]);

export const listingStatusEnum = pgEnum("listing_status", [
  "pending",
  "active",
  "sold",
  "cancelled",
  "expired",
]);

export type ItemState = (typeof itemStateEnum.enumValues)[number];
export type ItemOrigin = (typeof itemOriginEnum.enumValues)[number];
export type LoadoutStatus = (typeof loadoutStatusEnum.enumValues)[number];
export type RaidStatus = (typeof raidStatusEnum.enumValues)[number];
export type ListingStatus = (typeof listingStatusEnum.enumValues)[number];

/** Unique items (weapons, armor, backpacks). Fungibles (ammo, meds) live in stash_stacks; junk is never stored. */
export const items = pgTable(
  "items",
  {
    /** = SettledItem.uid / InvItem.uid in a raid. */
    id: uuid("id").defaultRandom().primaryKey(),
    defId: text("def_id").notNull(),
    rarity: smallint("rarity").notNull().default(0),
    /** 0..100 %. Armor absorb points in a raid are converted with armorPoints / armorPct. */
    durability: doublePrecision("durability").notNull().default(100),
    /** Starts at 100 and only goes down (repairs, cut for v2). */
    maxDurability: doublePrecision("max_durability").notNull().default(100),
    state: itemStateEnum("state").notNull(),
    /** Pre-raid owner while in_raid (void restores it); NULL in lost_pool / treasury / pool allocations. */
    ownerId: uuid("owner_id").references(() => users.id, { onDelete: "set null" }),
    matchId: uuid("match_id"),
    /** Set while the item sits in a locked / in-raid loadout. */
    loadoutId: uuid("loadout_id"),
    origin: itemOriginEnum("origin").notNull(),
    /** Trader item bought for CR: never tradable, never enters the lost pool. */
    bound: boolean("bound").notNull().default(false),
    /** Giveaway lock: raids the item must still be extracted in (by anyone) before it can be listed. */
    lockRaids: smallint("lock_raids").notNull().default(0),
    version: integer("version").notNull().default(0),
    /**
     * The item's Metaplex Core asset once it was first sent to a wallet (lib/onchain). Kept when the
     * item comes back into the game (the asset then sits in the game vault and is reused next time).
     */
    chainAsset: text("chain_asset"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-3 --- (migration 033): the find record of a unique the game created (HW §10.8, §10.16; GS P-2).
    /** The first human who picked it up in the raid (userId; a guest's id for a carried guest find). */
    foundBy: uuid("found_by"),
    /** That human's raid session (raid_entries.entry_id). */
    foundEntryId: uuid("found_entry_id"),
    /** The room's tier where it was created (the Steppe: STEPPE_BUDGET.TIER): the regulator's class. */
    foundTier: smallint("found_tier"),
    foundAt: timestamp("found_at", { withTimezone: true }),
    /** The world it was found in ('steppe' until the hexes). */
    foundWorld: text("found_world"),
    /** 'tradable' | 'worn', fixed at the first pick-up; worn arrives bound. */
    mintClass: text("mint_class").$type<"tradable" | "worn">(),
    /** Season points took its value (GS P-2): one uid scores once. */
    scoredAt: timestamp("scored_at", { withTimezone: true }),
    /** false once it went through a guild store (GS §4.5). */
    clean: boolean("clean").notNull().default(true),
  },
  (t) => ({
    ownerState: index("items_owner_state_idx").on(t.ownerId, t.state),
    chainAsset: uniqueIndex("items_chain_asset_idx").on(t.chainAsset),
    match: index("items_match_idx").on(t.matchId),
    loadout: index("items_loadout_idx").on(t.loadoutId),
    pool: index("items_state_def_idx").on(t.state, t.defId, t.rarity),
    /** Tradable giveaway items (migration 010). Unused since the 1 000-kit cap was dropped (04.10); kept to avoid a schema diff. */
    giveawayTradable: index("items_giveaway_tradable_idx")
      .on(t.id)
      .where(sql`origin = 'giveaway' and bound = false`),
    durRange: check(
      "items_durability_range",
      sql`${t.durability} >= 0 and ${t.durability} <= ${t.maxDurability} and ${t.maxDurability} <= 100`,
    ),
    lockNonNeg: check("items_lock_raids_non_negative", sql`${t.lockRaids} >= 0`),
    // --- WP-3 --- (migration 033)
    mintClass: check("items_mint_class", sql`${t.mintClass} is null or ${t.mintClass} in ('tradable', 'worn')`),
    /** BUDGET.DAILY_TRADABLE_SOFT_CAP: tradable finds per finder and UTC day. */
    foundDay: index("items_found_day_idx").on(t.foundBy, t.foundAt).where(sql`mint_class = 'tradable'`),
    /** The regulator's M: mints by found_tier over the window. */
    foundTier: index("items_found_tier_idx").on(t.foundTier, t.foundAt).where(sql`found_tier is not null`),
  }),
);

/** Audit journal of every item transition; the unique key makes each transition idempotent. */
export const itemEvents = pgTable(
  "item_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    itemId: uuid("item_id").notNull(),
    fromState: itemStateEnum("from_state"),
    toState: itemStateEnum("to_state").notNull(),
    fromOwner: uuid("from_owner"),
    toOwner: uuid("to_owner"),
    matchId: uuid("match_id"),
    /** grant|seed|lock|unlock|expire|start|alloc|extract|break|timeout|left|destroy|sweep|void|tax|list|delist|buy */
    reason: text("reason").notNull(),
    /** loadoutId | matchId | listingId … — with reason it makes the transition idempotent. */
    refId: text("ref_id").notNull(),
    /** Durability after the transition (pool entry wear, extract). */
    durability: doublePrecision("durability"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("item_events_once").on(t.itemId, t.reason, t.refId),
    item: index("item_events_item_idx").on(t.itemId, t.at),
    /** Pool allocations of a match / an entry (raids.ts poolAllocatedIds, voidEntryTx; migration 010). */
    match: index("item_events_match_idx")
      .on(t.matchId, t.reason)
      .where(sql`match_id is not null`),
    // --- WP-3 --- (migration 033): the regulator's D (items destroyed in the window).
    destroyedAt: index("item_events_destroyed_at_idx").on(t.at).where(sql`to_state = 'destroyed'`),
  }),
);

/** Fungible stash: ammo and meds by def. Junk is auto-sold at extraction and never stored. */
export const stashStacks = pgTable(
  "stash_stacks",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    defId: text("def_id").notNull(),
    qty: integer("qty").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.defId] }),
    qtyNonNeg: check("stash_stacks_qty_non_negative", sql`${t.qty} >= 0`),
  }),
);

/** Locked loadout entry: SettledItem with its slot; DB durability % (converted to armor points at raids/enter). */
export type LoadoutRowEntry = LoadoutSnapshot["entries"][number];

export const loadouts = pgTable(
  "loadouts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    status: loadoutStatusEnum("status").notNull(),
    entries: jsonb("entries").$type<LoadoutRowEntry[]>().notNull(),
    matchId: uuid("match_id"),
    lockedAt: timestamp("locked_at", { withTimezone: true }).defaultNow().notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    /** One active loadout per user: a second lock (two tabs) fails on this index. */
    oneActive: uniqueIndex("loadouts_one_active")
      .on(t.userId)
      .where(sql`status in ('locked', 'in_raid')`),
    match: index("loadouts_match_idx").on(t.matchId),
  }),
);

/** Loadout page autosave (not validated until lock). */
export const loadoutDrafts = pgTable("loadout_drafts", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  entries: jsonb("entries").$type<LoadoutEntry[]>().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Body of the removed pre-v6 POST /api/raids/start, kept only to type old rows' `start_request`. */
export type LegacyStartRequest = { serverId?: string; instanceId?: string } & Record<string, unknown>;

/**
 * One row per raid: WORLD v6 shard-cycles (kind 'world', POST /api/raids/open by the game server's
 * WorldDirectory) and old rows of legacy roster matches (kind 'match'; also rows created lazily by an
 * end report whose raids/open never arrived). `ends_at` (= the wipe for world rows) drives the voids
 * (spec §4.5).
 */
export const raids = pgTable(
  "raids",
  {
    matchId: uuid("match_id").primaryKey(),
    mode: text("mode").$type<"live" | "demo">().notNull(),
    mapId: text("map_id").notNull(),
    matchSeed: bigint("match_seed", { mode: "number" }).notNull(),
    status: raidStatusEnum("status").notNull().default("running"),
    /** false when the row was created lazily by an end report (raids/open never reached us). */
    started: boolean("started").notNull().default(true),
    /** Legacy (pre-v6) raids/start body; the voids still read its serverId / instanceId for old rows. */
    startRequest: jsonb("start_request").$type<LegacyStartRequest>(),
    /** Legacy (pre-v6) raids/start response; no longer written. */
    startResponse: jsonb("start_response").$type<Record<string, unknown>>(),
    riskUnits: integer("risk_units").notNull().default(0),
    poolReleased: integer("pool_released").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    /** 'match' (legacy roster raid) | 'world' (WORLD v6 shard-cycle) | 'tile' (hex tile room, WP-7). */
    kind: text("kind").$type<"match" | "world" | "tile">().notNull().default("match"),
    /** worldCycleOf cycle (world rows). */
    cycleId: integer("cycle_id"),
    shard: smallint("shard").notNull().default(0),
    /** Colyseus room id of the shard (the lobby's joinById target). */
    roomId: text("room_id"),
    /** GameServerBoot.serverId / instanceId of the process running the shard (void-orphans). */
    serverId: text("server_id"),
    instanceId: text("instance_id"),
    entryClosesAt: timestamp("entry_closes_at", { withTimezone: true }),
    /** Wipe (world) / started_at + MATCH.DURATION_MS (legacy): the void clocks run from here. */
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    bossKind: text("boss_kind").$type<BossKind>(),
    /** MapData zone id of the event boss's spot. */
    bossZone: text("boss_zone"),
    nextBossKind: text("next_boss_kind").$type<BossKind>(),
    nextBossZone: text("next_boss_zone"),
    /** Killer nickname (POST /api/world/event). */
    bossKilledBy: text("boss_killed_by"),
    bossKilledAt: timestamp("boss_killed_at", { withTimezone: true }),
    /** The boss bag (D19) was filled for this shard-cycle. */
    bossBagFilled: boolean("boss_bag_filled").notNull().default(false),
    // --- WP-3 --- (migration 033): this room may mint one legendary (BUDGET.LEGENDARY_PER_SERVER_DAY a UTC day).
    legendaryToken: text("legendary_token"),
    // --- WP-7 --- (migration 034, HW §5.4–§5.5, §14): a hex tile room (kind 'tile'): (world_id, tile_key, tile_cycle, reopen).
    worldId: text("world_id"),
    tileKey: text("tile_key"),
    tileCycle: integer("tile_cycle"),
    layoutId: text("layout_id"),
    mapHash: text("map_hash"),
    /** Public path of the host running the room ("/h1"): the client's room URL. */
    hostPath: text("host_path"),
    /** 0 = the cycle's first room; n > 0 = the n-th reopen after a host crash (only with reopen_empty). */
    reopen: smallint("reopen").notNull().default(0),
    reopenEmpty: boolean("reopen_empty").notNull().default(false),
    protocolV: smallint("protocol_v"),
    siteKind: text("site_kind"),
  },
  (t) => ({
    statusStarted: index("raids_status_started_idx").on(t.status, t.startedAt),
    worldCycle: index("raids_world_cycle_idx").on(t.kind, t.cycleId),
    statusEnds: index("raids_status_ends_idx").on(t.status, t.endsAt),
    // --- WP-3 --- (migration 033): today's legendary tokens.
    legendaryDay: index("raids_legendary_day_idx").on(t.startedAt).where(sql`legendary_token is not null`),
    // --- WP-7 --- (migration 034): one room per (world, tile, cycle, reopen); a reopen only empty.
    tileCycle: uniqueIndex("raids_tile_cycle").on(t.worldId, t.tileKey, t.tileCycle, t.reopen).where(sql`world_id is not null`),
    reopenEmpty: check("raids_reopen_empty", sql`${t.reopen} = 0 or ${t.reopenEmpty}`),
  }),
);

/**
 * Applied PlayerExitReport, one per entry (WORLD v6: entry_id is the idempotency guard; a report
 * without entryId is refused as unknown_entry). Old pre-v6 rows got a generated entry_id.
 */
export const raidExits = pgTable(
  "raid_exits",
  {
    entryId: uuid("entry_id").defaultRandom().primaryKey(),
    matchId: uuid("match_id").notNull(),
    /** Not a FK: guests have no users row but still report. */
    userId: uuid("user_id").notNull(),
    exit: text("exit").$type<ExitType>().notNull(),
    report: jsonb("report").$type<PlayerExitReport>().notNull(),
    /** CR actually credited (0 for guests). */
    credits: bigint("credits", { mode: "number" }).notNull().default(0),
    /** Autosell receipt at the applied multiplier (guests: what it would have paid). */
    sold: jsonb("sold").$type<JunkSellLine[]>().notNull().default(sql`'[]'::jsonb`),
    xp: integer("xp").notNull().default(0),
    guest: boolean("guest").notNull().default(false),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    cycleId: integer("cycle_id"),
    /** xpForExit lines (receipt / last-raid card). */
    xpLines: jsonb("xp_lines").$type<XpLine[]>().notNull().default(sql`'[]'::jsonb`),
    /** The grind part of xp (counts toward XP.DAILY_SOFT_CAP of later exits that day). */
    xpGrind: integer("xp_grind").notNull().default(0),
    onMapMs: integer("on_map_ms").notNull().default(0),
    /** npcKillCount (marauders + guards) and boss kills of this exit (NPC board). */
    npcKills: integer("npc_kills").notNull().default(0),
    bossKills: integer("boss_kills").notNull().default(0),
    /** Ranked PvP kills of this exit (D24). */
    pvpRanked: integer("pvp_ranked").notNull().default(0),
    /**
     * Guest carry-over (migration 024): the guest id of a guest extraction that was settled again for
     * the account in user_id when that guest registered or signed in (carryGuestExtract; guest is
     * then false). NULL for every exit settled directly.
     */
    carriedFrom: uuid("carried_from"),
    carriedAt: timestamp("carried_at", { withTimezone: true }),
    /** Guest save prompt (migration 025, lib/world/me.ts guestSave): when the lobby asked this guest to register. */
    savePromptAt: timestamp("save_prompt_at", { withTimezone: true }),
    // --- WP-13 --- (migration 039): the exit's A-11 counters (PlayerExitReport.telemetry, clamped by report-schemas.ts).
    telemetry: jsonb("telemetry").$type<ExitTelemetry>(),
  },
  (t) => ({
    user: index("raid_exits_user_idx").on(t.userId, t.at),
    /** One carry per guest (carryGuestExtract's check). */
    carriedFrom: index("raid_exits_carried_from_idx").on(t.carriedFrom).where(sql`carried_from is not null`),
    matchUser: index("raid_exits_match_user_idx").on(t.matchId, t.userId),
    cycle: index("raid_exits_cycle_idx").on(t.cycleId),
    /**
     * Time ranges answered from the index alone (migration 010, replaces raid_exits_at_idx): the NPC
     * leaderboard and its /me rank (lib/world/leaderboards.ts), /economy raids 24 h, admin exits and
     * active players. The heap rows carry the jsonb report and are an order of magnitude wider.
     */
    atCover: index("raid_exits_at_cover_idx").on(t.at, t.userId, t.guest, t.exit, t.credits, t.npcKills, t.bossKills),
  }),
);

export type RaidEntryStatus = "active" | "exited" | "voided";

/**
 * WORLD v6 entry: one stay of one user on a shard (minted by /api/world/join, admitted by
 * POST /api/raids/enter, idempotent per entry_id with the stored response replayed). One active
 * entry per user (partial unique index).
 */
export const raidEntries = pgTable(
  "raid_entries",
  {
    entryId: uuid("entry_id").primaryKey(),
    matchId: uuid("match_id").notNull(),
    cycleId: integer("cycle_id").notNull(),
    /** Not a FK: guests. */
    userId: uuid("user_id").notNull(),
    loadoutId: uuid("loadout_id"),
    guest: boolean("guest").notNull().default(false),
    freeKit: boolean("free_kit").notNull().default(true),
    status: text("status").$type<RaidEntryStatus>().notNull().default("active"),
    riskUnits: smallint("risk_units").notNull().default(0),
    /** Max uniqueTierScore among this entry's risk items. */
    maxTier: smallint("max_tier").notNull().default(0),
    /** Lost-pool items released for this entry (boss fill not counted). */
    released: smallint("released").notNull().default(0),
    /** Cycle clock at admission. */
    atMs: integer("at_ms").notNull().default(0),
    response: jsonb("response").$type<EntryResponse>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    // --- WP-1 --- (migration 032)
    /**
     * GS P-1: the guild of the session — the player's live guild at admission (null: guest or no
     * guild). Season points of the exit go here only while the player is still in it. Not a FK.
     */
    guildId: uuid("guild_id"),
    // --- WP-7 --- (migration 034, HW §7.5, §15): the session's world server and its current tile (WP-8 moves it on a hop),
    // the leg number (WP-8's raid_legs) and the party it dropped with (Z-9 mixed squads).
    worldId: text("world_id"),
    tileKey: text("tile_key"),
    legNo: smallint("leg_no").notNull().default(0),
    partyId: uuid("party_id"),
  },
  (t) => ({
    oneActive: uniqueIndex("raid_entries_one_active").on(t.userId).where(sql`status = 'active'`),
    // --- WP-7 --- (migration 034): who is on which tile now (world map guild badges, party/where).
    tileActive: index("raid_entries_tile_active_idx").on(t.worldId, t.tileKey).where(sql`status = 'active'`),
    match: index("raid_entries_match_idx").on(t.matchId, t.status),
    cycleUser: index("raid_entries_cycle_user_idx").on(t.cycleId, t.userId),
    userDay: index("raid_entries_user_day_idx").on(t.userId, t.createdAt),
  }),
);

/** WORLD v6: one row per human kill by a registered user (D24 ranked rule; Kills board). */
export const pvpKills = pgTable(
  "pvp_kills",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    killerId: uuid("killer_id").notNull(),
    victimId: uuid("victim_id").notNull(),
    matchId: uuid("match_id").notNull(),
    entryId: uuid("entry_id").notNull(),
    cycleId: integer("cycle_id"),
    ranked: boolean("ranked").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-8 --- (migration 035, HW §7.5, GS P-7): the guild snapshots of the killer's and the victim's sessions
    // (raid_entries.guild_id), the victim's session, its stake and damage, the tile and the kill time (raid_kills).
    killerGuildId: uuid("killer_guild_id"),
    victimGuildId: uuid("victim_guild_id"),
    victimEntryId: uuid("victim_entry_id"),
    victimStakeCents: integer("victim_stake_cents"),
    victimDmg: integer("victim_dmg"),
    tileKey: text("tile_key"),
    tier: smallint("tier"),
    killedAt: timestamp("killed_at", { withTimezone: true }),
    /** The killer's leg of the kill (raid_kills.leg_no; null: a Steppe or pre-WP-8 exit). */
    legNo: smallint("leg_no"),
  },
  (t) => ({
    pair: index("pvp_kills_pair_idx").on(t.killerId, t.victimId, t.at),
    board: index("pvp_kills_board_idx").on(t.ranked, t.at),
    cycle: index("pvp_kills_cycle_idx").on(t.cycleId),
    // --- WP-1 --- (migration 032): GS P-7's counted deaths of one victim in a UTC day (lib/season/points.ts countedKills).
    victim: index("pvp_kills_victim_idx").on(t.victimId, t.at),
  }),
);

/** Every CR change. UNIQUE(user, reason, ref) makes each credit idempotent. */
export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    delta: bigint("delta", { mode: "number" }).notNull(),
    /** autosell | giveaway | consumables | listing_fee | admin … */
    reason: text("reason").notNull(),
    refId: text("ref_id").notNull(),
    balanceAfter: bigint("balance_after", { mode: "number" }).notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("credit_ledger_once").on(t.userId, t.reason, t.refId),
    userAt: index("credit_ledger_user_at_idx").on(t.userId, t.at),
    reasonAt: index("credit_ledger_reason_at_idx").on(t.reason, t.at),
  }),
);

/**
 * Dog tags brought out, for the 24 h pair-repeat rule (same extractor + same victim: only the
 * first DOG_TAG.REPEAT_FREE are paid). victim_key = victim userId, or "nick:<label>" for guests.
 */
export const dogTagPayouts = pgTable(
  "dog_tag_payouts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    extractorId: uuid("extractor_id").notNull(),
    victimKey: text("victim_key").notNull(),
    matchId: uuid("match_id").notNull(),
    paid: boolean("paid").notNull(),
    cr: integer("cr").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pair: index("dog_tag_payouts_pair_idx").on(t.extractorId, t.victimKey, t.at),
  }),
);

/** Tunable economy state: autosell_mult (number), tax_acc (number), seeded_at … */
export const economyParams = pgTable("economy_params", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});

/** Daily KPI snapshot for /economy (economy memo §12). */
export const economyDaily = pgTable("economy_daily", {
  day: date("day").primaryKey(),
  data: jsonb("data").$type<Record<string, unknown>>().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ---------------------------------------------------------------------------- market (WP-W2)

/** Fixed-price listing. seller_id NULL = treasury / NPC lot. Prices in balance_cents minor units. */
export const listings = pgTable(
  "listings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    sellerId: uuid("seller_id").references(() => users.id, { onDelete: "set null" }),
    /** templateKey(item) at listing time (index / filters). */
    template: text("template").notNull(),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    /** CR listing fee paid (not refunded). */
    feeCr: integer("fee_cr").notNull().default(0),
    status: listingStatusEnum("status").notNull(),
    visibleAt: timestamp("visible_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    /** An item can be in at most one open listing. */
    oneOpen: uniqueIndex("listings_one_open_item")
      .on(t.itemId)
      .where(sql`status in ('pending', 'active')`),
    browse: index("listings_status_template_price_idx").on(t.status, t.template, t.priceMinor),
    seller: index("listings_seller_status_idx").on(t.sellerId, t.status),
    pricePos: check("listings_price_positive", sql`${t.priceMinor} > 0`),
  }),
);

export const trades = pgTable(
  "trades",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    listingId: uuid("listing_id")
      .notNull()
      .references(() => listings.id),
    itemId: uuid("item_id").notNull(),
    template: text("template").notNull(),
    rarity: smallint("rarity").notNull(),
    durability: doublePrecision("durability").notNull(),
    sellerId: uuid("seller_id"),
    buyerId: uuid("buyer_id").notNull(),
    priceMinor: bigint("price_minor", { mode: "bigint" }).notNull(),
    feeMinor: bigint("fee_minor", { mode: "bigint" }).notNull(),
    /** False for trades excluded from the price index (pair repeats, low dur, linked accounts). */
    countedForIndex: boolean("counted_for_index").notNull().default(true),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    oneTradePerListing: uniqueIndex("trades_listing_once").on(t.listingId),
    templateAt: index("trades_template_at_idx").on(t.template, t.at),
    buyerAt: index("trades_buyer_at_idx").on(t.buyerId, t.at),
    /** Latest trades of every template (lib/market/market.ts marketHistory; migration 010). */
    at: index("trades_at_idx").on(t.at),
  }),
);

/**
 * Market money journal (balance_cents unit). account = user uuid or "house" (fees, treasury
 * sales). UNIQUE(account, reason, ref) makes each money move idempotent.
 */
export const moneyLedger = pgTable(
  "money_ledger",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    account: text("account").notNull(),
    deltaMinor: bigint("delta_minor", { mode: "bigint" }).notNull(),
    /** buy | sale | fee | treasury_sale | topup | withdraw … */
    reason: text("reason").notNull(),
    refId: text("ref_id").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("money_ledger_once").on(t.account, t.reason, t.refId),
    accountAt: index("money_ledger_account_at_idx").on(t.account, t.at),
  }),
);

// ---------------------------------------------------------------------------- on-chain events

/**
 * Outbox of game results for the spoils_events program on Solana (lib/chain, README "On-chain").
 * Settlement enqueues a row in its own transaction (a savepoint: a failure here never breaks the
 * game flow); the cron worker /api/cron/chain-events sends due rows signed by the server authority.
 * kind: match | boss_kill | rare_extract. status: queued → sent, or failed after repeated program
 * rejections (transport errors keep a row queued). tx_sig / tx_valid_until: the last signed
 * transaction and the last block height its blockhash is valid for, so a retry first checks whether
 * that transaction landed instead of recording the event twice. payload holds internal ids; only
 * hashes of them go on chain.
 */
export const chainEvents = pgTable(
  "chain_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    kind: text("kind").$type<"match" | "boss_kill" | "rare_extract">().notNull(),
    /** match:<matchId> | boss:<matchId> | rare:<entryId>:<itemId or def>. */
    dedupeKey: text("dedupe_key").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<"queued" | "sent" | "failed">().notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    /** Program rejections only (queue.ts MAX_REJECTED_ATTEMPTS); attempts counts every claim. */
    rejections: integer("rejections").notNull().default(0),
    nextAt: timestamp("next_at", { withTimezone: true }).defaultNow().notNull(),
    txSig: text("tx_sig"),
    txValidUntil: bigint("tx_valid_until", { mode: "number" }),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }),
  },
  (t) => ({
    dedupe: uniqueIndex("chain_events_dedupe_idx").on(t.dedupeKey),
    due: index("chain_events_status_next_idx").on(t.status, t.nextAt),
    sent: index("chain_events_sent_at_idx").on(t.sentAt),
  }),
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type Match = typeof matches.$inferSelect;
export type MatchParticipant = typeof matchParticipants.$inferSelect;
export type Deposit = typeof deposits.$inferSelect;
export type Withdrawal = typeof withdrawals.$inferSelect;
export type MatchResult = typeof matchResults.$inferSelect;
export type Item = typeof items.$inferSelect;
export type NewItem = typeof items.$inferInsert;
export type ItemEvent = typeof itemEvents.$inferSelect;
export type Loadout = typeof loadouts.$inferSelect;
export type Raid = typeof raids.$inferSelect;
export type RaidExit = typeof raidExits.$inferSelect;
export type RaidEntry = typeof raidEntries.$inferSelect;
export type PvpKill = typeof pvpKills.$inferSelect;
export type CreditLedgerRow = typeof creditLedger.$inferSelect;
export type Listing = typeof listings.$inferSelect;
export type Trade = typeof trades.$inferSelect;
export type WalletLinkNonce = typeof walletLinkNonces.$inferSelect;
export type ChainEventRow = typeof chainEvents.$inferSelect;

// ---------------------------------------------------------------------------- friends and parties

/**
 * Friend pairs (lib/social/friends.ts, migration 005). One row per unordered pair: user_lo < user_hi,
 * so a pair cannot exist twice in either order. `pending` (requested_by sent it) → `accepted`; a
 * declined or cancelled request and a removed friend delete the row. Registered users only.
 */
export const friendships = pgTable(
  "friendships",
  {
    userLo: uuid("user_lo")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    userHi: uuid("user_hi")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    requestedBy: uuid("requested_by").notNull(),
    status: text("status").$type<"pending" | "accepted">().notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userLo, t.userHi] }),
    hi: index("friendships_user_hi_idx").on(t.userHi),
    ordered: check("friendships_ordered_pair", sql`${t.userLo} < ${t.userHi}`),
    requester: check("friendships_requester_in_pair", sql`${t.requestedBy} = ${t.userLo} or ${t.requestedBy} = ${t.userHi}`),
    status: check("friendships_status", sql`${t.status} in ('pending', 'accepted')`),
  }),
);

/** Menu presence: the last social poll (GET /api/party, /api/friends), written at most every 20 s. */
export const userPresence = pgTable("user_presence", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seenAt: timestamp("seen_at", { withTimezone: true }).notNull(),
});

/** A party of 2–4 (lib/social/party.ts). The leader is always one of its members. */
export const parties = pgTable("parties", {
  id: uuid("id").defaultRandom().primaryKey(),
  leaderId: uuid("leader_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  // --- WP-7 --- (migration 034, HW §8.3, §12.2): the leader's T1 pick for the party's drops ("q,r"; null = Auto).
  dropTile: text("drop_tile"),
});

/** Party membership; the primary key on user_id is the one-party-per-user rule. */
export const partyMembers = pgTable(
  "party_members",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "cascade" }),
    /** "Follow leader": the menu drops in on its own when the leader does (shown as ready). */
    follow: boolean("follow").notNull().default(false),
    joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    party: index("party_members_party_idx").on(t.partyId),
  }),
);

/** Pending party invites (accept / decline / cancel / kick delete them); dead after expires_at. */
export const partyInvites = pgTable(
  "party_invites",
  {
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "cascade" }),
    toId: uuid("to_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fromId: uuid("from_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.partyId, t.toId] }),
    to: index("party_invites_to_idx").on(t.toId),
  }),
);

/**
 * Party drops (@extract/shared PartyDropInfo): the leader pressed PLAY; members may follow with this
 * drop_id (signed into their JoinTicket) until expires_at. members = userIds at drop time.
 */
export const partyDrops = pgTable(
  "party_drops",
  {
    dropId: uuid("drop_id").primaryKey(),
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "cascade" }),
    cycle: integer("cycle").notNull(),
    matchId: uuid("match_id").notNull(),
    leaderId: uuid("leader_id").notNull(),
    members: jsonb("members").$type<string[]>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    partyAt: index("party_drops_party_created_idx").on(t.partyId, t.createdAt),
  }),
);

export type Friendship = typeof friendships.$inferSelect;
export type Party = typeof parties.$inferSelect;
export type PartyMember = typeof partyMembers.$inferSelect;
export type PartyInvite = typeof partyInvites.$inferSelect;
export type PartyDropRow = typeof partyDrops.$inferSelect;

// ---------------------------------------------------------------------------- admin

/**
 * Admin audit (lib/admin/params.ts, migration 006): one row per admin change (who, when, old → new).
 * action 'param_set' with target = the economy_params key. admin_nickname is copied so the row
 * still reads after the account is gone (admin_id then becomes NULL).
 */
export const adminAudit = pgTable(
  "admin_audit",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    adminId: uuid("admin_id").references(() => users.id, { onDelete: "set null" }),
    adminNickname: text("admin_nickname").notNull(),
    action: text("action").notNull(),
    target: text("target").notNull(),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    note: text("note"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    at: index("admin_audit_at_idx").on(t.at),
  }),
);

export type AdminAuditRow = typeof adminAudit.$inferSelect;

/**
 * Player analytics exclusions (migration 026, lib/admin/exclude.ts): our own QA accounts and guest
 * ids, kept out of every player metric in /admin. Admin accounts (users.role) are out without a row.
 * Filled by hand with SQL; actor_id is a users.id or a guest session id, so not a FK.
 */
export const analyticsExclude = pgTable("analytics_exclude", {
  actorId: uuid("actor_id").primaryKey(),
  note: text("note"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

// ------------------------------------------------------------------------------ player analytics

/** Platform of a request (lib/analytics/platform.ts): spoils.gg, the iDos client, the Android app, a Seeker phone. */
export type AnalyticsSource = "web" | "idos" | "apk" | "seeker";

/**
 * Active days (migration 027, lib/analytics/track.ts trackActivity): one row per actor (users.id or
 * guest session id, not a FK), UTC day and platform, upserted by the lobby load and PLAY under an
 * in-memory throttle. hits = throttled writes, not requests.
 */
export const activityDays = pgTable(
  "activity_days",
  {
    actorId: uuid("actor_id").notNull(),
    day: date("day").notNull(),
    source: text("source").$type<AnalyticsSource>().notNull(),
    guest: boolean("guest").notNull().default(false),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).defaultNow().notNull(),
    hits: integer("hits").notNull().default(1),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.actorId, t.day, t.source] }),
    day: index("activity_days_day_idx").on(t.day),
    source: check("activity_days_source", sql`${t.source} in ('web', 'idos', 'apk', 'seeker')`),
  }),
);

/**
 * Anonymous first-party visitors (migration 027, POST /api/visit): the `sv` cookie of the landing and
 * play pages with its first-touch attribution. No IP, no user agent. Written once.
 */
export const visitors = pgTable(
  "visitors",
  {
    visitorId: uuid("visitor_id").primaryKey(),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    source: text("source").$type<AnalyticsSource>().notNull(),
    referrerHost: text("referrer_host"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    landingPath: text("landing_path"),
  },
  (t) => ({
    source: check("visitors_source", sql`${t.source} in ('web', 'idos', 'apk', 'seeker')`),
  }),
);

/**
 * When and where an actor was first seen (migration 027): platform and attribution (copied from its
 * visitor when the `sv` cookie was there). Written once (on conflict do nothing).
 */
export const playerOrigin = pgTable(
  "player_origin",
  {
    actorId: uuid("actor_id").primaryKey(),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    source: text("source").$type<AnalyticsSource>().notNull(),
    guest: boolean("guest").notNull().default(false),
    visitorId: uuid("visitor_id"),
    referrerHost: text("referrer_host"),
    utmSource: text("utm_source"),
    utmMedium: text("utm_medium"),
    utmCampaign: text("utm_campaign"),
    landingPath: text("landing_path"),
  },
  (t) => ({
    visitor: index("player_origin_visitor_idx").on(t.visitorId).where(sql`visitor_id is not null`),
    source: check("player_origin_source", sql`${t.source} in ('web', 'idos', 'apk', 'seeker')`),
  }),
);

/**
 * Funnel steps (migration 027, lib/analytics/types.ts FUNNEL_STEPS): the first time a subject reached
 * a step. subject = a visitor id (landing_view, play_click) or an actor id (the rest); /admin/funnel
 * joins them per person (lib/admin/person.ts). returned_d1 is derived from activity_days, not stored.
 */
export const funnelEvents = pgTable(
  "funnel_events",
  {
    subjectId: uuid("subject_id").notNull(),
    step: text("step").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    source: text("source").$type<AnalyticsSource>(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.subjectId, t.step] }),
    at: index("funnel_events_at_idx").on(t.at),
    step: check(
      "funnel_events_step",
      sql`${t.step} in ('landing_view', 'play_click', 'session', 'map_join', 'first_raid_end', 'first_extract', 'second_raid', 'registered')`,
    ),
  }),
);

// ---------------------------------------------------------------------------- daily tasks (quests)

/**
 * Daily tasks (lib/quests, @extract/shared quests.ts, migration 008): QUEST.SLOTS rows per player.
 * A finished slot (done_day set) gets a new task on the next UTC day; an open one carries over with
 * its progress. rerolled_day = the UTC day of the slot's free swap (one per player per day). Dates
 * are UTC days.
 */
export const questSlots = pgTable(
  "quest_slots",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slot: smallint("slot").notNull(),
    questId: text("quest_id").notNull(),
    need: integer("need").notNull(),
    xp: integer("xp").notNull(),
    progress: integer("progress").notNull().default(0),
    issuedDay: date("issued_day").notNull(),
    doneDay: date("done_day"),
    rerolledDay: date("rerolled_day"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.slot] }),
    slotRange: check("quest_slots_slot_range", sql`${t.slot} >= 0 and ${t.slot} < 3`),
    progressRange: check("quest_slots_progress_range", sql`${t.progress} >= 0 and ${t.progress} <= ${t.need}`),
  }),
);

/**
 * Completed tasks: one row per (player, UTC day, slot), written in the exit transaction that
 * finished it. Σ xp of a day ≤ QUEST.DAILY_XP_MAX; count(*) per player = task marks.
 */
export const questLog = pgTable(
  "quest_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    slot: smallint("slot").notNull(),
    questId: text("quest_id").notNull(),
    xp: integer("xp").notNull(),
    /** The raid entry whose exit finished the task. */
    entryId: uuid("entry_id"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    userDaySlot: uniqueIndex("quest_log_user_day_slot_idx").on(t.userId, t.day, t.slot),
  }),
);

export type QuestSlotRow = typeof questSlots.$inferSelect;
export type QuestLogRow = typeof questLog.$inferSelect;

// ---------------------------------------------------------------------------- Alpha Pass (migration 011)
// PERMANENT: the alpha item wipe never touches these tables (docs/GAME_DESIGN.md §18e).

/** One row per AP award: (user, source, task, period) is unique, so an award never pays twice. */
export const passApLog = pgTable(
  "pass_ap_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** daily | weekly | tester */
    source: text("source").notNull(),
    /** Daily: "d<slot>", weekly: "w<slot>:<quest id>", tester: the tester task id. */
    task: text("task").notNull(),
    /** Daily: the UTC day, weekly: the week's Monday, tester: "once". */
    period: text("period").notNull(),
    ap: integer("ap").notNull(),
    /** Entry id of the exit, the bug report id, "survey". */
    ref: text("ref"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("pass_ap_log_once_idx").on(t.userId, t.source, t.task, t.period),
    source: check("pass_ap_log_source", sql`${t.source} in ('daily', 'weekly', 'tester')`),
    apPositive: check("pass_ap_log_ap_positive", sql`${t.ap} > 0`),
  }),
);

/** The week's PASS.WEEKLY_SLOTS weekly tasks per player (a new week re-rolls every slot). */
export const passWeekly = pgTable(
  "pass_weekly",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    slot: smallint("slot").notNull(),
    week: date("week").notNull(),
    questId: text("quest_id").notNull(),
    need: integer("need").notNull(),
    progress: integer("progress").notNull().default(0),
    doneAt: timestamp("done_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.slot] }),
    slotRange: check("pass_weekly_slot_range", sql`${t.slot} >= 0 and ${t.slot} < 3`),
    progressRange: check("pass_weekly_progress_range", sql`${t.progress} >= 0 and ${t.progress} <= ${t.need}`),
  }),
);

/** Granted cosmetics: claimed pass tiers, the alpha trophy, the invite reward. Never removed. */
export const passUnlocks = pgTable(
  "pass_unlocks",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    rewardId: text("reward_id").notNull(),
    source: text("source").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.rewardId] }),
    // 'donation': the iDos edition's Supporter / Patron titles (its crate shop, removed by loot v2; migration 017).
    // 'seeker': the Seeker Genesis Token frame and the Seeker skin (lib/seeker, migration 018).
    // 'skr': the Seeker skin while the linked wallet holds SKR (lib/seeker, migration 021; removed when it no longer does).
    // 'store': a cosmetic bought in the SPOILS store (lib/store, migration 031).
    // --- WP-3 --- 'cr': a CR cosmetic bought from the trader (lib/market/trader.ts buyCrCosmetic, migration 033).
    // --- WP-12 --- 'workshop': a skin printed in a guild workshop for its member (lib/guild/cosmetics.ts, migration 038).
    // --- WP-16 --- 'season': the season cosmetic of places 4–10, granted with the payout (lib/season/payout.ts, migration 041).
    source: check("pass_unlocks_source", sql`${t.source} in ('pass', 'trophy', 'invite', 'donation', 'seeker', 'skr', 'store', 'cr', 'workshop', 'season')`),
  }),
);

/** Bug reports from the Pass; an admin accepts one in /admin (the "Report a bug" tester task). */
export const bugReports = pgTable(
  "bug_reports",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    text: text("text").notNull(),
    context: text("context"),
    status: text("status").$type<"open" | "accepted" | "rejected">().notNull().default("open"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    reviewedAt: timestamp("reviewed_at", { withTimezone: true }),
    reviewedBy: uuid("reviewed_by"),
  },
  (t) => ({
    statusIdx: index("bug_reports_status_idx").on(t.status, t.createdAt),
    userIdx: index("bug_reports_user_idx").on(t.userId),
    status: check("bug_reports_status", sql`${t.status} in ('open', 'accepted', 'rejected')`),
  }),
);

/** The in-menu alpha survey: one answer set per player. */
export const alphaSurvey = pgTable("alpha_survey", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  answers: jsonb("answers").$type<Record<string, string>>().notNull(),
  at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
});

// ---------------------------------------------------------------------------- admin replays

/** Postgres bytea as a Node Buffer (drizzle-orm 0.36 has no built-in bytea column). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

/**
 * Admin replays (lib/admin/replay.ts, @extract/shared replay.ts, migration 007): one row per world
 * shard-cycle (match_id = raids.match_id, deliberately without FK). started_at = the cycle start;
 * ended_at is set by the final chunk (wipe / room closed); last_ms = cycle clock of the newest chunk
 * end; entries = human entries on the shard so far; bytes / raw_bytes = stored compressed /
 * uncompressed totals. The replays-retention cron deletes rows older than REPLAY.RETENTION_DAYS.
 */
export const replays = pgTable(
  "replays",
  {
    matchId: uuid("match_id").primaryKey(),
    cycleId: integer("cycle_id").notNull(),
    shard: smallint("shard").notNull(),
    mapId: text("map_id").notNull(),
    /** MAP_GEN_VERSION the shard's map was generated with (migration 009); null = unknown (older game server). */
    genVersion: smallint("gen_version"),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    lastMs: integer("last_ms").notNull().default(0),
    entries: integer("entries").notNull().default(0),
    chunks: integer("chunks").notNull().default(0),
    bytes: bigint("bytes", { mode: "number" }).notNull().default(0),
    rawBytes: bigint("raw_bytes", { mode: "number" }).notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    startedAt: index("replays_started_at_idx").on(t.startedAt),
    cycle: index("replays_cycle_idx").on(t.cycleId),
  }),
);

/** One deflate-raw compressed replay chunk (about a minute of cycle clock); idempotent by (match_id, seq). */
export const replayChunks = pgTable(
  "replay_chunks",
  {
    matchId: uuid("match_id")
      .notNull()
      .references(() => replays.matchId, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    startMs: integer("start_ms").notNull(),
    endMs: integer("end_ms").notNull(),
    frames: integer("frames").notNull(),
    events: integer("events").notNull(),
    bytes: integer("bytes").notNull(),
    rawBytes: integer("raw_bytes").notNull(),
    final: boolean("final").notNull().default(false),
    /** The chunk; null when it lives on disk (REPLAY_DIR, WP-13 migration 039: <dir>/<match_id>/<seq>.bin). */
    data: bytea("data"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.matchId, t.seq] }),
  }),
);

export type ReplayRow = typeof replays.$inferSelect;
export type ReplayChunkRow = typeof replayChunks.$inferSelect;

// ---------------------------------------------------------------------------- invariant check (B6)

/**
 * One nightly invariant check (lib/admin/invariants.ts, GET /api/cron/invariants, migration 012):
 * every check's status, failure count and up to 10 sample ids. Read-only checks; this table is the
 * only thing the run writes. Shown on /admin/invariants.
 */
export const invariantRuns = pgTable(
  "invariant_runs",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    /** cron | admin | test */
    trigger: text("trigger").notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { withTimezone: true }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    ok: boolean("ok").notNull(),
    /** Checks that failed or errored. */
    failed: integer("failed").notNull(),
    checks: jsonb("checks").$type<InvariantCheckResult[]>().notNull(),
  },
  (t) => ({
    startedAt: index("invariant_runs_started_at_idx").on(t.startedAt),
  }),
);

/** One check of an invariant run (stored in invariant_runs.checks). */
export interface InvariantCheckResult {
  key: string;
  title: string;
  status: "ok" | "fail" | "error";
  /** Offending rows (0 when ok). */
  count: number;
  /** Up to 10 offending ids (item, user, ledger ref …). */
  sample: string[];
  /** Totals or the error message. */
  detail?: string;
  ms: number;
}

export type InvariantRunRow = typeof invariantRuns.$inferSelect;

/**
 * On-chain operations (lib/onchain, migration 015). The server builds every transaction a player
 * signs and keeps its message here, so /api/onchain/submit only relays exactly what it built:
 * export (server-signed mint or vault transfer to the player's wallet), import (wallet → vault),
 * kit (SOL payment to the treasury), list / buy / cancel on the spoils_market escrow. Effects in
 * the game (item state, kit grant) are applied once, when the op turns `done`.
 */
export const onchainOps = pgTable(
  "onchain_ops",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id").notNull(),
    wallet: text("wallet").notNull(),
    /** export | import | kit | list | buy | cancel */
    action: text("action").notNull(),
    itemId: uuid("item_id"),
    asset: text("asset"),
    /** Lamports moved by the op (kit price, listing price), as text. */
    lamports: text("lamports"),
    /** Base64 transaction message the signer must sign (exact match at submit). */
    message: text("message").notNull(),
    /** prepared → sent → done | failed | expired */
    status: text("status").notNull().default("prepared"),
    signature: text("signature"),
    /** Fully signed transaction (base64) once known, so an unconfirmed send can be re-checked. */
    signedTx: text("signed_tx"),
    lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }).notNull(),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (t) => ({
    userIdx: index("onchain_ops_user_idx").on(t.userId, t.createdAt),
    statusIdx: index("onchain_ops_status_idx").on(t.status, t.createdAt),
    sigIdx: uniqueIndex("onchain_ops_signature_idx").on(t.signature),
  }),
);

// ---------------------------------------------------------------------------- iDos edition SPOILS shop

/**
 * Orders of the iDos edition's SPOILS shop (lib/idos/shop.ts, migration 017). One row per (user, client
 * request id), so a retried click finds its order instead of paying twice. pending → paid → delivered;
 * failed when iDos took nothing; refund_owed when iDos took part of the price (the 100k leg) and the rest
 * failed: we deliver nothing and owe the player `spoils_paid` back by hand. Amounts are whole SPOILS.
 */
export const idosOrders = pgTable(
  "idos_orders",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    product: text("product").notNull(),
    requestId: text("request_id").notNull(),
    usdCents: integer("usd_cents").notNull(),
    spoilsQuoted: bigint("spoils_quoted", { mode: "number" }).notNull(),
    spoilsPaid: bigint("spoils_paid", { mode: "number" }).notNull().default(0),
    status: text("status").$type<"pending" | "paid" | "delivered" | "failed" | "refund_owed">().notNull().default("pending"),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("idos_orders_request_idx").on(t.userId, t.requestId),
    productIdx: index("idos_orders_product_idx").on(t.product, t.status, t.createdAt),
    status: check("idos_orders_status", sql`${t.status} in ('pending', 'paid', 'delivered', 'failed', 'refund_owed')`),
  }),
);

// ---------------------------------------------------------------------------- SPOILS payment rails

/**
 * SPOILS payment intents (lib/spoils-pay, migration 029): one per thing bought (unique reason + ref_id),
 * priced in SPOILS base units (6 decimals) with its splits resolved at creation. Paid from the linked
 * wallet (one SPL transaction, memo spoils:pay:<id>, verified on chain) or from the iDos balance.
 * pending → paid → granted (the caller's grant handler ran) | refund_owed | cancelled.
 */
export const spoilsIntents = pgTable(
  "spoils_intents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    reason: text("reason").notNull(),
    refId: text("ref_id").notNull(),
    seasonId: text("season_id").notNull(),
    usdCents: integer("usd_cents"),
    priceUsd: doublePrecision("price_usd"),
    amountBase: bigint("amount_base", { mode: "number" }).notNull(),
    splits: jsonb("splits").$type<Array<Record<string, unknown>>>().notNull(),
    status: text("status").$type<"pending" | "paid" | "granted" | "refund_owed" | "cancelled">().notNull().default("pending"),
    backend: text("backend").$type<"wallet" | "idos">(),
    payer: text("payer"),
    txMessage: text("tx_message"),
    lastValidBlockHeight: bigint("last_valid_block_height", { mode: "number" }),
    lastSignature: text("last_signature"),
    idosLegs: jsonb("idos_legs").$type<Record<string, unknown>>(),
    detail: jsonb("detail").$type<Record<string, unknown>>(),
    grantError: text("grant_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    grantedAt: timestamp("granted_at", { withTimezone: true }),
  },
  (t) => ({
    ref: uniqueIndex("spoils_intents_ref_idx").on(t.reason, t.refId),
    userIdx: index("spoils_intents_user_idx").on(t.userId, t.createdAt),
    statusIdx: index("spoils_intents_status_idx").on(t.status, t.createdAt),
    status: check("spoils_intents_status", sql`${t.status} in ('pending', 'paid', 'granted', 'refund_owed', 'cancelled')`),
    backend: check("spoils_intents_backend", sql`${t.backend} is null or ${t.backend} in ('wallet', 'idos')`),
    amount: check("spoils_intents_amount", sql`${t.amountBase} > 0`),
  }),
);

/** Confirmations of intents: the wallet signature or the iDos ref, each usable once; one non-duplicate per intent. */
export const spoilsPayments = pgTable(
  "spoils_payments",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    intentId: uuid("intent_id")
      .notNull()
      .references(() => spoilsIntents.id),
    backend: text("backend").$type<"wallet" | "idos">().notNull(),
    signature: text("signature"),
    idosRef: text("idos_ref"),
    payer: text("payer"),
    amountBase: bigint("amount_base", { mode: "number" }).notNull(),
    slot: bigint("slot", { mode: "number" }),
    /** A second payment of an already paid intent: recorded for a refund, never granted. */
    duplicate: boolean("duplicate").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    sig: uniqueIndex("spoils_payments_signature_idx").on(t.signature),
    idosRef: uniqueIndex("spoils_payments_idos_ref_idx").on(t.idosRef),
    once: uniqueIndex("spoils_payments_once_idx").on(t.intentId).where(sql`not duplicate`),
    backend: check("spoils_payments_backend", sql`${t.backend} in ('wallet', 'idos')`),
    proof: check(
      "spoils_payments_proof",
      sql`(${t.backend} = 'wallet' and ${t.signature} is not null) or (${t.backend} = 'idos' and ${t.idosRef} is not null)`,
    ),
  }),
);

/** Where each paid intent's SPOILS went: on chain, the iDos developer share, or owed to the season pool. */
export const spoilsPaySplits = pgTable(
  "spoils_pay_splits",
  {
    intentId: uuid("intent_id")
      .notNull()
      .references(() => spoilsIntents.id),
    idx: smallint("idx").notNull(),
    kind: text("kind").$type<"owner" | "pool" | "recipient">().notNull(),
    wallet: text("wallet"),
    amountBase: bigint("amount_base", { mode: "number" }).notNull(),
    settlement: text("settlement").$type<"onchain" | "idos_dev_share" | "owed_to_pool">().notNull(),
    seasonId: text("season_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.intentId, t.idx] }),
    season: index("spoils_pay_splits_season_idx").on(t.seasonId, t.kind),
    kind: check("spoils_pay_splits_kind", sql`${t.kind} in ('owner', 'pool', 'recipient')`),
    settlement: check("spoils_pay_splits_settlement", sql`${t.settlement} in ('onchain', 'idos_dev_share', 'owed_to_pool')`),
    amount: check("spoils_pay_splits_amount", sql`${t.amountBase} > 0`),
  }),
);

/** Season prize pool: SPOILS in the pool wallet (onchain) + owed from iDos spends (owed; moved = already transferred). */
export const spoilsSeasonPool = pgTable(
  "spoils_season_pool",
  {
    seasonId: text("season_id").primaryKey(),
    onchainBase: bigint("onchain_base", { mode: "number" }).notNull().default(0),
    owedBase: bigint("owed_base", { mode: "number" }).notNull().default(0),
    movedBase: bigint("moved_base", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    nonneg: check(
      "spoils_season_pool_nonneg",
      sql`${t.onchainBase} >= 0 and ${t.owedBase} >= 0 and ${t.movedBase} >= 0 and ${t.movedBase} <= ${t.owedBase}`,
    ),
  }),
);

/**
 * Player market in SPOILS (lib/p2p, migration 031; docs/SPOILS_ECONOMY_V2.md «Сделано: рынок»). A lot
 * holds a stash unique (state 'listed') at a whole-SPOILS price. A buyer reserves it with a payment
 * intent (reason 'p2p', ref `<lot id>.<reserve_n>`, splits 95 % to the seller's linked wallet + 5 % fee
 * 50/50 owner / pool); the grant moves the item to the buyer once. A live reservation (reserved_until
 * ahead, or its intent already signed / paid) blocks other buyers, cancel and expiry.
 */
export const spoilsListings = pgTable(
  "spoils_listings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    itemId: uuid("item_id")
      .notNull()
      .references(() => items.id),
    sellerId: uuid("seller_id")
      .notNull()
      .references(() => users.id),
    /** templateKey(item) at listing time (filters). */
    template: text("template").notNull(),
    /** The price in whole units of `currency` (whole SPOILS, or CR since the 21.10 pivot; the column keeps its name). */
    priceSpoils: bigint("price_spoils", { mode: "number" }).notNull(),
    /** What the lot is priced in (migration 042): `spoils` — the wallet-to-wallet rails; `cr` — the CR ledger at once. */
    currency: text("currency").$type<"spoils" | "cr">().notNull().default("spoils"),
    status: text("status").$type<"active" | "sold" | "cancelled" | "expired">().notNull().default("active"),
    reserveN: integer("reserve_n").notNull().default(0),
    reservedBy: uuid("reserved_by"),
    reservedUntil: timestamp("reserved_until", { withTimezone: true }),
    intentId: uuid("intent_id"),
    buyerId: uuid("buyer_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    oneOpen: uniqueIndex("spoils_listings_one_open_item").on(t.itemId).where(sql`status = 'active'`),
    browse: index("spoils_listings_status_template_price_idx").on(t.status, t.template, t.priceSpoils),
    seller: index("spoils_listings_seller_status_idx").on(t.sellerId, t.status),
    status: check("spoils_listings_status", sql`${t.status} in ('active', 'sold', 'cancelled', 'expired')`),
    price: check("spoils_listings_price", sql`${t.priceSpoils} > 0`),
    currency: check("spoils_listings_currency", sql`${t.currency} in ('spoils', 'cr')`),
  }),
);

// ---------------------------------------------------------------------------- account linking

/**
 * One-time link codes (lib/account/link.ts, migration 020): a signed-in player issues a short code
 * (10 minutes, single use) and enters it on another device / account to sign in there or to merge
 * the two accounts. Only the sha256 of the normalized code is stored. Issuing a new code invalidates
 * the user's earlier unused ones; rows older than a day are pruned when codes are issued.
 */
export const accountLinkCodes = pgTable(
  "account_link_codes",
  {
    codeHash: text("code_hash").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
  },
  (t) => ({
    userIdx: index("account_link_codes_user_idx").on(t.userId),
  }),
);

export type AccountLinkCode = typeof accountLinkCodes.$inferSelect;

/**
 * SPOILS for daily tasks (lib/idos/spoils-grants.ts, migration 021): one row per task slot a linked
 * iDos player finished on a UTC day. quest_slot = n, the task's order that day (1st/2nd/3rd → iDos quest
 * spoils_slot{n}); task_slot = our slot 0..2 that finished it. grant_id `{day}:{n}:{userId}` is the idempotency key here
 * and the Cloud Code script's dedup key. pending → sent (iDos quest progress added) → claimed (Main) |
 * iou (Main_IOU while the reward pool is empty); failed after SPOILS_MAX_ATTEMPTS or a missed cycle.
 * amount_hint is what iDos said it paid (unknown until the claim). lease_until: a flush owns the row.
 */
export const spoilsGrants = pgTable(
  "spoils_grants",
  {
    grantId: text("grant_id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    idosUserId: text("idos_user_id").notNull(),
    questSlot: smallint("quest_slot").notNull(),
    taskSlot: smallint("task_slot").notNull(),
    day: date("day").notNull(),
    metric: text("metric").notNull(),
    questId: text("quest_id").notNull(),
    amountHint: bigint("amount_hint", { mode: "number" }),
    status: text("status").$type<"pending" | "sent" | "claimed" | "iou" | "failed">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    sentDay: date("sent_day"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    userIdx: index("spoils_grants_user_idx").on(t.userId, t.status),
    dayIdx: index("spoils_grants_day_idx").on(t.day),
    status: check("spoils_grants_status", sql`${t.status} in ('pending', 'sent', 'claimed', 'iou', 'failed')`),
    // 0 = a social task (lib/idos/spoils-social.ts, migration 022): a permanent iDos quest.
    slot: check("spoils_grants_slot", sql`${t.questSlot} between 0 and 3`),
  }),
);

/** Title-wide SPOILS grants a UTC day (the budget, env SPOILS_REWARD_DAILY_GRANTS; migration 021). */
export const spoilsGrantDays = pgTable("spoils_grant_days", {
  day: date("day").primaryKey(),
  grants: integer("grants").notNull().default(0),
});

/**
 * Social tasks "Earn SPOILS" (lib/idos/spoils-social.ts, migration 022): one row per task an account
 * started; done once verified (a spoils_grants row `social:{task}:{user}` then pays it). proof: the X post
 * URL or the Telegram user id. x_status_id is unique (one post pays once), x_author is the post's author.
 */
export const socialTaskProgress = pgTable(
  "social_task_progress",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    status: text("status").$type<"started" | "done">().notNull().default("started"),
    startedAt: timestamp("started_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
    proof: text("proof"),
    xStatusId: text("x_status_id"),
    xAuthor: text("x_author"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.taskId] }),
    xStatus: uniqueIndex("social_task_progress_x_status_idx").on(t.xStatusId),
    xAuthor: index("social_task_progress_x_author_idx").on(t.xAuthor),
    status: check("social_task_progress_status", sql`${t.status} in ('started', 'done')`),
  }),
);

/** The account's Telegram deep-link code and the Telegram user bound to it by the bot webhook (1:1). */
export const socialTgLinks = pgTable(
  "social_tg_links",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    code: text("code").notNull(),
    tgUserId: bigint("tg_user_id", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }),
  },
  (t) => ({
    code: uniqueIndex("social_tg_links_code_idx").on(t.code),
    tgUser: uniqueIndex("social_tg_links_tg_user_idx").on(t.tgUserId),
  }),
);

/** Title-wide social-task grants a UTC day (env SPOILS_SOCIAL_DAILY_GRANTS; migration 022). */
export const spoilsSocialDays = pgTable("spoils_social_days", {
  day: date("day").primaryKey(),
  grants: integer("grants").notNull().default(0),
});

// ---------------------------------------------------------------------------- guilds (migration 026)

/**
 * Guilds (lib/guild, docs/GUILDS.md layer 1). A disbanded guild keeps its row (disbanded_at) so its
 * tag stays held GUILD.TAG_HOLD_MS: the tag index covers every row, the name index live ones only.
 */
export const guilds = pgTable(
  "guilds",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    name: text("name").notNull(),
    /** Upper case A–Z 0–9, 2–4 chars (GUILD_TAG_RE). */
    tag: text("tag").notNull(),
    description: text("description").notNull().default(""),
    joinMode: text("join_mode").$type<"open" | "request" | "invite">().notNull().default("request"),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    disbandedAt: timestamp("disbanded_at", { withTimezone: true }),
    // --- WP-7 --- (migration 034, GS §5.6): the guild's home server and when it was last set by its leader.
    homeServerId: text("home_server_id"),
    homeSetAt: timestamp("home_set_at", { withTimezone: true }),
  },
  (t) => ({
    tag: uniqueIndex("guilds_tag_idx").on(t.tag),
    nameLive: uniqueIndex("guilds_name_live_idx").on(sql`lower(${t.name})`).where(sql`disbanded_at is null`),
    joinMode: check("guilds_join_mode", sql`${t.joinMode} in ('open', 'request', 'invite')`),
    tagFormat: check("guilds_tag_format", sql`${t.tag} ~ '^[A-Z0-9]{2,4}$'`),
    nameLength: check("guilds_name_length", sql`char_length(${t.name}) between 3 and 24`),
    descriptionLength: check("guilds_description_length", sql`char_length(${t.description}) <= 200`),
  }),
);

/** Guild membership; the primary key on user_id is the one-guild-per-player rule, one leader per guild. */
export const guildMembers = pgTable(
  "guild_members",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    guildId: uuid("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    role: text("role").$type<"leader" | "officer" | "member">().notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true }).defaultNow().notNull(),
    /** The newest guild_chat id this member has read (unread dot). */
    chatSeenId: bigint("chat_seen_id", { mode: "number" }).notNull().default(0),
    // --- WP-12 --- (migration 038)
    /** M-2: on a recruit seat since (joined below level 10 with the main seats full); NULL on a main seat. */
    recruitSince: timestamp("recruit_since", { withTimezone: true }),
  },
  (t) => ({
    guild: index("guild_members_guild_idx").on(t.guildId),
    oneLeader: uniqueIndex("guild_members_one_leader_idx").on(t.guildId).where(sql`role = 'leader'`),
    role: check("guild_members_role", sql`${t.role} in ('leader', 'officer', 'member')`),
  }),
);

/** Guild invites (officers and the leader send them); dead after expires_at (GUILD.INVITE_TTL_MS). */
export const guildInvites = pgTable(
  "guild_invites",
  {
    guildId: uuid("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    toId: uuid("to_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    fromId: uuid("from_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.guildId, t.toId] }),
    to: index("guild_invites_to_idx").on(t.toId),
  }),
);

/** Join requests to a `request`-mode guild (≤ GUILD.MAX_OPEN_REQUESTS open per player). */
export const guildRequests = pgTable(
  "guild_requests",
  {
    guildId: uuid("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.guildId, t.userId] }),
    user: index("guild_requests_user_idx").on(t.userId),
  }),
);

/** Guild chat (the last GUILD.CHAT_KEEP lines per guild). kind 'system' = "X joined" and the like. */
export const guildChat = pgTable(
  "guild_chat",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    guildId: uuid("guild_id")
      .notNull()
      .references(() => guilds.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    nickname: text("nickname").notNull().default(""),
    kind: text("kind").$type<"msg" | "system">().notNull().default("msg"),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-14 --- (migration 040): copied into chat_messages — a second run of 040 copies only rows without it.
    movedAt: timestamp("moved_at", { withTimezone: true }),
  },
  (t) => ({
    guildId: index("guild_chat_guild_id_idx").on(t.guildId, t.id),
    kind: check("guild_chat_kind", sql`${t.kind} in ('msg', 'system')`),
    bodyLength: check("guild_chat_body_length", sql`char_length(${t.body}) between 1 and 200`),
  }),
);

/** Chat reports (one per message and reporter), with a copy of the line for the admins. */
export const guildChatReports = pgTable(
  "guild_chat_reports",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    guildId: uuid("guild_id").references(() => guilds.id, { onDelete: "set null" }),
    reporterId: uuid("reporter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    authorId: uuid("author_id"),
    authorNickname: text("author_nickname").notNull().default(""),
    body: text("body").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-14 --- (migration 040): copied into chat_reports.
    movedAt: timestamp("moved_at", { withTimezone: true }),
  },
  (t) => ({
    once: uniqueIndex("guild_chat_reports_once_idx").on(t.messageId, t.reporterId),
    createdAt: index("guild_chat_reports_created_idx").on(t.createdAt),
  }),
);

/** The pause after leaving a guild or a kick (GUILD.LEAVE_COOLDOWN_MS): no guild until `until`. */
export const guildCooldowns = pgTable("guild_cooldowns", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  until: timestamp("until", { withTimezone: true }).notNull(),
});

/** "Ask to join" a party (lib/social/party.ts): the leader admits in one tap; dead after expires_at. */
export const partyRequests = pgTable(
  "party_requests",
  {
    partyId: uuid("party_id")
      .notNull()
      .references(() => parties.id, { onDelete: "cascade" }),
    fromId: uuid("from_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.partyId, t.fromId] }),
    from: index("party_requests_from_idx").on(t.fromId),
  }),
);

export type Guild = typeof guilds.$inferSelect;
export type GuildMember = typeof guildMembers.$inferSelect;

// ---------------------------------------------------------------------------- guilds on SPOILS + seasons (migration 030)

/**
 * A guild founded for SPOILS (14.10–21.10; since the pivot guilds cost CR and no new order is written): the name
 * and tag held by one payment intent (reason guild_create, ref = this id). The guild is created by the grant after
 * the payment (guild_id, lib/guild/guild.ts grantGuildCreate).
 */
export const guildCreateOrders = pgTable(
  "guild_create_orders",
  {
    id: uuid("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    intentId: uuid("intent_id")
      .notNull()
      .references(() => spoilsIntents.id),
    name: text("name").notNull(),
    tag: text("tag").notNull(),
    guildId: uuid("guild_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    intent: uniqueIndex("guild_create_orders_intent_idx").on(t.intentId),
    tag: index("guild_create_orders_tag_idx").on(t.tag),
    name: index("guild_create_orders_name_idx").on(sql`lower(${t.name})`),
    user: index("guild_create_orders_user_idx").on(t.userId, t.createdAt),
  }),
);

/** Season pass (lib/season/pass.ts): one per player per season; a holder is «verified». */
export const seasonPasses = pgTable(
  "season_passes",
  {
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    intentId: uuid("intent_id").references(() => spoilsIntents.id),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.userId] }),
    intent: uniqueIndex("season_passes_intent_idx").on(t.intentId),
  }),
);

/**
 * Season points ledger (lib/season/award.ts): one row per earning, also when it counts 0 (`zero_reason`, GS §2.12);
 * guild = the raid session's guild (GS P-1), null for a personal-only row. Append-only (GS §8.7, a trigger of
 * migration 037): a void is a compensating row (`voids_id`, `rule`, points ≤ 0).
 */
export const seasonPoints = pgTable(
  "season_points",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    seasonId: text("season_id").notNull(),
    // --- WP-11 --- (migration 037): null = a personal-only row (no_guild, guild_changed, level, staff).
    guildId: uuid("guild_id"),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    source: text("source").$type<"extract" | "donate" | "trophy" | "boss" | "pvp" | "verified_daily">().notNull(),
    refId: text("ref_id").notNull(),
    rawPoints: integer("raw_points").notNull(),
    points: integer("points").notNull(),
    week: date("week").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-11 --- (migration 037)
    /** Tile tier of the row (P-3 depth, P-6 boss, P-7 kill); null for verified_daily. */
    tier: smallint("tier"),
    /** Leg of the session (HW §7.5; 1 on the Steppe). */
    legNo: smallint("leg_no"),
    /** Why points < raw_points or why the guild does not get it (GS §2.12); null = counted in full. */
    zeroReason: text("zero_reason"),
    /** A compensating row: the row it voids (points ≤ 0). */
    voidsId: bigint("voids_id", { mode: "number" }),
    /** Rule of a compensating row (P-11, P-12, A-2, …). */
    rule: text("rule"),
    /** The account that earned the row when a merge re-pointed user_id (GS §5.7). */
    origUserId: uuid("orig_user_id"),
    /** The account the T−21 roster names, kept when a merge re-points the row after the roster lock (GS §5.7, M-8). */
    lockUserId: uuid("lock_user_id"),
    /** pvp: the victim's session guild (P-7 pair limit, P-12). */
    victimGuildId: uuid("victim_guild_id"),
  },
  (t) => ({
    ref: uniqueIndex("season_points_ref_idx").on(t.source, t.refId),
    member: index("season_points_member_idx").on(t.seasonId, t.userId, t.guildId),
    guild: index("season_points_guild_idx").on(t.seasonId, t.guildId),
    // --- WP-1 --- (migration 032): GS P-8's verified bonuses of one guild in a UTC day, without reading the guild's whole season.
    verifiedDay: index("season_points_verified_day_idx").on(t.seasonId, t.guildId, t.at).where(sql`source = 'verified_daily'`),
    // --- WP-11 --- (migration 037)
    week: index("season_points_week_idx").on(t.seasonId, t.week),
    voids: index("season_points_voids_idx").on(t.voidsId).where(sql`voids_id is not null`),
    userWeek: index("season_points_user_week_idx").on(t.seasonId, t.userId, t.week),
    /** P-7: the victim guild's non-PvP points over the last 7 days, any season (lib/season/award.ts guildNonPvp). */
    guildAt: index("season_points_guild_at_idx").on(t.guildId, t.at).where(sql`guild_id is not null`),
    source: check("season_points_source", sql`${t.source} in ('extract', 'donate', 'trophy', 'boss', 'pvp', 'verified_daily')`),
    amounts: check("season_points_amounts", sql`${t.rawPoints} >= ${t.points}`),
    sign: check("season_points_sign", sql`(${t.voidsId} is null and ${t.points} >= 0) or (${t.voidsId} is not null and ${t.points} <= 0)`),
  }),
);

/**
 * Per guild and season week (`week` = the week's first day): the cache of the guild week (lib/season/week-close.ts,
 * GS P-13) — points (raid sources) + bonus (verified) = S of the week's score holders, raw, w = the knee of S,
 * closed, reached_at, digest. The board reads the journal; the cache is written at the week close.
 */
export const seasonGuildWeeks = pgTable(
  "season_guild_weeks",
  {
    seasonId: text("season_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    week: date("week").notNull(),
    points: integer("points").notNull().default(0),
    bonus: integer("bonus").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    // --- WP-11 --- (migration 037)
    raw: integer("raw").notNull().default(0),
    w: integer("w").notNull().default(0),
    closed: boolean("closed").notNull().default(false),
    reachedAt: timestamp("reached_at", { withTimezone: true }),
    digest: text("digest"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.guildId, t.week] }),
    nonneg: check("season_guild_weeks_nonneg", sql`${t.points} >= 0 and ${t.bonus} >= 0`),
  }),
);

// --- WP-3 --- (migration 033): loot v2 economy (docs/HEX_WORLD.md §10.14–§10.15)

/** The SPOILS price once a minute (cron spoils-price): the intent price guard (SHOP_GUARD.INTENT). */
export const spoilsPriceSamples = pgTable(
  "spoils_price_samples",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    usdPerSpoils: doublePrecision("usd_per_spoils").notNull(),
    /** jupiter | dbc | test */
    source: text("source").notNull(),
  },
  (t) => ({
    at: index("spoils_price_samples_at_idx").on(t.at),
    price: check("spoils_price_samples_price", sql`${t.usdPerSpoils} > 0`),
  }),
);

/** Every automatic step of a public economy parameter (mint_mult_t<N>, autosell): "Economy changes" (HW §10.15). */
export const economyParamLog = pgTable(
  "economy_param_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    key: text("key").notNull(),
    fromValue: jsonb("from_value"),
    toValue: jsonb("to_value").notNull(),
    /** regulator | autosell | manual */
    reason: text("reason").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    keyAt: index("economy_param_log_key_at_idx").on(t.key, t.at),
  }),
);

// ---------------------------------------------------------------------------- integrity (WP-13)
// --- WP-13 --- (migration 039; docs/GUILD_SEASON_RULES.md §8, docs/HEX_WORLD.md §13)

/**
 * Session marks (GS §8.2): per account, UTC day and kind, an HMAC (INTEGRITY_HASH_SECRET, salt = the
 * season) of the network prefix, the device fingerprint or the visitor cookie — never the value.
 * Kept INTEGRITY.MARKS.RETENTION_DAYS (the integrity cron deletes older days). Not a FK: guests.
 */
export const sessionMarks = pgTable(
  "session_marks",
  {
    userId: uuid("user_id").notNull(),
    day: date("day").notNull(),
    kind: text("kind").$type<"ip" | "dev" | "visitor">().notNull(),
    hash: text("hash").notNull(),
    salt: text("salt").notNull(),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).defaultNow().notNull(),
    hits: integer("hits").notNull().default(1),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.day, t.kind, t.hash] }),
    match: index("session_marks_match_idx").on(t.kind, t.hash, t.day),
    day: index("session_marks_day_idx").on(t.day),
    kindKnown: check("session_marks_kind", sql`${t.kind} in ('ip', 'dev', 'visitor')`),
  }),
);

/** Funding root of a linked wallet (lib/integrity/roots.ts): the source of its first incoming SOL, INTEGRITY.ROOT_HOPS back. */
export const walletRoots = pgTable(
  "wallet_roots",
  {
    wallet: text("wallet").primaryKey(),
    status: text("status").$type<"pending" | "resolved" | "whitelisted" | "unknown" | "failed">().notNull().default("pending"),
    /** Funders, nearest first (each { wallet, sig }). */
    path: jsonb("path").$type<Array<{ wallet: string; sig: string }>>().notNull().default(sql`'[]'::jsonb`),
    root: text("root"),
    firstSig: text("first_sig"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    checkedAt: timestamp("checked_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    root: index("wallet_roots_root_idx").on(t.root).where(sql`root is not null`),
    status: index("wallet_roots_status_idx").on(t.status, t.checkedAt),
    statusKnown: check("wallet_roots_status", sql`${t.status} in ('pending', 'resolved', 'whitelisted', 'unknown', 'failed')`),
  }),
);

/** One evidence entry of a pair (lib/integrity/graph.ts): the signal, a match label (never a raw value), when, from where. */
export interface AccountLinkEvidence {
  signal: string;
  detail: string;
  at: number;
  source: string;
}

/** A pair of accounts (user_lo < user_hi) and its direct strong signals; linked = weight ≥ INTEGRITY.LINK_MIN_WEIGHT (GS §8.2). */
export const accountLinks = pgTable(
  "account_links",
  {
    userLo: uuid("user_lo").notNull(),
    userHi: uuid("user_hi").notNull(),
    weight: smallint("weight").notNull().default(0),
    linked: boolean("linked").notNull().default(false),
    evidence: jsonb("evidence").$type<AccountLinkEvidence[]>().notNull().default(sql`'[]'::jsonb`),
    firstAt: timestamp("first_at", { withTimezone: true }).defaultNow().notNull(),
    linkedAt: timestamp("linked_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userLo, t.userHi] }),
    hi: index("account_links_hi_idx").on(t.userHi),
    order: check("account_links_order", sql`${t.userLo} < ${t.userHi}`),
  }),
);

export type IntegrityFlagRow = typeof integrityFlags.$inferSelect;

/** Detector findings (GS §8.3), idempotent by (rule, subject_id, window_key); evidence is merged per detector on a repeat. */
export const integrityFlags = pgTable(
  "integrity_flags",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    rule: text("rule").notNull(),
    detector: text("detector").notNull(),
    subjectKind: text("subject_kind").$type<"user" | "guild" | "pair" | "group">().notNull(),
    subjectId: text("subject_id").notNull(),
    side: text("side").$type<"killer" | "victim" | "self">().notNull(),
    windowKey: text("window_key").notNull(),
    seasonId: text("season_id"),
    /** Accounts the flag is about (merge refusal, dossiers). */
    userIds: uuid("user_ids").array().notNull(),
    guildId: uuid("guild_id"),
    status: text("status").$type<"open" | "dismissed" | "confirmed">().notNull().default("open"),
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by"),
    resolution: text("resolution"),
  },
  (t) => ({
    window: uniqueIndex("integrity_flags_window_idx").on(t.rule, t.subjectId, t.windowKey),
    status: index("integrity_flags_status_idx").on(t.status, t.createdAt),
    guild: index("integrity_flags_guild_idx").on(t.guildId).where(sql`guild_id is not null`),
    subjectKind: check("integrity_flags_subject_kind", sql`${t.subjectKind} in ('user', 'guild', 'pair', 'group')`),
    side: check("integrity_flags_side", sql`${t.side} in ('killer', 'victim', 'self')`),
    statusKnown: check("integrity_flags_status", sql`${t.status} in ('open', 'dismissed', 'confirmed')`),
  }),
);

/** Chat and season sanctions (GS §8.4); a live `ban` closes the account's sessions in caller(). */
export const userSanctions = pgTable(
  "user_sanctions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull(),
    kind: text("kind").$type<SanctionKind>().notNull(),
    scope: text("scope").$type<"chat" | "season" | "account">().notNull(),
    seasonId: text("season_id"),
    reason: text("reason").notNull(),
    until: timestamp("until", { withTimezone: true }),
    source: text("source").$type<"auto" | "admin">().notNull(),
    by: uuid("by"),
    flagId: bigint("flag_id", { mode: "number" }),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedBy: uuid("revoked_by"),
    revokeNote: text("revoke_note"),
    appealId: bigint("appeal_id", { mode: "number" }),
    // --- WP-14 --- (migration 040): a chat sanction's channel scope — null every chat channel, 'g' Global only (HW §11.4–§11.5).
    chatScope: text("chat_scope").$type<"g" | "guild" | "party">(),
  },
  (t) => ({
    user: index("user_sanctions_user_idx").on(t.userId, t.at),
    live: index("user_sanctions_live_idx").on(t.kind, t.userId).where(sql`revoked_at is null`),
    kindKnown: check(
      "user_sanctions_kind",
      sql`${t.kind} in ('warn', 'strike', 'chat_hide', 'chat_mute', 'chat_shadow', 'chat_ban', 'name_reset', 'reports_ignored', 'no_points', 'no_prize', 'ban')`,
    ),
    scopeKnown: check("user_sanctions_scope", sql`${t.scope} in ('chat', 'season', 'account')`),
    sourceKnown: check("user_sanctions_source", sql`${t.source} in ('auto', 'admin')`),
    // --- WP-14 --- (migration 040)
    chatScopeKnown: check("user_sanctions_chat_scope", sql`${t.chatScope} is null or ${t.chatScope} in ('g', 'guild', 'party')`),
  }),
);

/** One appeal per sanction (GS §8.4, HW §11.5). */
export const sanctionAppeals = pgTable(
  "sanction_appeals",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sanctionId: bigint("sanction_id", { mode: "number" }).notNull(),
    userId: uuid("user_id").notNull(),
    text: text("text").notNull(),
    status: text("status").$type<"open" | "upheld" | "granted">().notNull().default("open"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: uuid("decided_by"),
    decision: text("decision"),
  },
  (t) => ({
    sanction: uniqueIndex("sanction_appeals_sanction_idx").on(t.sanctionId),
    status: index("sanction_appeals_status_idx").on(t.status, t.at),
    statusKnown: check("sanction_appeals_status", sql`${t.status} in ('open', 'upheld', 'granted')`),
  }),
);

/** Replays kept past the retention (GS §8.5): never deleted while a pin holds (until null = no end). */
export const replayPins = pgTable(
  "replay_pins",
  {
    matchId: uuid("match_id").notNull(),
    reason: text("reason").$type<"flag" | "weekly" | "admin">().notNull(),
    ref: text("ref").notNull().default(""),
    until: timestamp("until", { withTimezone: true }),
    by: uuid("by"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.matchId, t.reason, t.ref] }),
    until: index("replay_pins_until_idx").on(t.until),
    reasonKnown: check("replay_pins_reason", sql`${t.reason} in ('flag', 'weekly', 'admin')`),
  }),
);

/** Quest SPOILS and the season pool (GS §8.9, lib/spoils-pay/faucet.ts): base units (read as text in SQL, like spoils_season_pool). */
export const spoilsFaucet = pgTable(
  "spoils_faucet",
  {
    userId: uuid("user_id").notNull(),
    seasonId: text("season_id").notNull(),
    receivedBase: bigint("received_base", { mode: "number" }).notNull().default(0),
    idosSpentBase: bigint("idos_spent_base", { mode: "number" }).notNull().default(0),
    poolSkippedBase: bigint("pool_skipped_base", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.seasonId] }),
    nonneg: check("spoils_faucet_nonneg", sql`${t.receivedBase} >= 0 and ${t.idosSpentBase} >= 0 and ${t.poolSkippedBase} >= 0`),
  }),
);

// --- WP-11 --- (migration 037; docs/GUILD_SEASON_RULES.md §1–§3, §6, §8.7)

/** Seasons (GS §1): one row per season, written once and shown publicly; points belong to the season holding their time. */
export const seasons = pgTable(
  "seasons",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }),
    rulesVersion: text("rules_version").notNull(),
    rulesSha256: text("rules_sha256"),
    rosterLockAt: timestamp("roster_lock_at", { withTimezone: true }),
    status: text("status").$type<"preseason" | "live" | "final">().notNull().default("live"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    starts: index("seasons_starts_idx").on(t.startsAt),
    status: check("seasons_status", sql`${t.status} in ('preseason', 'live', 'final')`),
    dates: check("seasons_dates", sql`${t.endsAt} is null or ${t.endsAt} > ${t.startsAt}`),
  }),
);

/** Public changelog of everything that touches the competition (GS §8.7): time, was → now, reason. */
export const seasonRulesChangelog = pgTable(
  "season_rules_changelog",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    seasonId: text("season_id").notNull(),
    version: text("version").notNull(),
    effectiveWeek: integer("effective_week"),
    param: text("param").notNull(),
    oldValue: jsonb("old_value"),
    newValue: jsonb("new_value"),
    reason: text("reason").notNull(),
    by: uuid("by"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    season: index("season_rules_changelog_season_idx").on(t.seasonId, t.at),
  }),
);

/** A closed week's public digest (GS §8.7): sha256 of its ordered rows and the totals per guild. */
export const seasonWeekDigests = pgTable(
  "season_week_digests",
  {
    seasonId: text("season_id").notNull(),
    week: date("week").notNull(),
    weekNo: integer("week_no").notNull(),
    sha256: text("sha256").notNull(),
    rowCount: integer("row_count").notNull(),
    totals: jsonb("totals").$type<Record<string, unknown>>().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.week] }),
  }),
);

/** GS P-11: counted and raw points of one account in one season week (Σ its rows = counted). */
export const seasonUserWeeks = pgTable(
  "season_user_weeks",
  {
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id").notNull(),
    week: date("week").notNull(),
    counted: integer("counted").notNull().default(0),
    raw: integer("raw").notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.userId, t.week] }),
  }),
);

/** GS M-8: one prize claim per account and season — the guild of its T−21 roster row. */
export const seasonClaims = pgTable(
  "season_claims",
  {
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.userId] }),
    guild: index("season_claims_guild_idx").on(t.seasonId, t.guildId),
  }),
);

/** GS M-8: the T−21 roster (cron season-roster-lock, written once): the score holders at the lock. */
export const seasonRosters = pgTable(
  "season_rosters",
  {
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    kind: text("kind").$type<"member" | "kicked">().notNull().default("member"),
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    lockedAt: timestamp("locked_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.userId] }),
    guild: index("season_rosters_guild_idx").on(t.seasonId, t.guildId),
    kind: check("season_rosters_kind", sql`${t.kind} in ('member', 'kicked')`),
  }),
);

/** The season's standings at the review (WP-16): `removed` + rule drops a guild from the prizes (GS §7.2). */
export const seasonResults = pgTable(
  "season_results",
  {
    seasonId: text("season_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    pos: integer("pos").notNull(),
    prizeRank: integer("prize_rank"),
    score: integer("score").notNull(),
    status: text("status").$type<"draft" | "provisional" | "final" | "removed">().notNull().default("draft"),
    rule: text("rule"),
    note: text("note"),
    data: jsonb("data").$type<Record<string, unknown>>(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.guildId] }),
    status: check("season_results_status", sql`${t.status} in ('draft', 'provisional', 'final', 'removed')`),
  }),
);

/** The board's daily snapshot (GS §6.6 «Daily standings», the trend arrow of §6.1). */
export const seasonBoardDaily = pgTable(
  "season_board_daily",
  {
    seasonId: text("season_id").notNull(),
    day: date("day").notNull(),
    guildId: uuid("guild_id").notNull(),
    pos: integer("pos").notNull(),
    score: integer("score").notNull(),
    weekCounted: integer("week_counted").notNull().default(0),
    /** The week of the snapshot's This week board (the trend of that tab), and the guild's place on it (null: not on it). */
    week: date("week"),
    weekPos: integer("week_pos"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.day, t.guildId] }),
  }),
);

/** Hold / release of point rows (GS §8.7): the latest mark of a row wins. */
export const seasonPointMarks = pgTable(
  "season_point_marks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    pointId: bigint("point_id", { mode: "number" }).notNull(),
    kind: text("kind").$type<"hold" | "release">().notNull(),
    rule: text("rule"),
    flagId: bigint("flag_id", { mode: "number" }),
    by: uuid("by"),
    note: text("note"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    point: index("season_point_marks_point_idx").on(t.pointId, t.at),
    kind: check("season_point_marks_kind", sql`${t.kind} in ('hold', 'release')`),
  }),
);

// --- WP-14 --- (migration 040; docs/HEX_WORLD.md §11)

/** Revisions of chat lines: an insert and every later change of a line take the next one (lib/chat). */
export const chatRevSeq = pgSequence("chat_rev_seq");

export type ChatLineState = "ok" | "hidden" | "shadow" | "deleted" | "queued";

/**
 * Every chat line (HW §11.1): Global `g:<world>`, Guild `guild:<id>`, Party `party:<id>`, the feed `sys:<world>`.
 * A poll reads `rev > after` per channel: a hidden, deleted or unhidden line takes a new revision and reaches the
 * clients like a new one. `to_user` — only that account sees the line; `mentions` — the accounts an @Nick named.
 */
export const chatMessages = pgTable(
  "chat_messages",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    rev: bigint("rev", { mode: "number" }).notNull().default(sql`nextval('chat_rev_seq'::regclass)`),
    channel: text("channel").notNull(),
    ckind: text("ckind").$type<"g" | "guild" | "party" | "sys">().notNull(),
    userId: uuid("user_id"),
    nickname: text("nickname").notNull().default(""),
    tag: text("tag"),
    kind: text("kind").$type<"msg" | "system" | "feed">().notNull().default("msg"),
    body: text("body").notNull(),
    meta: jsonb("meta").$type<Record<string, unknown>>(),
    mentions: uuid("mentions").array(),
    state: text("state").$type<ChatLineState>().notNull().default("ok"),
    toUser: uuid("to_user"),
    deletedBy: uuid("deleted_by"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    channelRev: index("chat_messages_channel_rev_idx").on(t.channel, t.rev),
    channelId: index("chat_messages_channel_id_idx").on(t.channel, t.id),
    channelAt: index("chat_messages_channel_at_idx").on(t.channel, t.createdAt),
    user: index("chat_messages_user_idx").on(t.userId, t.createdAt).where(sql`user_id is not null`),
    ckindAt: index("chat_messages_ckind_at_idx").on(t.ckind, t.createdAt),
    mentions: index("chat_messages_mentions_idx").using("gin", t.mentions).where(sql`mentions is not null`),
    queued: index("chat_messages_queued_idx").on(t.channel, t.id).where(sql`state = 'queued'`),
    ckindKnown: check("chat_messages_ckind", sql`${t.ckind} in ('g', 'guild', 'party', 'sys')`),
    kindKnown: check("chat_messages_kind", sql`${t.kind} in ('msg', 'system', 'feed')`),
    stateKnown: check("chat_messages_state", sql`${t.state} in ('ok', 'hidden', 'shadow', 'deleted', 'queued')`),
    bodyLength: check("chat_messages_body_length", sql`char_length(${t.body}) between 1 and 500`),
  }),
);

/** The newest line id an account has read in a channel (unread badges, PartyStateDto.chat). */
export const chatCursors = pgTable(
  "chat_cursors",
  {
    userId: uuid("user_id").notNull(),
    channel: text("channel").notNull(),
    lastReadId: bigint("last_read_id", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.channel] }),
    channel: index("chat_cursors_channel_idx").on(t.channel),
  }),
);

/** «Block» by account (≤ CHAT.BLOCK_MAX): lines cut on the server, no party invites or friend requests between the two. */
export const userBlocks = pgTable(
  "user_blocks",
  {
    userId: uuid("user_id").notNull(),
    blockedId: uuid("blocked_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.blockedId] }),
    blocked: index("user_blocks_blocked_idx").on(t.blockedId),
    notSelf: check("user_blocks_not_self", sql`${t.userId} <> ${t.blockedId}`),
  }),
);

/** A report on a line (HW §11.5): a copy of it, ±CHAT.REPORT.CONTEXT_LINES of context, the reporter's group at the time. */
export const chatReports = pgTable(
  "chat_reports",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    messageId: bigint("message_id", { mode: "number" }).notNull(),
    channel: text("channel").notNull(),
    /** null — an automatic report (a spam wave, CHAT.FILTER.WAVE). */
    reporterId: uuid("reporter_id"),
    authorId: uuid("author_id"),
    authorNickname: text("author_nickname").notNull().default(""),
    body: text("body").notNull(),
    reason: text("reason").$type<"spam" | "abuse" | "scam" | "cheating" | "other">().notNull(),
    context: jsonb("context").$type<Array<{ id: number; nick: string; text: string; at: number }>>().notNull().default(sql`'[]'::jsonb`),
    /** The reporter's guild id, or `none`, when filed (all guildless reporters are one group). */
    reporterGroup: text("reporter_group"),
    /** The reporter qualified for the auto action when filing (age, level, not reports_ignored). */
    counts: boolean("counts").notNull().default(false),
    status: text("status").$type<"open" | "confirmed" | "rejected">().notNull().default("open"),
    /** 1 — the author drew an auto action: the group goes to the top of the queue. */
    priority: smallint("priority").notNull().default(0),
    auto: boolean("auto").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    decidedBy: uuid("decided_by"),
  },
  (t) => ({
    once: uniqueIndex("chat_reports_once_idx").on(t.messageId, t.reporterId),
    author: index("chat_reports_author_idx").on(t.authorId, t.createdAt),
    reporter: index("chat_reports_reporter_idx").on(t.reporterId, t.createdAt),
    queue: index("chat_reports_queue_idx").on(t.status, t.priority, t.createdAt),
    reasonKnown: check("chat_reports_reason", sql`${t.reason} in ('spam', 'abuse', 'scam', 'cheating', 'other')`),
    statusKnown: check("chat_reports_status", sql`${t.status} in ('open', 'confirmed', 'rejected')`),
  }),
);

/** Per channel: the admin's slow mode and lock, Global's auto slow mode (hysteresis), the last system line (feed gaps). */
export const chatChannelSettings = pgTable(
  "chat_channel_settings",
  {
    channel: text("channel").primaryKey(),
    slowMs: integer("slow_ms").notNull().default(0),
    locked: boolean("locked").notNull().default(false),
    autoSlowMs: integer("auto_slow_ms").notNull().default(0),
    /** Since when Global has had fewer than CHAT.SLOW.RELEASE_BELOW lines a minute (null — not quiet). */
    quietSince: timestamp("quiet_since", { withTimezone: true }),
    lastSysAt: timestamp("last_sys_at", { withTimezone: true }),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    slow: check("chat_channel_settings_slow", sql`${t.slowMs} between 0 and 120000 and ${t.autoSlowMs} between 0 and 120000`),
  }),
);

// --- WP-12 --- (migration 038; docs/GUILD_SEASON_RULES.md §4–§5, rules book packages/shared/src/guild-base.ts)

/** The base of a guild (GS §4.2): its level 1..8, never lowered. Not a FK (plan §0.2). */
export const guildBases = pgTable(
  "guild_bases",
  {
    guildId: uuid("guild_id").primaryKey(),
    level: smallint("level").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    upgradedAt: timestamp("upgraded_at", { withTimezone: true }),
  },
  (t) => ({
    level: check("guild_bases_level", sql`${t.level} between 1 and 8`),
  }),
);

/** The base store (B-2, B-3, B-5): BP by resource, hundredths. */
export const guildBaseStore = pgTable(
  "guild_base_store",
  {
    guildId: uuid("guild_id").notNull(),
    resource: text("resource").notNull(),
    bp: numeric("bp", { precision: 14, scale: 2 }).notNull().default("0"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.guildId, t.resource] }),
    bp: check("guild_base_store_bp", sql`${t.bp} >= 0`),
    resource: check(
      "guild_base_store_resource",
      sql`${t.resource} in ('oil', 'water', 'provisions', 'scrap', 'electronics', 'gold', 'serum')`,
    ),
  }),
);

/** One donation (B-2; WP-10 writes them, requestId idempotent per user). */
export const guildDonations = pgTable(
  "guild_donations",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    guildId: uuid("guild_id").notNull(),
    userId: uuid("user_id").notNull(),
    requestId: text("request_id").notNull(),
    resource: text("resource").notNull(),
    units: integer("units").notNull(),
    bp: numeric("bp", { precision: 14, scale: 2 }).notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    request: uniqueIndex("guild_donations_request_idx").on(t.userId, t.requestId),
    guild: index("guild_donations_guild_idx").on(t.guildId, t.at),
    units: check("guild_donations_units", sql`${t.units} > 0 and ${t.bp} >= 0`),
  }),
);

export type GuildBaseLogKind = "upgrade" | "ration" | "deposit" | "withdraw" | "donate" | "design" | "equip" | "print";

/** The base journal the whole guild sees (GS §4.5, §6.4). */
export const guildBaseLog = pgTable(
  "guild_base_log",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    guildId: uuid("guild_id").notNull(),
    userId: uuid("user_id"),
    kind: text("kind").$type<GuildBaseLogKind>().notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    guild: index("guild_base_log_guild_idx").on(t.guildId, t.id),
    take: index("guild_base_log_take_idx").on(t.userId, t.at).where(sql`kind = 'withdraw'`),
    kind: check("guild_base_log_kind", sql`${t.kind} in ('upgrade', 'ration', 'deposit', 'withdraw', 'donate', 'design', 'equip', 'print')`),
  }),
);

/** One ration per user and UTC day (B-4). */
export const guildRations = pgTable(
  "guild_rations",
  {
    userId: uuid("user_id").notNull(),
    day: date("day").notNull(),
    guildId: uuid("guild_id").notNull(),
    kit: text("kit").notNull(),
    oilBp: numeric("oil_bp", { precision: 8, scale: 2 }).notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.day] }),
    guild: index("guild_rations_guild_idx").on(t.guildId, t.day),
  }),
);

/** The shared storage (B-6): a unique item (items.state 'guild_store') or a stack of a def (one row per guild and def). */
export const guildStorage = pgTable(
  "guild_storage",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    guildId: uuid("guild_id").notNull(),
    itemId: uuid("item_id"),
    defId: text("def_id").notNull(),
    qty: integer("qty").notNull().default(1),
    depositedBy: uuid("deposited_by"),
    depositedAt: timestamp("deposited_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    guild: index("guild_storage_guild_idx").on(t.guildId),
    item: uniqueIndex("guild_storage_item_idx").on(t.itemId).where(sql`item_id is not null`),
    stack: uniqueIndex("guild_storage_stack_idx").on(t.guildId, t.defId).where(sql`item_id is null`),
    qty: check("guild_storage_qty", sql`${t.qty} > 0 and (${t.itemId} is null or ${t.qty} = 1)`),
  }),
);

/**
 * Membership spans (GS §5.5; the rules book's MembershipSpan — the contract WP-11, WP-13 and WP-16 read):
 * open while ended_at is NULL (one open span per user), `end` left | kicked | disbanded.
 */
export const guildMemberHistory = pgTable(
  "guild_member_history",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    userId: uuid("user_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    joinedAt: timestamp("joined_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    end: text("end").$type<"left" | "kicked" | "disbanded">(),
    /** Why it ended beyond `end`: recruit_term, merge, account_deleted. */
    reason: text("reason"),
  },
  (t) => ({
    open: uniqueIndex("guild_member_history_open_idx").on(t.userId).where(sql`ended_at is null`),
    guild: index("guild_member_history_guild_idx").on(t.guildId, t.joinedAt),
    user: index("guild_member_history_user_idx").on(t.userId, t.joinedAt),
    end: check("guild_member_history_end", sql`${t.end} is null or ${t.end} in ('left', 'kicked', 'disbanded')`),
    closed: check("guild_member_history_closed", sql`(${t.endedAt} is null) = (${t.end} is null)`),
  }),
);

/** A kick, leader transfer or disband waiting for an officer's veto (M-5, M-6, the top-10 delay after T−21). */
export const guildPendingActions = pgTable(
  "guild_pending_actions",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    guildId: uuid("guild_id").notNull(),
    kind: text("kind").$type<"kick" | "transfer" | "disband">().notNull(),
    targetId: uuid("target_id"),
    actorId: uuid("actor_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    runAt: timestamp("run_at", { withTimezone: true }).notNull(),
    status: text("status").$type<"pending" | "done" | "cancelled" | "void">().notNull().default("pending"),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    closedBy: uuid("closed_by"),
  },
  (t) => ({
    guild: index("guild_pending_actions_guild_idx").on(t.guildId).where(sql`status = 'pending'`),
    due: index("guild_pending_actions_due_idx").on(t.runAt).where(sql`status = 'pending'`),
    kind: check("guild_pending_actions_kind", sql`${t.kind} in ('kick', 'transfer', 'disband')`),
    status: check("guild_pending_actions_status", sql`${t.status} in ('pending', 'done', 'cancelled', 'void')`),
  }),
);

/** B-7: a design a guild owns (catalog: packages/shared/src/guild-designs.ts). */
export const guildDesigns = pgTable(
  "guild_designs",
  {
    guildId: uuid("guild_id").notNull(),
    designId: text("design_id").notNull(),
    boughtBy: uuid("bought_by"),
    orderId: uuid("order_id"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.guildId, t.designId] }),
  }),
);

/** B-7: the design worn in each cosmetic slot the base level opened. */
export const guildSlots = pgTable(
  "guild_slots",
  {
    guildId: uuid("guild_id").notNull(),
    slot: text("slot").notNull(),
    designId: text("design_id").notNull(),
    setBy: uuid("set_by"),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.guildId, t.slot] }),
    slot: check("guild_slots_slot", sql`${t.slot} in ('tag_color', 'emblem', 'flag', 'extract_anim', 'tag_frame', 'banner', 'base_look')`),
  }),
);

/**
 * B-7 / the workshop (GS §4.6): a design purchase or a skin print waiting for its SPOILS intent (reason
 * guild_design / guild_print, ref = id). A print holds the BP it took from the base store (`spend`) until the
 * intent is paid (done) or dies unpaid (returned to the store).
 */
export const guildCosmeticOrders = pgTable(
  "guild_cosmetic_orders",
  {
    id: uuid("id").primaryKey(),
    guildId: uuid("guild_id").notNull(),
    userId: uuid("user_id").notNull(),
    kind: text("kind").$type<"design" | "print">().notNull(),
    itemId: text("item_id").notNull(),
    targetId: uuid("target_id"),
    intentId: uuid("intent_id").notNull(),
    spend: jsonb("spend").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
    status: text("status").$type<"pending" | "done" | "returned">().notNull().default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    intent: uniqueIndex("guild_cosmetic_orders_intent_idx").on(t.intentId),
    guild: index("guild_cosmetic_orders_guild_idx").on(t.guildId).where(sql`status = 'pending'`),
    kind: check("guild_cosmetic_orders_kind", sql`${t.kind} in ('design', 'print')`),
    status: check("guild_cosmetic_orders_status", sql`${t.status} in ('pending', 'done', 'returned')`),
  }),
);

/** M-6: a guild that placed in the board's top 10 this season (cannot disband until Final). */
export const guildTop10Marks = pgTable(
  "guild_top10_marks",
  {
    seasonId: text("season_id").notNull(),
    guildId: uuid("guild_id").notNull(),
    firstAt: timestamp("first_at", { withTimezone: true }).notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull(),
    bestPlace: smallint("best_place").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.guildId] }),
  }),
);

/** M-7 tag holds: season points → until Final + 90 days; prize winners → forever (until NULL). */
export const guildTagHolds = pgTable(
  "guild_tag_holds",
  {
    tag: text("tag").primaryKey(),
    guildId: uuid("guild_id").notNull(),
    reason: text("reason").$type<"season" | "prize">().notNull(),
    until: timestamp("until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    reason: check("guild_tag_holds_reason", sql`${t.reason} in ('season', 'prize')`),
  }),
);

// ---------------------------------------------------------------------------- hex world (WP-7)
// --- WP-7 --- (migration 034; docs/HEX_WORLD.md §4, §5, §7.4, §8.1, §14)

/** A world server (HW §5): one hex world of SERVER.CAPACITY players; chosen in the lobby only. */
export const worldServers = pgTable(
  "world_servers",
  {
    /** "eu1"; hosts are "<id>-h1".."<id>-h<hosts>" (blue) and "-h<N>b" (green). */
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    region: text("region").notNull().default("EU"),
    layoutId: text("layout_id").notNull(),
    /** starting (hosts not up yet) → open → draining (no new lobby entries) → closed. full / maintenance are computed. */
    status: text("status").$type<"starting" | "open" | "draining" | "closed">().notNull().default("starting"),
    /** Blue host processes of the server (SERVER.HOSTS; 1 on a local one-host world). */
    hosts: smallint("hosts").notNull().default(4),
    sort: smallint("sort").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    drainingSince: timestamp("draining_since", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    statusKnown: check("world_servers_status", sql`${t.status} in ('starting', 'open', 'draining', 'closed')`),
    hostsRange: check("world_servers_hosts", sql`${t.hosts} between 1 and 16`),
  }),
);

/** Which host runs a tile of a server (HW §5.4); next_host_id takes it over at the tile's next wipe (bluegreen.sh move). */
export const worldTiles = pgTable(
  "world_tiles",
  {
    worldId: text("world_id").notNull(),
    tileKey: text("tile_key").notNull(),
    /** GAME_SERVER_ID of the host ("eu1-h2"; plan §5 p. 113). */
    hostId: text("host_id"),
    nextHostId: text("next_host_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.worldId, t.tileKey] }),
    host: index("world_tiles_host_idx").on(t.hostId),
  }),
);

/** Open level changes of a server (HW §4): the history openTiles reads and the public changelog (cron, rush, Vlad's override). */
export const worldTileOpen = pgTable(
  "world_tile_open",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    worldId: text("world_id").notNull(),
    /** In force from (a tile follows it from its next prewarm). */
    at: timestamp("at", { withTimezone: true }).notNull(),
    level: smallint("level").notNull(),
    prevLevel: smallint("prev_level"),
    source: text("source").$type<"init" | "daily" | "rush" | "override">().notNull(),
    reason: text("reason"),
    /** p75 of concurrent active players (daily), else null. */
    p75: doublePrecision("p75"),
    by: uuid("by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    world: index("world_tile_open_world_idx").on(t.worldId, t.at),
    levelRange: check("world_tile_open_level", sql`${t.level} between 0 and 3`),
    sourceKnown: check("world_tile_open_source", sql`${t.source} in ('init', 'daily', 'rush', 'override')`),
  }),
);

/**
 * Room heartbeats (HW §5.4): one row per room, upserted every SERVER.HEARTBEAT_MS by its host. UNLOGGED
 * in SQL (migration 034): a Postgres crash empties it and the hosts fill it again within seconds; the
 * stale void never reads a missing row as stale (lib/inventory/raids.ts). raids is never touched by it.
 */
export const roomHeartbeats = pgTable(
  "room_heartbeats",
  {
    matchId: uuid("match_id").primaryKey(),
    /** GAME_SERVER_ID of the host (bluegreen.sh up refuses an id with a fresh heartbeat; plan §5 p. 114). */
    serverId: text("server_id").notNull(),
    instanceId: text("instance_id").notNull(),
    worldId: text("world_id").notNull(),
    tileKey: text("tile_key").notNull(),
    tileCycle: integer("tile_cycle").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    seatHolders: smallint("seat_holders").notNull().default(0),
    humans: smallint("humans").notNull().default(0),
    bodies: smallint("bodies").notNull().default(0),
    runtimesLeft: smallint("runtimes_left").notNull().default(0),
    stepP99: doublePrecision("step_p99").notNull().default(0),
    bySide: jsonb("by_side").$type<Record<string, number>>().notNull().default(sql`'{}'::jsonb`),
    active: smallint("active").notNull().default(0),
    asleep: boolean("asleep").notNull().default(false),
    evacLeft: smallint("evac_left").notNull().default(0),
  },
  (t) => ({
    tile: index("room_heartbeats_tile_idx").on(t.worldId, t.tileKey),
    server: index("room_heartbeats_server_idx").on(t.serverId, t.at),
  }),
);

/** Seat claims (HW §7.4): seats W promised before the host's heartbeat shows them (lobby ticket, hop reserve, party hold). */
export const seatClaims = pgTable(
  "seat_claims",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    worldId: text("world_id").notNull(),
    tileKey: text("tile_key").notNull(),
    tileCycle: integer("tile_cycle").notNull(),
    matchId: uuid("match_id").notNull(),
    userId: uuid("user_id").notNull(),
    side: text("side").notNull(),
    kind: text("kind").$type<"lobby" | "hop" | "party">().notNull(),
    /** Seats held (a party hold: the members within reach; else 1). */
    seats: smallint("seats").notNull().default(1),
    entryId: uuid("entry_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    match: index("seat_claims_match_idx").on(t.matchId, t.expiresAt),
    /** One lobby claim per user: a new PLAY replaces the old one. */
    userLobby: uniqueIndex("seat_claims_user_lobby").on(t.userId).where(sql`kind = 'lobby'`),
    kindKnown: check("seat_claims_kind", sql`${t.kind} in ('lobby', 'hop', 'party')`),
  }),
);

/** Paid T2 extracts used (HW §8.1): EVAC.PAID_PER_CYCLE per (world, tile, cycle), counted under the room's raids row lock. */
export const tileEvacUses = pgTable(
  "tile_evac_uses",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    worldId: text("world_id").notNull(),
    tileKey: text("tile_key").notNull(),
    tileCycle: integer("tile_cycle").notNull(),
    matchId: uuid("match_id").notNull(),
    entryId: uuid("entry_id").notNull(),
    userId: uuid("user_id").notNull(),
    /** The host's id of one channel start (a retried POST /api/world/evac counts once). */
    useId: uuid("use_id").notNull(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    tile: index("tile_evac_uses_tile_idx").on(t.worldId, t.tileKey, t.tileCycle),
    useId: uniqueIndex("tile_evac_uses_use_id").on(t.useId),
  }),
);

/** Hourly counters of the hex world (lib/world/metrics.ts): tile_full_denied{tile, side}, entry_limit_hit{level}. */
export const worldMetrics = pgTable(
  "world_metrics",
  {
    hour: timestamp("hour", { withTimezone: true }).notNull(),
    name: text("name").notNull(),
    labels: text("labels").notNull().default(""),
    n: integer("n").notNull().default(0),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.hour, t.name, t.labels] }),
  }),
);

/** Seat fill and active players of a server, once a minute (OPEN_LEVEL.RUSH_SAMPLE_EVERY_MS): rushRaise and the daily p75 (HW §4). */
export const worldFillSamples = pgTable(
  "world_fill_samples",
  {
    worldId: text("world_id").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull(),
    /** openSeatFill at `at`. */
    fill: doublePrecision("fill").notNull(),
    /** Seats held on the open tiles and their capacity. */
    held: integer("held").notNull(),
    cap: integer("cap").notNull(),
    /** Active sessions (SERVER.ACTIVE) on the server. */
    active: integer("active").notNull(),
    /** Seat holders on the server (the `load` metric). */
    load: integer("load").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.worldId, t.at] }),
  }),
);

// --- WP-8 --- (migration 035; docs/HEX_WORLD.md §7.5–§7.6, §14): the exactly-once hop through a gate.

/**
 * One hop of a session from room A to room B (lib/inventory/hop.ts): reserved → committed → arrived, or reserved →
 * aborted / expired. Only the commit moves items and the session; hop_id is the key of every call. `snapshot` — the
 * TransitSnapshot the commit stored (B gets it once, on arrive); `response` — the commit's answer (a repeat, a late
 * abort and the rejoin read it). A tombstone (state aborted, to_match null) is an abort of a reserve W never saw.
 */
export const raidHops = pgTable(
  "raid_hops",
  {
    hopId: uuid("hop_id").primaryKey(),
    entryId: uuid("entry_id").notNull(),
    userId: uuid("user_id").notNull(),
    worldId: text("world_id"),
    /** The session's leg in A (raid_entries.leg_no at the reserve). */
    legNo: smallint("leg_no").notNull().default(0),
    fromMatch: uuid("from_match").notNull(),
    toMatch: uuid("to_match"),
    fromTile: text("from_tile"),
    toTile: text("to_tile"),
    slot: smallint("slot"),
    partyId: uuid("party_id"),
    side: text("side"),
    kitCents: integer("kit_cents").notNull().default(0),
    state: text("state").$type<"reserved" | "committed" | "arrived" | "aborted" | "expired">().notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true }).defaultNow().notNull(),
    committedAt: timestamp("committed_at", { withTimezone: true }),
    arrivedAt: timestamp("arrived_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    /** "client" (the transit ticket's join) | "server" (B claimed it after HOP.ARRIVE_GRACE_MS). */
    arrivedBy: text("arrived_by"),
    snapshot: jsonb("snapshot").$type<TransitSnapshot>(),
    response: jsonb("response").$type<HopCommitted>(),
    itemsHash: text("items_hash"),
    reason: text("reason"),
  },
  (t) => ({
    /** HW §7.6: one open hop per session — two gates at once get `busy`. */
    oneOpen: uniqueIndex("raid_hops_one_open").on(t.entryId).where(sql`state in ('reserved', 'committed')`),
    from: index("raid_hops_from_idx").on(t.fromMatch, t.state),
    to: index("raid_hops_to_idx").on(t.toMatch, t.state),
    entry: index("raid_hops_entry_idx").on(t.entryId, t.reservedAt),
    stateKnown: check("raid_hops_state", sql`${t.state} in ('reserved', 'committed', 'arrived', 'aborted', 'expired')`),
  }),
);

/** One leg of a session (its stay in one room): onMapMs = Σ (left_at − entered_at) by W's clock (HW §7.5). */
export const raidLegs = pgTable(
  "raid_legs",
  {
    entryId: uuid("entry_id").notNull(),
    legNo: smallint("leg_no").notNull(),
    matchId: uuid("match_id").notNull(),
    tileKey: text("tile_key"),
    tier: smallint("tier"),
    /** The hop that opened this leg (null: the lobby entry). */
    hopId: uuid("hop_id"),
    enteredAt: timestamp("entered_at", { withTimezone: true }).notNull(),
    leftAt: timestamp("left_at", { withTimezone: true }),
    /** The hop that closed it (null: the final leg, or still open). */
    leftHopId: uuid("left_hop_id"),
    /** TransitLeg of a closed leg (stats, tierMs, kills, boss hits, telemetry). */
    leg: jsonb("leg").$type<TransitLeg>(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.entryId, t.legNo] }),
    match: index("raid_legs_match_idx").on(t.matchId),
  }),
);

/** Every kill of every leg (GS P-7 reads the victim's session and the kill time from here, never guesses). */
export const raidKills = pgTable(
  "raid_kills",
  {
    entryId: uuid("entry_id").notNull(),
    legNo: smallint("leg_no").notNull(),
    seq: smallint("seq").notNull(),
    killerId: uuid("killer_id").notNull(),
    victimId: uuid("victim_id").notNull(),
    victimEntryId: uuid("victim_entry_id"),
    matchId: uuid("match_id").notNull(),
    tileKey: text("tile_key"),
    tier: smallint("tier"),
    /** Room clock of the kill. */
    atMs: integer("at_ms").notNull().default(0),
    victimStakeCents: integer("victim_stake_cents").notNull().default(0),
    victimOnMapMs: integer("victim_on_map_ms").notNull().default(0),
    victimDmg: integer("victim_dmg").notNull().default(0),
    /** W's time of the kill (the room's start + at_ms). */
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.entryId, t.legNo, t.seq] }),
    victim: index("raid_kills_victim_idx").on(t.victimId, t.at),
  }),
);

/**
 * The bosses every leg hit (HW §7.5 «урон по боссам — строки (entry_id, leg_no, boss_id)», GS P-6): the boss's life
 * (LegBossHit.bossId), its tier and the session's damage share in basis points. The season's boss row merges a session's
 * rows by boss_id (one boss life — one hit, the highest share): a boss two legs list never counts twice.
 */
export const raidBossHits = pgTable(
  "raid_boss_hits",
  {
    entryId: uuid("entry_id").notNull(),
    legNo: smallint("leg_no").notNull(),
    bossId: text("boss_id").notNull(),
    matchId: uuid("match_id").notNull(),
    kind: text("kind"),
    tier: smallint("tier").notNull(),
    dmgBps: integer("dmg_bps").notNull().default(0),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.entryId, t.legNo, t.bossId] }),
  }),
);

// --- WP-16 --- (migration 041; docs/GUILD_SEASON_RULES.md §7)

/**
 * One prize per account, season and kind (GS §7.5): `spoils` (base units of the place's S_g), `nft` (places 1–3),
 * `cosmetic` (places 4–10). draft → approved → sent, or held (`hold_reason`) / returned (lib/season/payout.ts).
 */
export const seasonPayouts = pgTable(
  "season_payouts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id").notNull(),
    kind: text("kind").$type<"spoils" | "nft" | "cosmetic">().notNull(),
    guildId: uuid("guild_id").notNull(),
    place: integer("place").notNull(),
    amountBase: bigint("amount_base", { mode: "number" }).notNull().default(0),
    pMilli: bigint("p_milli", { mode: "number" }).notNull().default(0),
    sharePpm: integer("share_ppm").notNull().default(0),
    /** `sol:<wallet>` / `idos:<iDos user id>` (users.payout_dest at the Final; the NFT's wallet is season_nft_mints.owner). */
    dest: text("dest"),
    status: text("status").$type<"draft" | "approved" | "sent" | "held" | "returned">().notNull().default("draft"),
    holdReason: text("hold_reason"),
    manifestSha256: text("manifest_sha256").notNull(),
    batchId: text("batch_id"),
    /** The row's transaction in its batch (SPOILS: its memo `spoils:prize:<season>:<batch>:<nnn>`) and when the batch was built. */
    batchTx: integer("batch_tx"),
    batchAt: timestamp("batch_at", { withTimezone: true }),
    validUntilHeight: bigint("valid_until_height", { mode: "number" }),
    /** Proof of a sent row: the Solana signature, or `idos:<ref>` of a transfer made in iDos. */
    txSig: text("tx_sig"),
    note: text("note"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    approvedBy: uuid("approved_by"),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    /** A `returned` share: the season whose fund took it (GS §7.3, lib/season/final.ts fundCarry). */
    carriedTo: text("carried_to"),
    /** NFT: the wallet linked after T−14 that Vlad checked by hand (released its `late_wallet` hold, GS Z-6). */
    walletChecked: text("wallet_checked"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("season_payouts_once_idx").on(t.seasonId, t.userId, t.kind),
    status: index("season_payouts_status_idx").on(t.seasonId, t.status),
    kind: check("season_payouts_kind", sql`${t.kind} in ('spoils', 'nft', 'cosmetic')`),
    statusKnown: check("season_payouts_status", sql`${t.status} in ('draft', 'approved', 'sent', 'held', 'returned')`),
    amount: check("season_payouts_amount", sql`${t.amountBase} >= 0 and (${t.kind} = 'spoils' or ${t.amountBase} = 0)`),
    sent: check("season_payouts_sent", sql`${t.status} <> 'sent' or ${t.txSig} is not null or ${t.kind} = 'cosmetic'`),
  }),
);

/** The on-chain side of an `nft` payout (Metaplex Core CreateV1, lib/prizes/nft.ts): one per payout and per account and season. */
export const seasonNftMints = pgTable(
  "season_nft_mints",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    payoutId: bigint("payout_id", { mode: "number" }).notNull(),
    seasonId: text("season_id").notNull(),
    userId: uuid("user_id").notNull(),
    tier: text("tier").$type<"gold" | "silver" | "bronze">().notNull(),
    place: integer("place").notNull(),
    owner: text("owner"),
    asset: text("asset"),
    status: text("status").$type<"pending" | "prepared" | "minted" | "returned">().notNull().default("pending"),
    batchId: text("batch_id"),
    validUntilHeight: bigint("valid_until_height", { mode: "number" }),
    txSig: text("tx_sig"),
    preparedAt: timestamp("prepared_at", { withTimezone: true }),
    mintedAt: timestamp("minted_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    payout: uniqueIndex("season_nft_mints_payout_idx").on(t.payoutId),
    once: uniqueIndex("season_nft_mints_once_idx").on(t.seasonId, t.userId),
    tier: check("season_nft_mints_tier", sql`${t.tier} in ('gold', 'silver', 'bronze')`),
    status: check("season_nft_mints_status", sql`${t.status} in ('pending', 'prepared', 'minted', 'returned')`),
  }),
);

/** The Provisional (rewritten during the appeals) and the Final (written once) manifest (GS §7.5). */
export const seasonManifests = pgTable(
  "season_manifests",
  {
    seasonId: text("season_id").notNull(),
    kind: text("kind").$type<"provisional" | "final">().notNull(),
    sha256: text("sha256").notNull(),
    fundBase: bigint("fund_base", { mode: "number" }).notNull(),
    body: jsonb("body").$type<Record<string, unknown>>().notNull(),
    by: uuid("by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    /** A final manifest: the season whose fund took its unallocated total (GS §7.3, lib/season/final.ts fundCarry). */
    carriedTo: text("carried_to"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.seasonId, t.kind] }),
    kind: check("season_manifests_kind", sql`${t.kind} in ('provisional', 'final')`),
  }),
);

// --- WP-10 --- (migration 036; docs/HEX_WORLD.md §9, docs/GUILD_SEASON_RULES.md P-4, P-5)

/**
 * The main event of a tile cycle (HW §9.2, §9.10; lib/world/event-planner.ts writes it, one per (world, tile, cycle)):
 * a resource event or an event boss. PLANNED → DONE (end_state DEPLETED / EXPIRED, the room's summary) or VOID (a room
 * crash, a plan the room skipped). seed_hash = sha256(r) with the plan, `seed` = r after DONE. summary — {plan: the
 * planner's inputs, ledger: the room's EventLedger at DONE}.
 */
export const worldEvents = pgTable(
  "world_events",
  {
    id: uuid("id").primaryKey(),
    worldId: text("world_id").notNull(),
    tileKey: text("tile_key").notNull(),
    tileCycle: integer("tile_cycle").notNull(),
    tier: smallint("tier").notNull(),
    kind: text("kind").notNull(),
    state: text("state").$type<"PLANNED" | "ANNOUNCED" | "ACTIVE" | "DEPLETED" | "EXPIRED" | "VOID" | "DONE">().notNull().default("PLANNED"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** Units of a resource event (eventCapUnits), 0 for a boss; minted — units the room granted (the ledger at DONE). */
    cap: integer("cap").notNull().default(0),
    minted: integer("minted").notNull().default(0),
    /** Some side was contested at DONE (participants' `contested`; the season changelog counts these). */
    contested: boolean("contested").notNull().default(false),
    seedHash: text("seed_hash").notNull(),
    /** r (hex), revealed after DONE. */
    seed: text("seed"),
    /** The room that ran it (raids/open of its tile cycle, or the first mint). */
    matchId: uuid("match_id"),
    /** DEPLETED / EXPIRED (the room's summary), skipped / crash (VOID). */
    endState: text("end_state"),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    doneAt: timestamp("done_at", { withTimezone: true }),
  },
  (t) => ({
    tileCycle: uniqueIndex("world_events_tile_cycle").on(t.worldId, t.tileKey, t.tileCycle),
    worldStarts: index("world_events_world_starts_idx").on(t.worldId, t.startsAt),
    open: index("world_events_open_idx").on(t.state, t.endsAt).where(sql`state not in ('DONE', 'VOID')`),
    state: check("world_events_state", sql`${t.state} in ('PLANNED', 'ANNOUNCED', 'ACTIVE', 'DEPLETED', 'EXPIRED', 'VOID', 'DONE')`),
    kind: check("world_events_kind", sql`${t.kind} in ('oil', 'water', 'convoy', 'scrap', 'crash', 'vault', 'lab', 'warden', 'foreman', 'commander')`),
    cap: check("world_events_cap", sql`${t.cap} >= 0 and ${t.minted} >= 0 and ${t.minted} <= ${t.cap}`),
  }),
);

/**
 * One side of a done event (HW §9.4, §9.11): its units, holders, the PvP damage it exchanged in the zone + 800 px
 * (qualifying shooters only) and `contested` — W's contestedFor(G, hits, rivals) at DONE (GS P-4 p. 5).
 */
export const worldEventParticipants = pgTable(
  "world_event_participants",
  {
    eventId: uuid("event_id").notNull(),
    side: text("side").notNull(),
    guildId: uuid("guild_id"),
    units: integer("units").notNull().default(0),
    holders: integer("holders").notNull().default(0),
    dmgDealt: integer("dmg_dealt").notNull().default(0),
    dmgTaken: integer("dmg_taken").notNull().default(0),
    /** contestDamage(G, hits, rivals): exchanged with qualified rivals only. */
    contestDmg: integer("contest_dmg").notNull().default(0),
    contested: boolean("contested").notNull().default(false),
    quotaAtMs: integer("quota_at_ms"),
    firstUnitAtMs: integer("first_unit_at_ms"),
    lastInZoneAtMs: integer("last_in_zone_at_ms"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.eventId, t.side] }),
    guild: index("world_event_participants_guild_idx").on(t.guildId, t.eventId).where(sql`guild_id is not null`),
  }),
);

/**
 * The resource book (HW §9.9): one row per unit, (event_id, seq). match_id — the room holding it while in_raid. acq — the
 * hand-overs from the mint (GS P-4 p. 2), ground — some step was a pick-up from the ground (A-8), tk / tv / tg / kid — the
 * last corpse_kill (P-5); clean = false once it went through the guild storage (GS §4.5, forever).
 */
export const resourceUnits = pgTable(
  "resource_units",
  {
    eventId: uuid("event_id").notNull(),
    seq: integer("seq").notNull(),
    worldId: text("world_id").notNull(),
    def: text("def").notNull(),
    w: smallint("w").notNull(),
    state: text("state").$type<"in_raid" | "in_stash" | "listed" | "guild_store" | "donated" | "destroyed" | "void">().notNull(),
    matchId: uuid("match_id"),
    mintedTo: uuid("minted_to").notNull(),
    mintGuild: uuid("mint_guild"),
    mintEntry: uuid("mint_entry"),
    mintedAt: timestamp("minted_at", { withTimezone: true }).defaultNow().notNull(),
    acq: text("acq").array().notNull().default(sql`'{mint}'::text[]`),
    ground: boolean("ground").notNull().default(false),
    tk: uuid("tk"),
    tv: uuid("tv"),
    tg: uuid("tg"),
    kid: text("kid"),
    owner: uuid("owner"),
    extractedBy: uuid("extracted_by"),
    extractedGuildId: uuid("extracted_guild_id"),
    extractedEntry: uuid("extracted_entry"),
    extractedAt: timestamp("extracted_at", { withTimezone: true }),
    clean: boolean("clean").notNull().default(true),
    donationId: bigint("donation_id", { mode: "number" }),
    listingId: uuid("listing_id"),
    endReason: text("end_reason"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.eventId, t.seq] }),
    room: index("resource_units_room_idx").on(t.matchId).where(sql`state = 'in_raid'`),
    // in_stash and listed: resource_stash_v (GET /api/stash) reads both, the donation and the lot's pick in_stash only.
    holder: index("resource_units_holder_idx").on(t.owner, t.def).where(sql`state in ('in_stash', 'listed')`),
    eventState: index("resource_units_event_state_idx").on(t.eventId, t.state),
    donation: index("resource_units_donation_idx").on(t.donationId).where(sql`donation_id is not null`),
    extracted: index("resource_units_extracted_idx").on(t.extractedBy, t.extractedAt).where(sql`extracted_by is not null`),
    // P-5 trophies by the killer's guild and week: the A-5 feeder loader at every event's DONE (integrity/event-done.ts).
    trophy: index("resource_units_trophy_idx").on(t.tg, t.extractedAt).where(sql`tg is not null`),
    state: check("resource_units_state", sql`${t.state} in ('in_raid', 'in_stash', 'listed', 'guild_store', 'donated', 'destroyed', 'void')`),
    seq: check("resource_units_seq", sql`${t.seq} >= 1`),
    endReason: check("resource_units_end_reason", sql`${t.endReason} is null or ${t.endReason} in ('break', 'mia', 'expire', 'void', 'fuel', 'hop_dropped')`),
    listing: index("resource_units_listing_idx").on(t.listingId).where(sql`listing_id is not null`),
  }),
);

/**
 * The player market's resource lots (HW §9.8: 5–100 units of one def, RES_MARKET; lib/p2p/resource-lots.ts): the units
 * go `listed` (resource_units.listing_id), the same SPOILS rails as spoils_listings (reason `p2p_res`).
 */
export const resourceListings = pgTable(
  "resource_listings",
  {
    id: uuid("id").primaryKey(),
    sellerId: uuid("seller_id").notNull(),
    def: text("def").notNull(),
    units: integer("units").notNull(),
    /** Σ w of the lot's units (BP). */
    bp: integer("bp").notNull(),
    /** The price in whole units of `currency` (whole SPOILS, or CR since the 21.10 pivot; the column keeps its name). */
    priceSpoils: bigint("price_spoils", { mode: "number" }).notNull(),
    /** What the lot is priced in (migration 042), as spoils_listings.currency. */
    currency: text("currency").$type<"spoils" | "cr">().notNull().default("spoils"),
    status: text("status").$type<"active" | "sold" | "cancelled" | "expired">().notNull().default("active"),
    reserveN: integer("reserve_n").notNull().default(0),
    reservedBy: uuid("reserved_by"),
    reservedUntil: timestamp("reserved_until", { withTimezone: true }),
    intentId: uuid("intent_id"),
    buyerId: uuid("buyer_id"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    browse: index("resource_listings_browse_idx").on(t.status, t.def, t.priceSpoils),
    seller: index("resource_listings_seller_idx").on(t.sellerId, t.status),
    status: check("resource_listings_status", sql`${t.status} in ('active', 'sold', 'cancelled', 'expired')`),
    units: check("resource_listings_units", sql`${t.units} >= 5 and ${t.units} <= 100`),
    price: check("resource_listings_price", sql`${t.priceSpoils} > 0`),
    currency: check("resource_listings_currency", sql`${t.currency} in ('spoils', 'cr')`),
  }),
);

/**
 * The book's journal (HW §9.11; lib/world/resource-journal.ts): one row per move of a unit — mint, hop, extract, break,
 * room end, void, donation, market — UNIQUE (event_id, seq, reason, ref_id), so a replayed move journals once.
 */
export const resourceUnitEvents = pgTable(
  "resource_unit_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    eventId: uuid("event_id").notNull(),
    seq: integer("seq").notNull(),
    fromState: text("from_state"),
    toState: text("to_state").notNull(),
    /** Who: the mint's recipient, the extractor, the donor, the seller, the buyer. */
    userId: uuid("user_id"),
    /** The room after the move (in_raid) or the one it left. */
    matchId: uuid("match_id"),
    reason: text("reason").notNull(),
    /** The room, the hop, the exit's entry, the donation, the lot. */
    refId: text("ref_id").notNull(),
    /** The acq chain after the move (extract). */
    acq: text("acq").array(),
    at: timestamp("at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({
    once: uniqueIndex("resource_unit_events_once").on(t.eventId, t.seq, t.reason, t.refId),
    /** The nightly resource hop check reads a hop's moves by its id (resource_hop_conservation). */
    hop: index("resource_unit_events_hop_idx").on(t.refId).where(sql`reason in ('hop', 'mint_late')`),
    reason: check(
      "resource_unit_events_reason",
      sql`${t.reason} in ('mint', 'mint_late', 'hop', 'extract', 'break', 'expire', 'mia', 'void', 'donate', 'list', 'delist', 'buy')`,
    ),
  }),
);

/**
 * The book as stashes (HW §9.9, migration 036): per owner, def, state (in_stash / listed), `own` (the static half of
 * P-4 p. 1–2) and the donate deadline (P-4 p. 4). Created by the SQL migration; drizzle-kit leaves it alone (`.existing()`).
 */
export const resourceStashV = pgView("resource_stash_v", {
  owner: uuid("owner"),
  def: text("def"),
  state: text("state"),
  own: boolean("own"),
  units: integer("units"),
  bp: integer("bp"),
  firstExtractedAt: timestamp("first_extracted_at", { withTimezone: true }),
  lastExtractedAt: timestamp("last_extracted_at", { withTimezone: true }),
  deadlineAt: timestamp("deadline_at", { withTimezone: true }),
}).existing();
