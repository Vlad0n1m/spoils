/**
 * Death (critique "Durability semantics and death wear", inventory memo §2.4):
 * - every non-FREE unique breaks with BREAK_CHANCE_ON_DEATH: flagged BROKEN, resolved as `lost` and
 *   reported in PlayerExitReport.lost (web, loot v2: destroyed, reason break); a BROKEN copy stays in
 *   the corpse in its slot order so searchers see what broke (never takeable, never counted as left inside);
 * - survivors keep their durability (and magazine) and stay in the corpse for others;
 * - fungibles (ammo, meds, junk) never break; FREE items and guild rations (ITEM_FLAG.RATION) vanish;
 * - every human corpse holds a dog tag (label = nickname, lvl = level, ref = self key → the victim
 *   userId in reports), so it has to be searched for; NPCs leave none (no NPC farming);
 * - every NPC bag (boss, guard, marauder) is exempt from the break roll (NPC.NO_BREAK): budget mints
 *   on carriers always reach the corpse, and the event boss's body gets its bag (loot v2, sim/mint.ts
 *   onBossDeath); NPC gear is FREE and vanishes. A marauder or
 *   guard body always holds the ammo line of its bag (rollNpcLoot / rollGuardLoot; NPCs never fire
 *   it, bag.ts), so no searched NPC body is empty (11.10).
 * Kill credit: `kills` (HUD, reports, XP_KILL) counts human victims only; a human's NPC kills go to
 * stats.bossKills (bosses) and stats.npcKills (guards, marauders). KillMsg carries both roles.
 * Party mates (partyMates) never credit each other: no kill, no victims entry (ranked PvP XP), no
 * killerUserId (full dog tag price). combat.ts already keeps them from damaging each other.
 * Nothing is scattered on the ground: the body is a searchable Corpse (state.corpses, AOI-filtered)
 * whose contents go through the searchers' loot entry k<id> (containers.ts).
 */

import { BREAK_CHANCE_ON_DEATH, DOG_TAG, ITEM_FLAG, NPC, NPC_ROLE, STEPPE_BUDGET, SoundKind, bossLifeId, partyMates, type ItemLike, type KillWeapon, type TileTier } from "@extract/shared";
import { cancelHeal, cancelReload } from "./actions.js";
import { carriedItems, clearSlots, syncPublic } from "./bag.js";
import { grantBossTrophies } from "./boss-fight.js";
import { closeSearch } from "./containers.js";
import { buildRecap } from "./recap.js";
import { isTrackedUnique, makeItem } from "./items.js";
import type { Match } from "./match.js";
import { emitSound } from "./sound.js";
import { creditRaidXp, pvpLikelyRanked } from "./xp.js";
import type { PlayerRuntime } from "./types.js";
import { tagRefOf } from "./runtime-ids.js";
import { stakeCentsOfRuntime } from "./stake.js";

export function killPlayer(m: Match, rt: PlayerRuntime, killer: PlayerRuntime | null, weapon: KillWeapon | ""): void {
  const p = rt.pub;
  if (!p.alive) return;
  // WP-10: an event object (the convoy truck, the vault drill) goes down without a kill, XP or a body; the event reads it.
  if (rt.eventObject) {
    p.alive = false;
    p.hp = 0;
    p.diedAt = m.clock;
    syncPublic(rt);
    m.resEvents.onObjectDown(rt, killer);
    return;
  }
  const s = rt.self;
  p.alive = false;
  p.hp = 0;
  p.diedAt = m.clock;
  s.extractStartedAt = 0;
  s.extractId = "";
  cancelReload(rt);
  cancelHeal(rt);
  closeSearch(m, rt, "death");
  rt.queue.length = 0;
  rt.pendingThrow = null;
  rt.triggerHeld = false;
  rt.pressPending = false;

  if (killer && killer !== rt) {
    rt.killedBy = killer.nickname;
    if (!killer.isNpc && !partyMates(killer.partyId, rt.partyId)) {
      // Kill credit (web XP): human victims → kills (XP_KILL); bosses → bossKills (XP_BOSS);
      // guards and marauders → npcKills (XP_NPC; guards also guardKills → XP_GUARD). NPCs earn nothing.
      if (p.role === NPC_ROLE.NONE) killer.self.kills = Math.min(255, killer.self.kills + 1);
      else if (p.role === NPC_ROLE.BOSS) {
        killer.stats.bossKills++;
        creditRaidXp(m, killer, "boss", killer.stats.bossKills);
        // Boss trophy (boss-fight.ts): the killer and their party mates who damaged it.
        const kind = m.npcs.info(rt)?.kind;
        if (kind) grantBossTrophies(rt, kind, killer);
        // The boss life this leg killed (GS P-6, HW §7.5 raid_boss_hits): WP-10 — every human who damaged this HP life
        // gets its share of the damage (rt.bossDmg; the HP reset starts a new book); a kill without a book (an older
        // path, a one-shot) is the killer's, share 1. W merges the legs' hits by bossId (one life — one hit).
        const bossId = bossLifeId(m.state.matchId, rt.id);
        const tier = (m.tile?.tier ?? STEPPE_BUDGET.TIER) as TileTier;
        const book = rt.bossDmg && rt.bossDmg.size > 0 ? rt.bossDmg : new Map([[killer, 1]]);
        const total = [...book.values()].reduce((a, b) => a + b, 0);
        for (const [h, dmg] of book) {
          // The Serum Lab's Chemist (no boss kind) gives no boss points: its points come through the serum (GS P-6).
          if (!kind || h.isNpc || !(total > 0)) continue;
          (h.bossHits ??= []).push({ bossId, ...(kind ? { kind } : {}), tier, dmgBps: Math.max(0, Math.min(10_000, Math.round((10_000 * dmg) / total))) });
          if (h.exitReport && m.tile) h.exitReport.bossHits = [...h.bossHits];
        }
      } else {
        killer.stats.npcKills++;
        if (p.role === NPC_ROLE.GUARD) {
          killer.stats.guardKills++;
          creditRaidXp(m, killer, "guard", killer.stats.guardKills);
        } else {
          creditRaidXp(m, killer, "npc", killer.stats.npcKills - killer.stats.guardKills);
        }
      }
      if (rt.isNpc) m.npcs.creditKill(rt);
      // WORLD v6 (D22 / spec §3.4): who killed whom, for dog tag prices (SettledItem.by) and ranked
      // PvP (PlayerExitReport.victims; guests included, the web filters).
      if (!rt.isNpc && rt.userId) {
        rt.killerUserId = killer.userId;
        killer.victims.push(rt.userId);
        // WP-8 (GS P-7, HW §7.5): the victim's session and the kill time ride in the killer's report (raid_kills),
        // with the victim's stake now (its gear is still on it) and its time on the map and damage.
        if (m.tile) {
          (killer.victimKills ??= []).push({
            victimUserId: rt.userId,
            ...(rt.entryId ? { victimEntryId: rt.entryId } : {}),
            atMs: m.clock,
            tier: m.tile.tier,
            victimStakeCents: stakeCentsOfRuntime(m, rt),
            victimOnMapMs: Math.max(0, (rt.sessionMsBefore ?? 0) + m.clock - rt.enteredAtMs),
            victimDmgDealt: Math.max(0, Math.round(rt.stats.dmgDealt)),
          });
        }
        // In-raid estimate only (the web makes the real ranked check at settlement).
        if (pvpLikelyRanked(killer, rt)) creditRaidXp(m, killer, "pvp", killer.self.kills);
      }
    }
    // A bullet still in flight can kill after its shooter already extracted or died: keep their
    // frozen result in line and resend it.
    if (killer.exitReport) {
      killer.exitReport.kills = killer.self.kills;
      killer.exitReport.stats = { ...killer.stats };
      if (killer.exitReport.victims) killer.exitReport.victims = [...killer.victims];
      if (killer.exitReport.victimKills) killer.exitReport.victimKills = [...(killer.victimKills ?? [])];
    }
    if (killer.outcome) {
      killer.outcome = { ...killer.outcome, kills: killer.self.kills };
      if (!killer.isNpc) m.emit({ type: "outcome", to: killer.rosterIndex, msg: killer.outcome });
    }
  }
  const by = killer && killer !== rt ? killer : null;
  // Death recap (recap.ts): a snapshot of this tick, before finishPlayer clears the vision row.
  if (!rt.isNpc) rt.recap = buildRecap(m, rt, by, weapon);
  const { lost, dropped } = buildCorpse(m, rt, by);
  // First raid (first-raid.ts): an NPC kill credited to a first raider moves its chain on (the body
  // exists now: it is the next mark).
  if (by && !by.isNpc && rt.isNpc) m.firstRaid.onNpcKill(by, rt);
  m.emit({
    type: "kill",
    src: by?.rosterIndex ?? -1,
    msg: {
      victim: rt.nickname,
      victimId: rt.id,
      killer: by ? by.nickname : "",
      killerId: by ? by.id : "",
      weapon,
      killerRole: by?.pub.role ?? NPC_ROLE.NONE,
      victimRole: p.role,
      // Guild tags (docs/GUILDS.md): the feed shows "[TAG] Nick" for humans with a guild.
      ...(by && !by.isNpc && by.pub.guild ? { killerTag: by.pub.guild } : {}),
      ...(!rt.isNpc && p.guild ? { victimTag: p.guild } : {}),
    },
  });
  emitSound(m, rt, SoundKind.death, p.x, p.y);
  // WORLD v6 (D13): the event boss died → BattleState.bossState = killed, world event for the lobby.
  if (m.world && p.role === NPC_ROLE.BOSS && m.state.bossState === 1) {
    m.state.bossState = 2;
    const kind = m.npcs.info(rt)?.kind;
    if (kind) {
      const human = by && !by.isNpc ? by : null;
      // byUserId only for a registered raider: a guest's userId is a throwaway session id.
      m.emit({ type: "world", kind: "boss_killed", boss: kind, by: human ? human.nickname : "", byUserId: human && !human.guest && human.userId ? human.userId : null });
    }
  }
  syncPublic(rt);
  m.finishPlayer(rt, "dead", { lost, dropped });
}

/**
 * What happens to a carried list on death; pure apart from the rng draws (one per unique, none
 * with `noBreak`: every NPC bag, NPC.NO_BREAK — every unique it carries reaches the corpse).
 */
export function deathSplit(
  carried: readonly ItemLike[],
  rng: () => number,
  noBreak = false,
): { lost: ItemLike[]; dropped: ItemLike[]; remains: ItemLike[]; shown: ItemLike[] } {
  const lost: ItemLike[] = [];
  const dropped: ItemLike[] = [];
  const remains: ItemLike[] = [];
  const shown: ItemLike[] = [];
  for (const item of carried) {
    // The free kit and guild rations (bound to the dead, GS §4.4) vanish: never in the body.
    if (item.flags & (ITEM_FLAG.FREE | ITEM_FLAG.RATION)) continue;
    if (isTrackedUnique(item)) {
      if (!noBreak && rng() < BREAK_CHANCE_ON_DEATH) {
        const broken = { ...item, flags: item.flags | ITEM_FLAG.BROKEN };
        lost.push(broken);
        shown.push({ ...broken });
        continue;
      }
      dropped.push(item);
    }
    remains.push(item);
    shown.push(item);
  }
  return { lost, dropped, remains, shown };
}

/**
 * Break roll per unique, then the remains (fixed order: w1 w2 armor bp p0..p3 b0..) plus the dog
 * tag become the corpse. Returns the broken uniques (`lost`) and the surviving uniques (`dropped`,
 * for the outcome screen: "left in your body").
 */
export function buildCorpse(m: Match, rt: PlayerRuntime, killer: PlayerRuntime | null = null): { lost: ItemLike[]; dropped: ItemLike[] } {
  const noBreak = NPC.NO_BREAK && rt.isNpc;
  const { lost, dropped, shown } = deathSplit(carriedItems(rt).map((c) => c.item), m.rng, noBreak);
  clearSlots(rt);
  // WP-10 (HW §9.8): each resource unit breaks with LOAD.BREAK_CHANCE (PlayerExitReport.resBroken); the rest is in the body.
  if (!rt.isNpc) m.resEvents.breakOnDeath(rt, shown);
  // Guests drop no tag (WORLD v6 D22, DOG_TAG.GUEST_TAG).
  if (!rt.isNpc && (!rt.guest || DOG_TAG.GUEST_TAG)) shown.push(makeItem("junk_dogtag", { label: rt.nickname, lvl: rt.level, ref: tagRefOf(rt) }));
  // Loot v2: the event boss's bag, paid from the room's budget reserve (sim/mint.ts), lies in its body.
  if (rt.isNpc) shown.push(...m.mint.onBossDeath(rt));
  // A room key the NPC carried now lies open to humans: its room's stash reserves its price (HW §10.5).
  if (rt.isNpc) m.objectives.onKeysSeen(shown);
  // Broken uniques stay in the body as BROKEN copies, in their slot order: searchers see what was
  // lost (fog-safe: loot entries reach searchers only) but can never take them (takeFromLoot), and
  // they are no part of what is left inside (remaining / leftInside / emptied).
  const body = m.containers.addCorpse(rt, shown, killer);
  // WP-10 (HW §9.9): the kill of the body for its corpse_kill takes, and the deaths between event sides (A-15).
  m.resEvents.onCorpse(body, rt, killer);
  return { lost, dropped };
}
