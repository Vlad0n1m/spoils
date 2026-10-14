import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { getSession } from "@/lib/session";
import { GUEST_DEMO_BALANCE_CENTS } from "@/lib/guest-play";
import { sessionGate } from "@/lib/integrity/session-gate";

export async function GET() {
  const session = await getSession();
  if (session.guest && session.userId && session.nickname) {
    return NextResponse.json({
      user: {
        id: session.userId,
        email: "",
        nickname: session.nickname,
        balanceCents: GUEST_DEMO_BALANCE_CENTS.toString(),
        depositAddress: "",
        isGuest: true,
      },
    });
  }
  if (!session.userId) {
    return NextResponse.json({ user: null }, { status: 200 });
  }
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.id, session.userId))
    .limit(1);
  // Gone, or merged into another account (lib/account/merge.ts): this session is over.
  if (rows.length === 0 || rows[0]!.mergedInto) {
    session.destroy();
    return NextResponse.json({ user: null }, { status: 200 });
  }
  // WP-13 (GS §8.8): a session older than the account's epoch (Log out everywhere, an admin reset) is over
  // here too, so the lobby shows the sign-in instead of an account every other route refuses. A banned
  // account stays signed in with `restricted` (the lobby shows the sanction and the Appeal button).
  const gate = await sessionGate(db, session.userId, session.epoch);
  if (gate === "stale") {
    session.destroy();
    return NextResponse.json({ user: null }, { status: 200 });
  }
  const u = rows[0]!;
  return NextResponse.json({
    ...(gate === "banned" ? { restricted: true } : {}),
    user: {
      id: u.id,
      email: u.email,
      nickname: u.nickname,
      balanceCents: u.balanceCents.toString(),
      depositAddress: u.depositAddress,
      isGuest: false,
    },
  });
}
