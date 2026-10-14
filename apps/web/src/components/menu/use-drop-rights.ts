"use client";

import { useLobby } from "@/lib/lobby/lobby-context";
import { firstRaidDueOf, partyLeaderTile } from "@/lib/lobby/hex-dto";
import { hasRaided } from "@/lib/lobby/newcomer";
import { canChooseTile, dropHereBlock, type DropRights } from "@/lib/lobby/world-map";
import { useParty } from "./party-context";

export interface DropRightsValue {
  rights: DropRights;
  /** May pick `Drop here` / an explicit tile on PLAY (canChooseTile). */
  mayChoose: boolean;
  /** Why not (dropHereBlock), null when the player may. */
  block: string | null;
  /** The server's Auto treats this player as a first raid (HW §8.5: the quietest busy T1). */
  firstRaid: boolean;
  /** In a party and not its leader: the leader picks (HW §8.3). */
  follower: boolean;
  /** Leading a party: a pick goes to the party too (POST /api/party/tile). */
  leader: boolean;
  /** A follower's view of the leader's pick: "q,r", null = Auto, undefined = unknown (no WP-7 party field yet). */
  leaderTile: string | null | undefined;
  /** A registered account (not a guest): server picks are stored on the account. */
  registered: boolean;
}

/**
 * Who may choose the drop tile (HW §8.5, §12.2; plan §5 p. 201, 210) — one rule for the World panel, the
 * world card and PLAY. A newcomer is a player the server still treats as a first raid
 * (`MeWorldDto.firstRaidDue`, the server's ftueDueSql); an older web without the field falls back to
 * "has finished a raid" (hasRaided).
 */
export function useDropRights(): DropRightsValue {
  const { user, me, stash } = useLobby();
  const { state: party } = useParty();
  const due = firstRaidDueOf(me);
  const raided = due !== undefined ? !due : hasRaided(me, stash.data?.xp);
  const p = party?.party ?? null;
  const follower = Boolean(p && !p.isLeader);
  const rights: DropRights = { signedIn: Boolean(user), raided, partyFollower: follower };
  return {
    rights,
    mayChoose: canChooseTile(rights),
    block: dropHereBlock(rights),
    firstRaid: raided !== true,
    follower,
    leader: Boolean(p?.isLeader),
    leaderTile: follower ? partyLeaderTile(p) : undefined,
    registered: Boolean(user && !user.isGuest),
  };
}
