import { NextResponse } from "next/server";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { getSession } from "@/lib/session";
import { trackSession } from "@/lib/analytics/track";
import {
  GUEST_DEMO_BALANCE_CENTS,
  isGuestPlayEnabled,
} from "@/lib/guest-play";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { clientIp, guestLimiter } from "@/lib/auth-rate-limit";
import { freeGuestNickname, nicknameRegistered } from "@/lib/guest-nickname-db";
import { nameAllowed } from "@/lib/chat/filter";

/**
 * `{}` (the lobby's one-tap "Play as guest"): the server picks the nickname (lib/guest-nickname.ts). A chosen
 * `nickname` passes the chat's nickname filter (HW §11.3 «Ники», name_filtered) like registration and the guest
 * rename: a guest who picks a name again keeps their id, so this is a rename path too.
 */
const bodySchema = z.object({
  nickname: z
    .string()
    .min(2)
    .max(16)
    .regex(/^[a-zA-Z0-9_]+$/, "letters, numbers, underscores only")
    .optional(),
});

export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return NextResponse.json({ error: blocked.error }, { status: blocked.status });
  if (!isGuestPlayEnabled()) {
    return NextResponse.json({ error: "guest_play_disabled" }, { status: 403 });
  }
  const gate = guestLimiter.take(clientIp(req));
  if (!gate.ok) {
    return NextResponse.json(
      { error: "rate_limited" },
      { status: 429, headers: { "Retry-After": String(gate.retryAfterSec) } },
    );
  }

  const parsed = bodySchema.safeParse((await req.json().catch(() => null)) ?? {});
  if (!parsed.success) {
    return NextResponse.json(
      { error: "bad_body", details: parsed.error.flatten() },
      { status: 400 },
    );
  }
  const chosen = parsed.data.nickname;
  if (chosen && !nameAllowed(chosen)) return NextResponse.json({ error: "name_filtered" }, { status: 400 });
  if (chosen && (await nicknameRegistered(chosen))) {
    return NextResponse.json({ error: "nickname_taken" }, { status: 409 });
  }
  const nickname = chosen ?? (await freeGuestNickname());
  if (!nickname) return NextResponse.json({ error: "busy" }, { status: 503 });

  const session = await getSession();
  // A guest who picks a name again keeps their id, so their raids stay theirs (and move into the
  // account they sign up for: lib/account/guest-carry.ts).
  const id = session.guest && session.userId ? session.userId : randomUUID();
  session.guest = true;
  session.userId = id;
  session.nickname = nickname;
  await session.save();
  await trackSession({ userId: id, guest: true }, false);

  return NextResponse.json({
    status: "ok",
    user: {
      id,
      email: "",
      nickname,
      balanceCents: GUEST_DEMO_BALANCE_CENTS.toString(),
      depositAddress: "",
      isGuest: true,
    },
  });
}
