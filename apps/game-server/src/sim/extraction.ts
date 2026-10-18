/**
 * Extraction points and the end-of-match timeout.
 * An extract is open when clock >= openAt and (closeAt == 0 or clock < closeAt), and usable by a
 * player when its bit is set in SelfState.extractMask (bit i = MapData.extracts[i]; WP-M2 makes the
 * mask side-based). Standing with the player centre inside an open circle for
 * MATCH.EXTRACT_CHANNEL_MS takes the player off the map with everything non-FREE they carry.
 * Leaving resets the channel; damage restarts it (combat.ts).
 */

import { EVAC, EVAC_FLARE_DEF, ITEM_FLAG, ITEM_SINKS, MATCH, SOUND, SoundKind, itemDef, type Extract, type ItemLike } from "@extract/shared";
import { cancelHeal, cancelReload } from "./actions.js";
import { carriedItems, clearSlots, syncPublic } from "./bag.js";
import { closeSearch } from "./containers.js";
import { fcOnExtract } from "./first-crossing.js";
import type { Match } from "./match.js";
import { emitSound } from "./sound.js";
import type { PlayerRuntime } from "./types.js";

export function extractIsOpen(e: Extract, clock: number): boolean {
  return clock >= e.openAt && (e.closeAt === 0 || clock < e.closeAt);
}

/**
 * May this player use extract `e`? NPCs never extract; extracts outside MapData (tests) are always
 * allowed. WORLD v6 (D8): a player's extracts arm SelfState.extractArmAt after their own entry
 * (0 for legacy roster humans).
 */
export function extractAllowed(m: Match, rt: PlayerRuntime, e: Extract): boolean {
  if (rt.isNpc || m.clock < rt.self.extractArmAt) return false;
  const bit = m.extractBit.get(e.id);
  return bit === undefined || (rt.self.extractMask & (1 << bit)) !== 0;
}

export function openExtractAt(m: Match, rt: PlayerRuntime, x: number, y: number): Extract | null {
  for (const e of m.state.extracts.values()) {
    if (!extractIsOpen(e, m.clock) || !extractAllowed(m, rt, e)) continue;
    const dx = x - e.x;
    const dy = y - e.y;
    if (dx * dx + dy * dy <= e.r * e.r) return e;
  }
  return null;
}

export function stepExtraction(m: Match): void {
  for (const rt of m.allRuntimes()) {
    const p = rt.pub;
    // A sheltered raider's channel is paused (Match.detach cleared it; no extract sound gives it away). WP-8: a gate
    // channel and the extract channel exclude each other; a raider frozen in a gate does not extract. The arrival
    // shield does not block the channel: the channel's start is an action and ends the shield (HW §7.1).
    if (!p.alive || rt.shelterUntil >= 0 || rt.transit || rt.gate) continue;
    const s = rt.self;
    const e = openExtractAt(m, rt, p.x, p.y);
    if (!e) {
      if (s.extractId !== "") s.extractId = "";
      if (s.extractStartedAt !== 0) s.extractStartedAt = 0;
      continue;
    }
    const paid = isPaidExtract(m, e);
    if (s.extractId !== e.id) {
      // Hex world (WP-7, HW §8.1): the paid T2 extract burns an evac flare at the start of its channel.
      if (paid && !startPaidChannel(m, rt, e)) continue;
      m.gates.dropShield(rt, false);
      s.extractId = e.id;
      s.extractStartedAt = m.clock;
      rt.nextExtractSoundAt = m.clock;
    }
    if (m.clock >= rt.nextExtractSoundAt) {
      emitSound(m, rt, SoundKind.extract, p.x, p.y);
      rt.nextExtractSoundAt = m.clock + SOUND.EXTRACT_REPEAT_MS;
    }
    if (m.clock - s.extractStartedAt >= (paid ? EVAC.PAID.CHANNEL_MS : MATCH.EXTRACT_CHANNEL_MS)) extractPlayer(m, rt);
  }
}

/** A refusal notice at most this often while a player stands in the paid extract. */
export const EVAC_NOTICE_MS = 3_000;

/** Hex world (HW §8.1): `e` is a tile's paid extract ("Smuggler's Exit", MapData extract kind "paid"). */
export function isPaidExtract(m: Match, e: Extract): boolean {
  if (!m.tile) return false;
  const i = m.extractBit.get(e.id);
  return i !== undefined && m.map.extracts[i]?.kind === "paid";
}

/**
 * The start of a paid channel (HW §8.1, §10.11): refused while every paid extract of the tile cycle is
 * used (Match.paidEvacLeft, from raids/open) or without an evac flare (a notice, at most every
 * EVAC_NOTICE_MS). Otherwise the flare burns now — gone even if the channel breaks —, the cycle's count
 * drops (BattleState.evacLeft), the channel runs EVAC.PAID.CHANNEL_MS, the whole tile sees the flare for
 * EVAC.PAID.REVEAL_MS and the room tells W (Match.onPaidEvac → POST /api/world/evac).
 */
export function startPaidChannel(m: Match, rt: PlayerRuntime, e: Extract): boolean {
  const notice = (kind: "no_flare" | "used_up") => {
    if (rt.paidNoticeAt !== undefined && m.clock - rt.paidNoticeAt < EVAC_NOTICE_MS) return;
    rt.paidNoticeAt = m.clock;
    m.emit({ type: "evac", to: rt.rosterIndex, msg: { e: kind, x: e.x, y: e.y, left: m.paidEvacLeft } });
  };
  if (m.paidEvacLeft <= 0) {
    notice("used_up");
    return false;
  }
  let slot: string | null = null;
  for (const [k, it] of rt.self.slots) {
    if (it.def === EVAC_FLARE_DEF && it.qty > 0) {
      slot = k;
      break;
    }
  }
  if (slot === null) {
    notice("no_flare");
    return false;
  }
  const it = rt.self.slots.get(slot)!;
  if (it.qty > 1) it.qty -= 1;
  else rt.self.slots.delete(slot);
  syncPublic(rt);
  m.paidEvacLeft -= 1;
  m.state.evacLeft = m.paidEvacLeft;
  m.emit({ type: "evac", to: rt.rosterIndex, msg: { e: "start", x: e.x, y: e.y, until: m.clock + EVAC.PAID.CHANNEL_MS, left: m.paidEvacLeft } });
  const until = m.clock + EVAC.PAID.REVEAL_MS;
  for (const o of m.allRuntimes()) {
    if (o !== rt && !o.isNpc) m.emit({ type: "evac", to: o.rosterIndex, msg: { e: "flare", x: e.x, y: e.y, until, left: m.paidEvacLeft } });
  }
  m.onPaidEvac?.(rt);
  return true;
}

function leaveMap(m: Match, rt: PlayerRuntime): void {
  const s = rt.self;
  rt.pub.alive = false;
  s.extractStartedAt = 0;
  s.extractId = "";
  cancelReload(rt);
  cancelHeal(rt);
  closeSearch(m, rt, "left");
  rt.queue.length = 0;
  rt.pendingThrow = null;
  rt.triggerHeld = false;
  rt.pressPending = false;
}

/** Everything non-FREE the player carries (FREE kit never leaves the raid). */
function nonFree(rt: PlayerRuntime): ItemLike[] {
  return carriedItems(rt).map((c) => c.item).filter((it) => !(it.flags & ITEM_FLAG.FREE));
}

/** Weapon durability points (of 100) one raid of firing costs (ITEM_SINKS.WEAPON_WEAR_PER_RAID). */
export const WEAPON_WEAR_PTS = ITEM_SINKS.WEAPON_WEAR_PER_RAID * 100;

/**
 * Loot v2 weapon wear (HW §10.12) on the way out: every extracted weapon that fired this raid
 * (rt.firedUids) loses WEAPON_WEAR_PTS durability; one worn to 0 is destroyed (rt.destroyed, ledger
 * "destroyed", PlayerExitReport.wornOut) instead of extracted. Returns what still leaves.
 */
export function applyWeaponWear(m: Match, rt: PlayerRuntime, items: ItemLike[]): ItemLike[] {
  if (rt.isNpc || rt.firedUids.size === 0) return items;
  const out: ItemLike[] = [];
  for (const it of items) {
    if (!it.uid || !rt.firedUids.has(it.uid) || itemDef(it.def)?.cat !== "weapon") {
      out.push(it);
      continue;
    }
    const dur = Math.max(0, Math.round((it.dur - WEAPON_WEAR_PTS) * 100) / 100);
    if (dur > 0) {
      out.push({ ...it, dur });
      continue;
    }
    const gone = { ...it, dur: 0 };
    rt.destroyed.push(gone);
    rt.wornOut.push(it.uid);
    m.ledger.resolve(gone, "destroyed");
  }
  return out;
}

export function extractPlayer(m: Match, rt: PlayerRuntime): void {
  if (!rt.pub.alive) return;
  // `First crossing` (WP-8, HW §8.5): back on T1 and out — the quest is done.
  fcOnExtract(m, rt);
  const extracted = applyWeaponWear(m, rt, nonFree(rt));
  leaveMap(m, rt);
  rt.self.extractedAt = m.clock;
  clearSlots(rt);
  syncPublic(rt);
  m.finishPlayer(rt, "extract", { extracted });
}

/**
 * Match over: whoever is still on the map loses everything they carry (GDD §6). Legacy roster
 * matches: "timeout"; WORLD v6 wipe: "mia" (loot v2: the web destroys it all, reason mia).
 */
export function timeoutPlayer(m: Match, rt: PlayerRuntime, exit: "timeout" | "mia" = "timeout"): void {
  if (!rt.pub.alive) return;
  const lost = nonFree(rt);
  leaveMap(m, rt);
  clearSlots(rt);
  syncPublic(rt);
  m.finishPlayer(rt, exit, { lost });
}
