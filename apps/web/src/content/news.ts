/**
 * Patch notes for the News panel (WORLD v6 D27) and the public /news page: a static list, newest
 * first. No CMS and no news table; add a post by adding an object at the top. `id` must be unique
 * (the News dot compares it, and /news uses it as the entry's anchor: /news#<id>).
 *
 * The menu panel shows `tag`, `date`, `title` and `body` as plain text. The optional fields are for
 * /news only: `tags` (extra labels), `intro` (a lead paragraph) and `sections` (headed bullet
 * lists). Those page-only strings may use `**bold**` and `[label](/path)` links; keep `body` plain.
 *
 * One product everywhere (lib/edition.ts): every client gets the same posts. The `sol = false` variant
 * (no wallet / treasury / market lines) is the old iDos-edition copy, kept only behind the parameter (tests).
 */
import { ITEM_SINKS, STAKE, WORLD } from "@extract/shared";

export interface NewsSection {
  heading: string;
  items: string[];
}

export interface NewsPost {
  id: string;
  /** "2026-10-06" (UTC day). */
  date: string;
  title: string;
  tag: "update" | "event" | "fix";
  /** Short plain-text bullets: the whole post in the menu panel, the summary on /news. */
  body: string[];
  /** /news only: extra labels shown after `tag`, e.g. "alpha". */
  tags?: string[];
  /** /news only: a lead paragraph above the bullets. */
  intro?: string;
  /** /news only: headed detail lists under the bullets. */
  sections?: NewsSection[];
}

const CYCLE_MIN = Math.round(WORLD.CYCLE_MS / 60_000);
const CLOSE_MIN = Math.round(WORLD.ENTRY_CLOSE_MS / 60_000);
const GROUND_MIN = Math.round(WORLD.GROUND_EXPIRE_MS / 60_000);
const CORPSE_MIN = Math.round(WORLD.CORPSE_EXPIRE_MS / 60_000);
const ENTRIES = WORLD.MAX_ENTRIES_PER_CYCLE;
const STAKE_PCT = Math.round(STAKE.TRADABLE_MIN * 100);
const WEAR_PCT = Math.round(ITEM_SINKS.WEAPON_WEAR_PER_RAID * 100);

/** Every post for a build (`sol` = the main build's SOL economy). */
export function newsPosts(sol: boolean = true): readonly NewsPost[] {
  // The treasury and the loot pool closed with the loot update (2026-10-14 post): older posts say what was true then.
  const valuables = sol ? "Until the loot update, valuables went to the treasury" : "Until the loot update, valuables went back into the loot pool";
  return [
  {
    id: "2026-10-14-loot-update",
    date: "2026-10-14",
    title: "Loot update: risk makes loot tradable",
    tag: "update",
    tags: ["loot", "economy"],
    intro:
      "Tradable loot now comes from the raiders who put real gear on the line. Every map has **one budget** of tradable finds, fed by everyone who drops in with a kit at stake, and what you lose is **gone for good**.",
    body: [
      "Every map has one budget for tradable finds. It grows with each raider who stays on the map with real gear on: the more gear at stake, the more tradable loot appears.",
      `Pick up a find while your gear is worth at least ${STAKE_PCT}% of a typical kit and it is tradable. Picked up on the free kit, it comes out Worn: yours to use, not to sell.`,
      sol
        ? "Gear that breaks on death, rots in a body or is caught in the wipe is destroyed. Nothing goes to the treasury or a loot pool any more."
        : "Gear that breaks on death, rots in a body or is caught in the wipe is destroyed. Nothing goes back into a loot pool any more.",
      `Weapons wear ${WEAR_PCT}% in every raid they fire. Traders repair for credits; a repaired tradable item becomes yours only.`,
      "Traders sell consumables, repairs and credit cosmetics: titles, kill-feed sprays and banners.",
      sol
        ? "The SOL starter kit, the SOL item market and iDos crates are gone. Gear comes from raids, the SPOILS store and the player market."
        : "Gear comes from raids and the SPOILS store.",
      "Every change to the loot budget is public on the Season and Economy pages.",
    ],
    sections: [
      {
        heading: "Tradable or Worn",
        items: [
          "**One budget per map.** Containers, airdrops, boss bags and locked-room stashes all draw on it. It grows a few minutes after each raider with real gear arrives; a dropped kit or the free kit adds nothing.",
          `**Your stake decides.** A find is tradable when the raider who first picks it up carries gear worth at least ${STAKE_PCT}% of a typical kit, Worn otherwise. The class never changes after that, even if the item changes hands.`,
          "**Worn finds** keep their rarity and work like any gear, but stay yours: they can't be sold or repaired.",
        ],
      },
      {
        heading: "What leaves the game",
        items: [
          "**Death.** Gear can break when you die; what survives stays in your body for anyone to take.",
          "**Bodies and the ground.** Whatever nobody picks up vanishes with the body or the dropped item, for good.",
          "**Wear.** Weapons lose durability in raids they fire and armor when it takes hits; at zero the item is destroyed.",
        ],
      },
      {
        heading: "Traders",
        items: [
          "**Repairs.** Restore durability for credits; the maximum drops a little, and a tradable item becomes yours only.",
          "**Cosmetics.** Titles next to your name, kill-feed sprays and banners, bought and equipped in the Traders tab.",
          sol ? "**No more gear for credits.** Weapons, armor and backpacks come from raids, the SPOILS store and the player market." : "**No more gear for credits.** Weapons, armor and backpacks come from raids and the SPOILS store.",
        ],
      },
    ],
  },
  {
    id: "2026-10-10-spoils-tasks",
    date: "2026-10-10",
    title: "Earn $SPOILS for daily tasks",
    tag: "event",
    tags: ["spoils", "quests"],
    intro:
      "Daily tasks now pay **SPOILS tokens** to accounts linked to iDos Games: **100** for your first task of the day, **200** for the second and **500** for the third.",
    body: [
      "Daily tasks now pay SPOILS: 100, 200 and 500 for your 1st, 2nd and 3rd task of the day.",
      "Rewards go to your iDos Games account. Play on iDos Games or link it from the account menu.",
      "Open from your first day, at any level.",
    ],
    sections: [
      {
        heading: "How it works",
        items: [
          "Finish any daily task in a raid. The order counts, not the task: the 1st one of the UTC day pays 100, the 2nd 200, the 3rd 500.",
          "Your reward is sent to iDos Games the next time you play there, and shows on your task as **SPOILS claimed**.",
          "While the iDos reward pool is still being funded, rewards arrive as **SPOILS (pending pool)** and turn into SPOILS once the pool is filled.",
        ],
      },
    ],
  },
  {
    id: "2026-10-09-spoils-rewards",
    date: "2026-10-09",
    title: "$SPOILS rewards are coming",
    tag: "event",
    tags: ["spoils", "accounts"],
    intro:
      "Soon you'll earn **SPOILS tokens** for quests and raids. Nothing is paid out yet, and there are no amounts or dates to share. Gear up now: loot, build your kit, level up.",
    body: [
      "$SPOILS rewards are coming: soon you'll earn SPOILS tokens for quests and raids.",
      "Gear up now: loot, build your kit, level up.",
      "One account everywhere: play the same raider on spoils.gg, the Android app and iDos Games. Link them with a one-time code from the account menu.",
      "The SPOILS token trades on its iDos Games page.",
    ],
    sections: [
      {
        heading: "Link your accounts",
        items: [
          "Open the account menu (☰) and choose **Link accounts** (on iDos Games: **Play on spoils.gg & phone**), then **Get code**.",
          "On the other device, open the account menu and choose **Have a link code? Enter it**, or use the sign-in page.",
          "Signed in on both? Entering the code merges the two accounts into the one with more XP: items, credits, friends and cosmetics come along.",
        ],
      },
      {
        heading: "SPOILS token",
        items: ["Buy or sell SPOILS on [its iDos Games page](https://idosgames.com/app/8YECHSD4/). Rewards will be paid in the same token once they start."],
      },
    ],
  },
  {
    id: "2026-10-06-alpha",
    date: "2026-10-06",
    title: "Alpha is open: The Outskirts is always on",
    tag: "update",
    tags: ["alpha", "world"],
    intro: `The ${CYCLE_MIN}-minute world is here. **The Outskirts** is now one live map that never waits for a lobby to fill: drop in, loot what you can carry and get out before the wipe. This is an alpha, so expect rough edges, and tell us what breaks.`,
    body: [
      `No more queues. The Outskirts is one live map that wipes every ${CYCLE_MIN} minutes. Drop in whenever you like; entry closes ${CLOSE_MIN} minutes before the wipe.`,
      `Extract or die and you can drop in again on the same map with a fresh loadout, up to ${ENTRIES} times per map.`,
      "Bosses are now events, announced in the lobby before the map starts. A boss holds its spot until someone takes it down.",
      "Raids earn XP. Level up and climb the Level, Raider kills and NPC kills leaderboards.",
      sol
        ? "New main menu, touch controls for phones, a crosshair, and wallet linking with Sign-In with Solana."
        : "New main menu, touch controls for phones and a crosshair.",
      `Loose items vanish after ${GROUND_MIN} minutes on the ground and bodies after ${CORPSE_MIN} minutes. ${valuables}.`,
    ],
    sections: [
      {
        heading: "The world",
        items: [
          `**Always live.** One map runs all the time and wipes every ${CYCLE_MIN} minutes, on the clock. The lobby shows how long the current map has left.`,
          `**Drop-in raids.** Join a map that is already running. Entry closes ${CLOSE_MIN} minutes before the wipe, so nobody spawns into the last seconds.`,
          `**Come back in.** Extracted or died? Drop in again on the same map with a fresh loadout, up to ${ENTRIES} times per map.`,
          "**Caught in the wipe.** Anyone still on the map when it wipes loses what they carried in. Watch the countdown and the warnings.",
        ],
      },
      {
        heading: "Bosses",
        items: [
          "**Boss events.** Some maps get a boss. The lobby announces it before that map starts, along with the zone it will hold.",
          "**It stays put.** A boss holds its zone until someone takes it down, and the feed says who did.",
        ],
      },
      {
        heading: "Progress",
        items: [
          "**XP and levels.** Extracting, hauling loot out, opening containers and taking down marauders, guards, bosses and raiders all earn XP.",
          "**Leaderboards.** Climb the Level, Raider kills and NPC kills boards.",
        ],
      },
      {
        heading: "Menu and controls",
        items: [
          "**New main menu.** Play, your stash, the shop, News and the leaderboards live in one full-screen menu, with your level and XP up top.",
          "**Phone controls.** Move and aim sticks plus buttons for roll, use, reload, swap, bandage, medkit, inventory and the map. Play in landscape.",
          "**Crosshair.** On desktop the cursor over the game is a crosshair. On phones a reticle shows where your shots will land while you aim.",
        ],
      },
      ...(sol
        ? [
            {
              heading: "Wallet",
              items: [
                "**Sign-In with Solana.** Link a Solana wallet such as Phantom to your account from the account menu or the Wallet page. Your wallet signs a one-time message to prove it is yours.",
                "**Identity only.** Linking does not move funds and never asks you to sign a transaction. You can unlink at any time.",
              ],
            },
          ]
        : []),
      {
        heading: "Cleanup",
        items: [
          `**Ground loot.** Items left on the ground vanish after ${GROUND_MIN} minutes.`,
          `**Bodies.** Bodies vanish with their contents after ${CORPSE_MIN} minutes. ${valuables} instead of disappearing.`,
        ],
      },
    ],
  },
  ];
}

/** newsPosts() of this build. */
export const NEWS_POSTS: readonly NewsPost[] = newsPosts();

/** Id of the newest post, or null. */
export const LATEST_POST_ID: string | null = NEWS_POSTS[0]?.id ?? null;
