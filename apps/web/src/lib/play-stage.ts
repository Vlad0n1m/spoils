import type { JoinTicket } from "@extract/shared";
import type { JoinHexDto } from "./lobby/hex-dto";

/**
 * /play stages (WORLD v6): the main menu, or a battle on the live map. There is no matchmaking
 * stage any more; an armed PLAY waiting for the next map lives in the menu's local state.
 * `roomId` is the shard's Colyseus room (joinById), `cycle` the map it belongs to, `wipeAt` its wipe
 * on this device's clock (the join answer's, lib/raid-screen.ts localWipeAt), `hex` the hex world's room
 * (WP-7 WorldJoinResponse.hex: map, hash, host path; null / absent on the Steppe).
 */
export type PlayStage =
  | { kind: "menu" }
  | { kind: "battle"; ticket: JoinTicket; roomId: string; cycle: number; wipeAt?: number; hex?: JoinHexDto | null };

const MENU: PlayStage = { kind: "menu" };

/**
 * The stage to render for the signed-in user. A raid started under another account (or before
 * signing out) carries that account's signed ticket, so it must never resume for whoever is
 * signed in now: it falls back to the menu instead.
 */
export function stageForUser(stage: PlayStage, userId: string | null | undefined): PlayStage {
  if (stage.kind === "menu") return stage;
  return userId && stage.ticket.userId === userId ? stage : MENU;
}
