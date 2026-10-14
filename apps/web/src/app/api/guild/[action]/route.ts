import { bigKickLabel, disbandScheduledLabel, parseGuildTag, top10DelayLabel, type GuildJoinMode } from "@extract/shared";
import { db } from "@/db/client";
import { json, readJson } from "@/lib/lobby/route-helpers";
import { deleteChat, reportChat } from "@/lib/guild/chat";
import { guildAction, isGuildAction, type GuildAction, type GuildActionInput } from "@/lib/guild/guild";
import { guildCaller, guildError } from "@/lib/guild/route";
import { isJoinMode, parseDescription, parseGuildName, parseNewTag } from "@/lib/guild/rules";
import type { GuildCreateOkBody, GuildOkBody } from "@/lib/guild/types";
import { startGuildCreate } from "@/lib/guild/create-pay";
import { spoilsSpot } from "@/lib/spoils-pay/spot-price";
import { payErrorResponse } from "@/lib/spoils-pay/server";
import { parseNickname } from "@/lib/social/rules";
import { worldNow } from "@/lib/world/clock";
import { guildReauthAction } from "@/lib/integrity/reauth";
import { reauthGate } from "@/lib/integrity/reauth-route";

export const dynamic = "force-dynamic";

const TAG_ACTIONS: ReadonlySet<GuildAction> = new Set(["join", "request", "cancel-request", "accept-invite", "decline-invite"]);
const NICK_ACTIONS: ReadonlySet<GuildAction> = new Set([
  "invite",
  "uninvite",
  "accept-request",
  "decline-request",
  "kick",
  "promote",
  "demote",
  "transfer",
  "kick-cancel",
  "transfer-cancel",
]);

/** The answer of a delayed action (M-5, M-6, the top-10 delay): when it runs and who may cancel, from the rules book. */
function delayedText(action: GuildAction, nickname: string, why: "big_kick" | "top10" | undefined): string {
  if (action === "disband") return disbandScheduledLabel();
  if (action === "kick" && why === "big_kick") return bigKickLabel(nickname);
  return `${action === "kick" ? `Kick of ${nickname}` : `Leadership to ${nickname}`} scheduled. ${top10DelayLabel()}`;
}

function okText(action: GuildAction, r: { tag?: string; nickname?: string; name?: string; runAt?: number; why?: "big_kick" | "top10" }): string {
  const g = r.tag ? `[${r.tag}]${r.name ? ` ${r.name}` : ""}` : "the guild";
  const n = r.nickname ?? "";
  // WP-12 (M-5, M-6, the top-10 delay): a delayed action says so; the builders carry the rule numbers.
  if (r.runAt !== undefined) return delayedText(action, n, r.why);
  switch (action) {
    case "create":
      return `${g} is reserved for you. Pay to found it.`;
    case "join":
    case "accept-invite":
      return `Welcome to ${g}!`;
    case "request":
      return `Request sent to ${g}.`;
    case "cancel-request":
      return `Request to ${g} cancelled.`;
    case "decline-invite":
      return `Invite from ${g} declined.`;
    case "invite":
      return `Invited ${n} to the guild.`;
    case "uninvite":
      return `Invite to ${n} cancelled.`;
    case "accept-request":
      return `${n} joined the guild.`;
    case "decline-request":
      return `Declined ${n}'s request.`;
    case "kick":
      return `${n} removed from the guild.`;
    case "promote":
      return `${n} is now an officer.`;
    case "demote":
      return `${n} is a member again.`;
    case "transfer":
      return `${n} leads the guild now.`;
    case "leave":
      return `You left ${g}.`;
    case "disband":
      return `${g} is disbanded.`;
    case "settings":
      return "Guild settings saved.";
    case "kick-cancel":
      return `The kick of ${n} is cancelled.`;
    case "transfer-cancel":
      return "The leadership change is cancelled.";
    case "disband-cancel":
      return "The disband is cancelled.";
  }
}

/**
 * POST /api/guild/<action>. Bodies: `{ name, tag }` (create: answers GuildCreateOkBody with the SPOILS
 * payment intent to pay — the guild is founded after the payment; 503 no_price without a live price), `{ tag }` (join, request,
 * cancel-request, accept-invite, decline-invite), `{ nickname }` (invite, uninvite, accept-request,
 * decline-request, kick, promote, demote, transfer), `{ joinMode?, description? }` (settings),
 * `{ id }` (chat-delete, chat-report), `{ confirmTag }` (disband of a guild with season points, M-6), `{ nickname }`
 * (kick-cancel, transfer-cancel; officers), none otherwise (disband-cancel). Registered users only, throttled per user.
 * 200 GuildOkBody; errors GuildErrorBody.
 */
export async function POST(req: Request, ctx: { params: Promise<{ action: string }> }) {
  const { action } = await ctx.params;
  const chatAction = action === "chat-delete" || action === "chat-report";
  if (!chatAction && !isGuildAction(action)) return guildError("bad_body");
  const who = await guildCaller({ limit: true });
  if ("res" in who) return who.res;
  const body = (await readJson(req)) as Record<string, unknown> | null;
  const now = worldNow();
  // WP-13 (GS §8.8): from T−30 leaving, kicking, disbanding and handing over the lead need a fresh sign-in.
  const reauth = await reauthGate(guildReauthAction(action), now);
  if (reauth) return reauth;

  if (chatAction) {
    const id = Number(body?.id);
    if (!Number.isSafeInteger(id) || id <= 0) return guildError("bad_body");
    const r = action === "chat-delete" ? await deleteChat(db, who.userId, id) : await reportChat(db, who.userId, id, now);
    if (!r.ok) return guildError(r.code);
    return json({ ok: true, message: action === "chat-delete" ? "Message deleted." : "Reported. Thanks — the admins will look at it." } satisfies GuildOkBody);
  }
  if (!isGuildAction(action)) return guildError("bad_body");

  const input: GuildActionInput = {};
  if (action === "create") {
    const name = parseGuildName(body?.name);
    if (!name.ok) return guildError(name.code);
    const tag = parseNewTag(body?.tag);
    if (!tag.ok) return guildError(tag.code);
    // Founding is paid in SPOILS (lib/guild/create-pay.ts): an order + payment intent; the grant founds it.
    try {
      const r = await startGuildCreate(db, who.userId, name.name, tag.tag, now, { price: () => spoilsSpot.get() });
      if (!r.ok) return guildError(r.code, r.until ? { until: r.until } : {});
      return json({ ok: true, message: okText("create", r), name: r.name, tag: r.tag, intent: r.intent } satisfies GuildCreateOkBody);
    } catch (e) {
      return payErrorResponse(e);
    }
  } else if (TAG_ACTIONS.has(action)) {
    const tag = parseGuildTag(body?.tag);
    if (!tag) return guildError("not_found");
    input.tag = tag;
  } else if (NICK_ACTIONS.has(action)) {
    const n = parseNickname(body?.nickname);
    if (!n) return guildError(action === "invite" ? "not_found" : "bad_body");
    input.nickname = n;
  } else if (action === "settings") {
    if (body?.joinMode !== undefined) {
      if (!isJoinMode(body.joinMode)) return guildError("bad_body");
      input.joinMode = body.joinMode as GuildJoinMode;
    }
    if (body?.description !== undefined) {
      const d = parseDescription(body.description);
      if (!d.ok) return guildError(d.code);
      input.description = d.text;
    }
    if (input.joinMode === undefined && input.description === undefined) return guildError("bad_body");
  } else if (action === "disband" && typeof body?.confirmTag === "string") {
    input.confirmTag = body.confirmTag.slice(0, 8);
  }

  const r = await guildAction(db, who.userId, action, input, now);
  if (!r.ok) return guildError(r.code, r.until ? { until: r.until } : {});
  return json({ ok: true, message: okText(action, r), ...(r.tag ? { tag: r.tag } : {}), ...(r.runAt !== undefined ? { runAt: r.runAt } : {}) } satisfies GuildOkBody);
}
