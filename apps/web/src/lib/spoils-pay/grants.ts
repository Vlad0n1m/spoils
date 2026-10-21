/**
 * What a paid intent delivers, by reason. The feature that creates intents (the store, the P2P market,
 * guild designs) adds its handler here, keyed by the reason or by its prefix before ':'
 * ("shop:backpack_t1" → "shop"). A handler runs once, inside the DB transaction (a savepoint) that
 * turns the intent from paid into granted; if it throws, the intent stays paid with grant_error set
 * (the money is on record; retryGrant runs it again after a fix).
 *
 * store: the SPOILS store (lib/store/grant.ts); p2p: the player market (lib/p2p/grant.ts), p2p_res: its resource lots
 * (WP-10, lib/p2p/grant.ts grantResourceLot).
 * Registered: `guild_design` and `guild_print` (WP-12, lib/guild/cosmetics.ts: a design for the guild, a
 * workshop skin for a member) and, for orders paid before 21.10 only, `guild_create` (lib/guild/guild.ts
 * grantGuildCreate: founds a guild that was paid in SPOILS; new guilds cost CR and need no intent). The
 * season pass (`season_pass`) is gone with the season prizes (21.10): a late paid pass stays `paid` with
 * a grant error, on record for a refund. The table calls them through arrow functions so an import cycle
 * (ledger → grants → guild → …) never reads a binding before its module finished loading.
 */
import type { Tx } from "../inventory/db";
import { grantGuildDesign, grantGuildPrint } from "../guild/cosmetics";
import { grantGuildCreate } from "../guild/guild";
import { grantP2pIntent, grantResourceLot } from "../p2p/grant";
import { grantStoreIntent } from "../store/grant";

export interface GrantIntent {
  id: string;
  userId: string;
  reason: string;
  refId: string;
  seasonId: string;
  amountBase: bigint;
}

/** Returns a small JSON summary of what was delivered (kept in spoils_intents.detail.grant). */
export type GrantHandler = (tx: Tx, intent: GrantIntent) => Promise<Record<string, unknown> | void>;

export const GRANT_HANDLERS: Readonly<Record<string, GrantHandler>> = {
  store: (tx, it) => grantStoreIntent(tx, it),
  p2p: (tx, it) => grantP2pIntent(tx, it),
  p2p_res: (tx, it) => grantResourceLot(tx, it),
  guild_create: (tx, it) => grantGuildCreate(tx, it),
  guild_design: (tx, it) => grantGuildDesign(tx, it),
  guild_print: (tx, it) => grantGuildPrint(tx, it),
};

export function grantHandlerFor(reason: string, handlers: Readonly<Record<string, GrantHandler>> = GRANT_HANDLERS): GrantHandler | null {
  return handlers[reason] ?? handlers[reason.split(":")[0]!] ?? null;
}
