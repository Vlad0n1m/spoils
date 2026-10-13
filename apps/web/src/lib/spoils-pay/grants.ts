/**
 * What a paid intent delivers, by reason. The feature that creates intents (guild creation, season
 * pass, shop, P2P market) adds its handler here, keyed by the reason or by its prefix before ':'
 * ("shop:backpack_t1" → "shop"). A handler runs once, inside the DB transaction (a savepoint) that
 * turns the intent from paid into granted; if it throws, the intent stays paid with grant_error set
 * (the money is on record; retryGrant runs it again after a fix).
 *
 * Empty for now: the payment rails ship before their first buyer (docs/SPOILS_ECONOMY_V2.md).
 */
import type { Tx } from "../inventory/db";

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

export const GRANT_HANDLERS: Readonly<Record<string, GrantHandler>> = {};

export function grantHandlerFor(reason: string, handlers: Readonly<Record<string, GrantHandler>> = GRANT_HANDLERS): GrantHandler | null {
  return handlers[reason] ?? handlers[reason.split(":")[0]!] ?? null;
}
