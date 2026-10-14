import { NextResponse } from "next/server";
import { z } from "zod";
import { getSession } from "@/lib/session";
import { GUEST_DEMO_BALANCE_CENTS } from "@/lib/guest-play";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { clientIp, guestLimiter } from "@/lib/auth-rate-limit";
import { NICKNAME_RE } from "@/lib/guest-nickname";
import { nicknameRegistered } from "@/lib/guest-nickname-db";
import { nameAllowed } from "@/lib/chat/filter";

const bodySchema = z.object({ nickname: z.string().regex(NICKNAME_RE) });

/**
 * A guest renames themself (account menu → Change nickname): one-tap guest play starts with a
 * generated name (lib/guest-nickname.ts). Same rules as the guest sign-in: 2–16 letters, digits or
 * underscores, never a registered player's name, the chat's nickname filter (name_filtered, WP-14); the guest throttle per client IP. The next PLAY
 * carries the new name (a raid already on the map keeps the one in its ticket).
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return NextResponse.json({ error: blocked.error }, { status: blocked.status });
  const session = await getSession();
  if (!session.guest || !session.userId || !session.nickname) {
    return NextResponse.json({ error: "not_guest" }, { status: 403 });
  }
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "bad_body" }, { status: 400 });
  const { nickname } = parsed.data;
  if (nickname !== session.nickname && !nameAllowed(nickname)) return NextResponse.json({ error: "name_filtered" }, { status: 400 });
  if (nickname !== session.nickname) {
    const gate = guestLimiter.take(clientIp(req));
    if (!gate.ok) {
      return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(gate.retryAfterSec) } });
    }
    if (await nicknameRegistered(nickname)) return NextResponse.json({ error: "nickname_taken" }, { status: 409 });
    session.nickname = nickname;
    await session.save();
  }
  return NextResponse.json({
    status: "ok",
    user: {
      id: session.userId,
      email: "",
      nickname,
      balanceCents: GUEST_DEMO_BALANCE_CENTS.toString(),
      depositAddress: "",
      isGuest: true,
    },
  });
}
