/**
 * JSON shapes of the lobby API routes (/api/stash, /api/loadout/*, /api/trader/*,
 * /api/economy/stats, WORLD v6 /api/world/*, /api/me/world, /api/leaderboards). Types only, so
 * client components and route handlers share one contract. The WORLD v6 DTOs themselves live in
 * @extract/shared (WorldStatusDto, WorldJoinResponse, MeWorldDto, LeaderboardDto, WorldEventsDto).
 * Money is a decimal string of balance_cents minor units (bigint does not survive JSON).
 */
import type { LoadoutEntry, LoadoutErrCode, WorldJoinError } from "@extract/shared";
import type { StashDto } from "../inventory/stash";

export type { StashDto, StashItemDto } from "../inventory/stash";

/** The player market's rules (lib/p2p, whole SPOILS; loot v2: the fee is ITEM_SINKS.MARKET_FEE). */
export interface MarketConfigDto {
  currency: string;
  decimals: number;
  feeBps: number;
  sellUnlockLevel: number;
  maxActiveListings: number;
  /** A lot needs durability ≥ this % (ITEM_SINKS.LIST_MIN_DUR). */
  listMinDurPct: number;
  /** @deprecated zeros for the iDos shell built before loot v2 (lib/lobby/legacy-gone.ts LEGACY_MARKET_COMPAT). */
  listingFeeCr?: readonly number[];
}

/**
 * The money part of GET /api/stash: the custodial wallet (deposits / withdrawals) and the market's
 * rules. Sent in the main build only (the iDos edition has no wallet, docs/IDOS_EDITION.md §3.5), so
 * the client must treat both fields as optional. Loot v2 removed the paid SOL starter kit.
 */
export interface StashMoneyDto {
  /** Market wallet (minor units). */
  balance: string;
  market: MarketConfigDto;
}

/** GET /api/stash */
export interface StashResponse extends StashDto, Partial<StashMoneyDto> {
  /** Junk autosell multiplier currently paid by the junker. */
  autosellMult: number;
}

/** Error body of every lobby mutation: `error` is a stable code, `message` is UI text. */
export interface ApiError {
  error: string;
  message?: string;
  key?: string;
  matchId?: string;
}

export interface DraftResponse {
  entries: LoadoutEntry[];
}

export type LoadoutLockError = LoadoutErrCode | "in_raid" | "conflict" | "no_user";

/** GET /api/economy/stats */
export interface EconomyStatsDto {
  generatedAt: number;
  currency: string;
  players: { registered: number; active24h: number; raids24h: number; extractRate24h: number | null };
  credits: {
    circulating: number;
    in24h: number;
    out24h: number;
    inAll: number;
    outAll: number;
    byReason: Array<{ reason: string; in24h: number; out24h: number; inAll: number; outAll: number }>;
  };
  items: {
    byState: Record<string, number>;
    /** in_stash + listed + in_raid: items players can still use or trade. */
    circulating: number;
    destroyed: number;
  };
  /** The player market in whole SPOILS (lib/p2p): open lots, sales, volume and the 5 % fee. */
  market: {
    activeListings: number;
    trades24h: number;
    tradesAll: number;
    volume24h: string;
    volumeAll: string;
    fees24h: string;
    feesAll: string;
  };
  autosellMult: number;
  daily: Array<{ day: string; data: Record<string, unknown> }>;
}

/**
 * Error body of POST /api/world/join (spec §4.7). Every response carries `serverTime` (world clock,
 * ms) so the lobby can correct its countdowns.
 * - entry_closed: `openAt` = when the next entry window opens.
 * - world_starting: `retryInMs` (the shard of this cycle is not registered yet).
 * - in_raid: `settlesAt` = when the entry's shard is voided at the latest (ends_at + RAID_USER_VOID_GRACE_MS, 12 min), if known.
 * - loadout codes: `key` = the offending slot.
 */
export interface WorldJoinErrorBody {
  /**
   * not_on_map: a `rejoinOnly` join found no active entry to rejoin (nothing was locked). bad_body: the
   * route could not read the loadout it was sent.
   */
  error: WorldJoinError | "conflict" | "no_user" | "guest_play_disabled" | "not_on_map" | "bad_body";
  message: string;
  serverTime: number;
  openAt?: number;
  retryInMs?: number;
  settlesAt?: number;
  key?: string;
  /** 503 `maintenance`: the window's switch (epoch ms, lib/maintenance/window.ts) — the same body on Steppe and hex. */
  maintenanceAt?: number;
}
