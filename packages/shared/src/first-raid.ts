/**
 * FIRST RAID (alpha, Vlad 11.10, after the FTUE audit: 52 % of first raids died in ~77 s next to the
 * tutorial spawn's marauder post, 30 % closed the game before the extract opened). Every raid of a
 * player who has not completed the chain yet (Vlad 13.10: older accounts too; complete = an extract on
 * it; JoinTicket.tutorial, signed by the web, ftueDueSql) is a guided quest chain instead of a special
 * spawn next to a marauder:
 *
 *   crate     loot the personal starter crate right in front of the spawn (a blue rifle, light ammo,
 *             bandages);
 *   marauder  take down a marauder: the server picks one (a lone low-class one first) and sends its
 *             position (fog hides NPCs);
 *   body      search the body (done once it opens; its ammo fits the pockets);
 *   crates    open the 2 marked personal crates (the nearer one always holds the basic backpack);
 *   extract   get out: this raider's extracts are open from the entry (the minimum stay is waived).
 *
 * Rules, ids, the quest wire format (SelfState.quest) and the HUD copy live here; the game server runs
 * it (sim/first-raid.ts), the client draws the quest line, the markers and the edge arrow.
 */

import type { AlphaUnique } from "./alpha-loot.js";
import type { WeaponId } from "./items.js";

export const FIRST_RAID = {
  /**
   * Spawn bias: no NPC post and no living NPC within this distance of the entry spot (beyond the
   * 1000 px human sight: no marauder in view at the drop). On the 20-block map every entry spot left
   * after the NPC-camp filter is this quiet (8–11 a side), so it is the bar a spot has to pass.
   */
  NPC_CLEAR_PX: 1500,
  /**
   * …and of those, the ones with an extract their side may use within this distance (250 m, ≈ 40 s
   * at a run): the last step is a short run. E2E 12.10: the old rule (3 real containers within
   * 2000 px) left 2 of 39 spots, both at the east edge 300 m from an allowed extract; the personal
   * crates carry the loot now, so containers in reach no longer count.
   */
  EXTRACT_NEAR_PX: 10_000,
  /** …at least this many of the quiet spots (the nearest to an allowed extract), so newcomers spread out. */
  NEAR_SPOTS_MIN: 10,
  /** The starter crate stands this far in front of the spawn, toward the map centre. */
  CRATE_AHEAD_PX: 170,
  /** Personal crates keep this much free room around their centre (no wall, no prop). */
  CRATE_RADIUS: 26,
  /** Open delay of a personal crate (a T1 container's). */
  OPEN_MS: 800,
  /** Marked crates: from the raider when the step starts, at least… */
  MARKED_MIN_PX: 400,
  /** …and at most this far. */
  MARKED_MAX_PX: 1200,
  /** Preferred distances of the two marked crates (the nearer one holds the backpack). */
  MARKED_AT_PX: [550, 950] as readonly number[],
  /** Marked crates keep this far from NPC posts and living NPCs. */
  MARKED_NPC_CLEAR_PX: 700,
  /** …and this far from each other. */
  MARKED_GAP_PX: 300,
  /** Server refresh of the quest (the target's position → SelfState.quest). */
  REFRESH_MS: 1000,
  /** Quest positions are rounded to this grid (no patch for a marauder shuffling on the spot). */
  POS_QUANT_PX: 16,
  /**
   * Target choice: the nearest lone low-class marauder (pistol or shotgun, 50 HP: MARAUDER.low) within
   * this distance (350 m, ≈ 55 s at a run). E2E 12.10: the blue SMG lost to rifle marauders strafing
   * at 260–540 px, and two marauders took a fresh raider down in 2–5 s. "Lone" = no other living NPC
   * within CROWD_PX.
   */
  LONE_LOW_REACH_PX: 14_000,
  /**
   * None in reach: the cheapest, cost = distance + this per other living NPC within CROWD_PX of it (its
   * squad and any neighbour that joins the fight)… E2E 12.10: counting only its own squad at 600 px
   * each, the first raids from the quiet east-edge spawns were led into the Quarry, where a lone post
   * stands next to a rifle + SMG pair and a fresh raider died in seconds, four times out of four.
   */
  CROWD_COST_PX: 8000,
  /** …"within" = closer than this (a squad holds its post; the next post usually stands 700+ px off). */
  CROWD_PX: 900,
  /** …+ this per post tier above 1 (a low-tier marauder first). */
  TIER_COST_PX: 500,
  /**
   * The starter crate's gun, rarity 1 ("rare", blue): the rifle (range 900, spread 0.06) outranges
   * and outaims the marauders' pistols and holds its own against their rifles; the SMG (range 600,
   * spread 0.1) lost those fights (E2E 12.10). It takes light ammo, as the free pistol does.
   */
  STARTER_GUN: "rifle" as WeaponId,
  STARTER_RARITY: 1 as const,
  /**
   * Light ammo on top of the rifle's full magazine and the free kit's 60 rounds. Below the stack (60)
   * on purpose: the free kit's rounds are FREE and never merge with found ones, so the 20 light rounds
   * of the first (low-class) marauder's body merge into this stack instead of needing a pocket.
   */
  STARTER_AMMO: 40,
  /**
   * Bandages, FREE like the free kit's one, so they merge into its stack (one pocket, not two) and the
   * pockets keep room for the first body's loot. FREE: used in the raid, never extracted.
   */
  STARTER_BANDAGES: 3,
  /** The basic backpack (the lowest level) of the nearer marked crate. */
  BACKPACK_DEF: "backpack_1",
} as const;

// ---------------------------------------------------------------- crates

/** What a personal crate holds: uniques (minted by the server, bound to the first raider) and fungible stacks, in this order. */
export interface FirstRaidLoot {
  uniques: AlphaUnique[];
  /** `free`: a FREE stack (ITEM_FLAG.FREE: merges with the free kit's, vanishes at the exit). */
  fungibles: Array<{ def: string; qty: number; free?: boolean }>;
}

/** The starter crate: a blue rifle, a stack of light ammo, FREE bandages. */
export function starterCrateLoot(): FirstRaidLoot {
  return {
    uniques: [{ def: FIRST_RAID.STARTER_GUN, rarity: FIRST_RAID.STARTER_RARITY }],
    fungibles: [
      { def: "ammo_light", qty: FIRST_RAID.STARTER_AMMO },
      { def: "bandage", qty: FIRST_RAID.STARTER_BANDAGES, free: true },
    ],
  };
}

/**
 * Marked crate `k` (1 = the nearer one, 2): never empty. Crate 1 always holds the basic backpack;
 * both hold a magazine of light ammo and a little junk to sell, crate 2 a medkit.
 */
export function markedCrateLoot(k: 1 | 2): FirstRaidLoot {
  if (k === 1) {
    return {
      uniques: [{ def: FIRST_RAID.BACKPACK_DEF, rarity: 0 }],
      fungibles: [{ def: "ammo_light", qty: 30 }, { def: "junk_battery", qty: 1 }],
    };
  }
  return {
    uniques: [],
    fungibles: [{ def: "medkit", qty: 1 }, { def: "ammo_light", qty: 30 }, { def: "junk_fuel", qty: 1 }],
  };
}

/** Corpse id of personal crate `k` (0 = starter, 1–2 = marked) of roster index `rosterIndex`. */
export function firstRaidCrateId(rosterIndex: number, k: number): string {
  return `fr${rosterIndex}.${k}`;
}

/** A Corpse id that is a first-raid personal crate ("fr<rosterIndex>.<k>"). */
export function isFirstRaidCrateId(id: string): boolean {
  return /^fr\d+\.\d$/.test(id);
}

/** A loot key ("k" + Corpse id) of a first-raid personal crate. */
export function isFirstRaidCrateKey(key: string): boolean {
  return key.startsWith("k") && isFirstRaidCrateId(key.slice(1));
}

/** 0 = the starter crate, 1–2 = a marked crate, -1 = not a first-raid crate id. */
export function firstRaidCrateSlot(id: string): number {
  return isFirstRaidCrateId(id) ? Number(id.slice(id.indexOf(".") + 1)) : -1;
}

/** Display name of a first-raid crate (search title, interact hint). */
export function firstRaidCrateName(id: string): string {
  return firstRaidCrateSlot(id) === 0 ? "Starter crate" : "Marked crate";
}

// ---------------------------------------------------------------- quest state (SelfState.quest)

/** The chain, in order. "body" belongs to "marauder" in the HUD; "done" = extracted. */
export const QUEST_STEPS = ["crate", "marauder", "body", "crates", "extract", "done"] as const;
export type QuestStep = (typeof QUEST_STEPS)[number];

/** A point the current step leads to (the starter crate, the marauder, the body, a marked crate, the extract). */
export interface QuestMark {
  x: number;
  y: number;
  /** Marked crates: this one is searched. */
  done: boolean;
  /**
   * The marauder: its BattleState.players key, so a client that draws it right now pins the marker on
   * its sprite instead of the once-a-second position (fog of war still hides it otherwise: no leak).
   */
  id?: string;
}

export interface QuestState {
  step: QuestStep;
  marks: QuestMark[];
}

/** Most marks one step carries (two marked crates). */
export const QUEST_MAX_MARKS = 2;
/** A mark's entity id (QuestMark.id): a players-map key such as "npc12". */
const MARK_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;

/**
 * SelfState.quest: `<step index>|<x>,<y>,<done 0/1>[,<id>];…` with integer world px, "" = no quest
 * (not a first raid). Compact on purpose: it is patched about once a second while a target moves.
 */
export function encodeQuest(q: QuestState): string {
  const i = QUEST_STEPS.indexOf(q.step);
  const marks = q.marks.slice(0, QUEST_MAX_MARKS).map((p) => {
    const xyd = `${Math.round(p.x)},${Math.round(p.y)},${p.done ? 1 : 0}`;
    return p.id && MARK_ID_RE.test(p.id) ? `${xyd},${p.id}` : xyd;
  });
  return `${i < 0 ? 0 : i}|${marks.join(";")}`;
}

/** encodeQuest's inverse; null for "" or anything malformed. */
export function decodeQuest(s: string): QuestState | null {
  if (!s) return null;
  const bar = s.indexOf("|");
  if (bar < 1) return null;
  const i = Number(s.slice(0, bar));
  if (!Number.isInteger(i) || i < 0 || i >= QUEST_STEPS.length) return null;
  const marks: QuestMark[] = [];
  const rest = s.slice(bar + 1);
  if (rest) {
    for (const part of rest.split(";").slice(0, QUEST_MAX_MARKS)) {
      const [xs, ys, ds, id] = part.split(",");
      const x = Number(xs);
      const y = Number(ys);
      if (!xs || !ys || !Number.isFinite(x) || !Number.isFinite(y)) return null;
      const mark: QuestMark = { x, y, done: Number(ds) === 1 };
      if (id && MARK_ID_RE.test(id)) mark.id = id;
      marks.push(mark);
    }
  }
  return { step: QUEST_STEPS[i]!, marks };
}

/** Has the chain passed `step` (its line shows a check)? */
export function questPassed(cur: QuestStep, step: QuestStep): boolean {
  return QUEST_STEPS.indexOf(cur) > QUEST_STEPS.indexOf(step);
}

/** The quest line of each step (HUD, English). */
export const QUEST_TITLES: Readonly<Record<QuestStep, string>> = {
  crate: "Loot the crate in front of you",
  marauder: "Take down a marauder",
  body: "Search the body",
  crates: "Open the 2 marked crates",
  extract: "Extract",
  done: "You made it out",
};

/** The one-line how-to under the active step, desktop or touch wording. */
export function questHint(step: QuestStep, touch: boolean): string {
  switch (step) {
    case "crate":
      return touch ? "Walk up to it and tap USE." : "Walk up to it and press F.";
    case "marauder":
      return touch
        ? "Follow the red marker. Point the right stick near him: the aim locks on and fires by itself."
        : "Follow the red marker. Aim with the mouse, click to shoot.";
    case "body":
      return touch ? "Bodies carry ammo. Walk up and tap USE." : "Bodies carry ammo. Walk up and press F.";
    case "crates":
      return "One of them holds a backpack for you.";
    case "extract":
      return "Your extract is open. Stand in the circle to get out with your loot.";
    case "done":
      return "Your loot is safe.";
  }
}
