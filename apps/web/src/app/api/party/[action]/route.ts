import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { isPartyAction, parsePartyTile, partyAction, type PartyAction } from "@/lib/social/party";
import { socialCaller, socialError } from "@/lib/social/route";
import { parseNickname } from "@/lib/social/rules";
import type { SocialOkBody } from "@/lib/social/types";
import { worldNow } from "@/lib/world/clock";

export const dynamic = "force-dynamic";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NICK_ACTIONS: ReadonlySet<PartyAction> = new Set(["invite", "uninvite", "kick", "lead", "ask", "admit", "deny"]);

function okText(action: PartyAction, nick: string, follow: boolean, tile: string): string {
  switch (action) {
    case "tile":
      return tile === "auto" ? "Your party drops on Auto." : "Your party drops on the tile you picked.";
    case "invite":
      return `Invited ${nick} to your party.`;
    case "uninvite":
      return `Invite to ${nick} cancelled.`;
    case "accept":
      return "You joined the party.";
    case "decline":
      return "Invite declined.";
    case "leave":
      return "You left the party.";
    case "kick":
      return `${nick} removed from the party.`;
    case "disband":
      return "Party disbanded.";
    case "lead":
      return `${nick} leads the party now.`;
    case "follow":
      return follow ? "You'll drop in when the leader does." : "Follow leader is off.";
    case "ask":
      return `Asked ${nick} to let you into their party.`;
    case "admit":
      return `${nick} joined your party.`;
    case "deny":
      return `Declined ${nick}'s request.`;
  }
}

/**
 * POST /api/party/{invite|uninvite|accept|decline|leave|kick|disband|lead|follow|ask|admit|deny|tile}. Bodies:
 * `{ nickname }` (invite, uninvite, kick, lead; ask: a member of the party to join — the toast names
 * its leader; admit / deny: who asked), `{ partyId }` (accept, decline), `{ follow }` (follow),
 * `{ tile: "q,r" | "auto" }` (tile: the leader's T1 pick for the party's drops, HW §8.3, §12.2; leader only),
 * none otherwise. Registered users only, throttled per user. 200 SocialOkBody; errors SocialErrorBody.
 */
export async function POST(req: Request, ctx: { params: Promise<{ action: string }> }) {
  const { action } = await ctx.params;
  if (!isPartyAction(action)) return socialError("bad_body");
  const who = await socialCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as { nickname?: unknown; partyId?: unknown; follow?: unknown; tile?: unknown } | null;

  let nickname: string | undefined;
  if (NICK_ACTIONS.has(action)) {
    const n = parseNickname(body?.nickname);
    if (!n) return socialError(action === "invite" || action === "ask" ? "not_found" : "bad_body");
    nickname = n;
  }
  let partyId: string | undefined;
  if (action === "accept" || action === "decline") {
    if (typeof body?.partyId !== "string" || !UUID_RE.test(body.partyId)) return socialError("no_invite");
    partyId = body.partyId.toLowerCase();
  }
  if (action === "follow" && typeof body?.follow !== "boolean") return socialError("bad_body");
  const follow = body?.follow === true;
  let tile: string | undefined;
  if (action === "tile") {
    const t = parsePartyTile(body?.tile);
    if (!t) return socialError("bad_body");
    tile = t;
  }

  const r = await partyAction(db, who.userId, action, { nickname, partyId, follow, tile }, worldNow());
  if (!r.ok) return socialError(r.code);
  return json({ ok: true, message: okText(action, r.nickname ?? nickname ?? "", follow, tile ?? "") } satisfies SocialOkBody);
}
