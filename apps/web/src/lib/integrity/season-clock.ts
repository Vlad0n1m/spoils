import { SEASON_RULES } from "@extract/shared";
import type { SeasonInfo } from "../season/config";

/**
 * The season's deadlines the integrity rules use (GS §1, §5.7, §8.8): the roster lock T−21, the payout
 * address lock T−14 and re-auth for guild actions from T−30, counted back from the season end. In the
 * preseason (no prizes, `s0`) or without an end date none of them applies. WP-11 moves the end to the
 * `seasons` table; until then it is SPOILS_SEASON_END (lib/season/config.ts).
 */
export interface SeasonLocks {
  seasonId: string;
  endsAt: number;
  rosterLockAt: number;
  walletLockAt: number;
  reauthFromAt: number;
}

const DAY = 86_400_000;

export function seasonLocks(s: Pick<SeasonInfo, "id" | "endsAt" | "preseason">): SeasonLocks | null {
  if (s.preseason || s.endsAt === null) return null;
  return {
    seasonId: s.id,
    endsAt: s.endsAt,
    rosterLockAt: s.endsAt - SEASON_RULES.ROSTER_LOCK_DAYS * DAY,
    walletLockAt: s.endsAt - SEASON_RULES.WALLET_LOCK_DAYS * DAY,
    reauthFromAt: s.endsAt - SEASON_RULES.REAUTH_FROM_DAYS * DAY,
  };
}

/** The window from the roster lock to the payout (the season end + Final): merges of top-10 members are refused. */
export function inMergeLock(l: SeasonLocks | null, now: number): boolean {
  return !!l && now >= l.rosterLockAt && now < l.endsAt + SEASON_RULES.FINAL_DAYS * DAY;
}
