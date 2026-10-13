/**
 * Pure helpers of the lobby's Guild panel (no React, no fetch: menu.test.ts covers them).
 */
import { PARTY } from "@extract/shared";
import type { PartyDto } from "../social/types";
import type { GuildMemberDto } from "./types";

/**
 * The one-tap party action on a guildmate's row (docs/GUILDS.md "Отряд из гильдии в один тап"):
 * - "invite": they are in the menu without a party, and you have no party (inviting starts one) or
 *   lead one with room (an ordinary §18c invite, no friendship needed inside a guild);
 * - "ask": they are in a party (of ≥ 2) with room and you are not in a party with others — a request
 *   to that party's leader, who lets you in with one tap;
 * - null otherwise (you, offline, in your party, in a raid without a party, no room).
 */
export function partyActionFor(m: GuildMemberDto, party: PartyDto | null): "invite" | "ask" | null {
  if (m.you || m.presence === "offline" || m.party === "mine") return null;
  const myOthers = party ? party.members.length > 1 : false;
  if (m.party === "other") return m.partyRoom && !myOthers ? "ask" : null;
  if (m.presence === "raid") return null;
  if (!party) return "invite";
  return party.isLeader && party.members.length + party.invited.length < PARTY.MAX_SIZE ? "invite" : null;
}
