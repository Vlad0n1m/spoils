import type { Detector } from "./types";
import { altLinkDetector, staffLinkDetector } from "./links";
import { passiveVictimDetector, pvpMatrixDetector } from "./pvp";
import { rosterChurnDetector } from "./guilds";
import { botStatsDetector, rationMinDetector, voidRateDetector } from "./sessions";
import {
  afkHoldDetector,
  coexistDetector,
  feederDetector,
  groundPickupDetector,
  lateSpikeDetector,
  sparringDetector,
  transitDetector,
  uncontestedDetector,
} from "./events";
import { sisterGuildsDetector } from "../sisters";

/**
 * Every detector the integrity cron runs, in order (GS §8.3). A-1's pass_payer / wallet_root / handoff
 * are names of altLinkDetector's flags (the graph decides them); Z-6 payout_dest is raised when the
 * address changes (payout-dest.ts); A-1 link_crowd by the graph step (crowds.ts); A-10 crash_after_msg by
 * the game server's crash report (crash.ts). Z-9 sister_guilds runs here (sisters.ts). A later package
 * adds a detector here by one line; the event rules' loaders go to detectors/loaders.ts.
 */
export const DETECTOR_LIST: readonly Detector[] = [
  altLinkDetector,
  staffLinkDetector,
  pvpMatrixDetector,
  passiveVictimDetector,
  rosterChurnDetector,
  rationMinDetector,
  voidRateDetector,
  botStatsDetector,
  coexistDetector,
  afkHoldDetector,
  feederDetector,
  uncontestedDetector,
  groundPickupDetector,
  lateSpikeDetector,
  transitDetector,
  sparringDetector,
  sisterGuildsDetector,
];
