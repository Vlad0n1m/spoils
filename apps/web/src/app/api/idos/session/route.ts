import { createHash, randomBytes, randomUUID } from "node:crypto";
import { NextResponse, after } from "next/server";
import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { users } from "@/db/schema";
import { getSession, sessionToken } from "@/lib/session";
import { sessionGate, stampSession } from "@/lib/integrity/session-gate";
import { clearReauthWanted, freshAuth, reauthWanted } from "@/lib/integrity/reauth";
import { trackSession } from "@/lib/analytics/track";
import { deriveDepositPubkey } from "@/lib/keypair";
import { checkSameOriginRequest } from "@/lib/request-guard";
import { clientIp, registerLimiter } from "@/lib/auth-rate-limit";
import { IDOS_ACCOUNT_EMAIL_DOMAIN, parseIdosTitleIds } from "@/lib/edition";
import { IDOS_TICKET_RE, idosAccountKey, verifyIdosSession } from "@/lib/idos/verify";
import { nicknameBase } from "@/lib/idos/bridge-protocol";
import { resolveAccount } from "@/lib/account/merged";
import { flushSpoilsGrants, hasOpenSpoilsGrants } from "@/lib/idos/spoils-grants";
import { spoilsConfig } from "@/lib/idos/spoils-rules";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

const bodySchema = z.object({
  titleId: z.string().max(16),
  userId: z.string().max(128),
  ticket: z.string().max(4096),
  nickname: z.string().max(64).optional(),
  /** WP-13: re-confirm the player with iDos now (the re-auth prompt, GS §8.8). */
  reauth: z.boolean().optional(),
});

/** The client on the iDos title subdomain keeps its session as a token (lib/session.ts): hand it the new seal. */
function tokenOf(session: object): { token?: string } {
  const token = sessionToken(session);
  return token ? { token } : {};
}

/**
 * A live ticket is here: after the answer, send the player's waiting SPOILS task grants with it
 * (lib/idos/spoils-grants.ts; iDos itself checks the ticket on every call). Off unless
 * SPOILS_REWARDS_ENABLED; a failure only logs.
 */
function flushSpoilsLater(userId: string, ticket: string) {
  if (!spoilsConfig().enabled || !IDOS_TICKET_RE.test(ticket)) return;
  after(async () => {
    try {
      if (await hasOpenSpoilsGrants(db, userId)) await flushSpoilsGrants(db, userId, ticket);
    } catch (e) {
      console.error("[spoils] flush after sign-in failed", e);
    }
  });
}

function reply(status: number, body: Record<string, unknown>) {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * iDos sign-in (docs/IDOS_EDITION.md §3.3): the iDos client (deploy/idos-shell) posts the iDos
 * player's { titleId, userId, ticket } with a Bearer session. The Title must be one of IDOS_TITLE_IDS;
 * iDos must accept the ticket (lib/idos/verify.ts). Then the player gets the account linked to that
 * iDos account (users.idos_user_id: made here on first visit with a placeholder email at idos.invalid
 * and no usable password, or a spoils.gg account it was linked to with a code, app/api/account/link),
 * and a session token.
 *
 * Answers: { status: "same" } (the session already is that account, nothing changed),
 * "signed_in", "created"; 404 while IDOS_TITLE_IDS is empty (also middleware.ts), 503
 * idos_unavailable, 403 wrong_title, 401 invalid_session, 429 rate_limited.
 *
 * WP-13 (GS §8.8): the «same» shortcut skips the iDos call only while the session is current. When its
 * epoch is stale («Log out everywhere», an admin reset), or a re-auth is due (`reauth: true` from the
 * prompt, or a 403 reauth_required of this account in the last REAUTH_WANTED_MS — «reopen the game from
 * iDos»), the ticket is checked with iDos and the session re-stamped (epoch, authAt): the answer carries
 * the new token, which every shell build already saves. A stale session whose ticket fails → 401 (the
 * shell drops the token and signs in afresh); a launch-time re-auth that fails keeps «same».
 */
export async function POST(req: Request) {
  const blocked = checkSameOriginRequest(req, { json: true });
  if (blocked) return reply(blocked.status, { error: blocked.error });

  const titles = parseIdosTitleIds(process.env.IDOS_TITLE_IDS);
  if (titles.length === 0) return reply(404, { error: "not_found" });

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return reply(400, { error: "bad_body" });
  const { titleId, userId, ticket, nickname } = parsed.data;
  if (!titles.includes(titleId)) return reply(403, { error: "wrong_title" });
  const key = idosAccountKey(titleId, userId);

  // Already signed in as this iDos account: nothing to check, nothing to change (every page load of
  // the framed edition posts once; this keeps those calls off the iDos API) — unless the session is
  // stale or a re-auth is due (WP-13, above).
  const session = await getSession();
  if (session.userId && !session.guest) {
    const [cur] = await db.select({ idos: users.idosUserId }).from(users).where(eq(users.id, session.userId)).limit(1);
    if (cur?.idos === key) {
      const now = Date.now();
      const stale = (await sessionGate(db, session.userId, session.epoch, now)) === "stale";
      const asked = parsed.data.reauth === true;
      const due = asked || (reauthWanted(session.userId, now) && !freshAuth(session, now));
      if (!stale && !due) {
        flushSpoilsLater(session.userId, ticket);
        return reply(200, { status: "same" });
      }
      const limit = registerLimiter.take(`idos-re:${session.userId}`);
      if (!limit.ok) {
        if (!stale && !asked) return reply(200, { status: "same" });
        return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(limit.retryAfterSec) } });
      }
      const check = await verifyIdosSession({ titleId, userId, ticket }, { baseUrl: process.env.IDOS_API_BASE_URL?.trim() || undefined });
      if (!check.ok) {
        if (!stale && !asked) return reply(200, { status: "same" });
        return check.reason === "invalid" ? reply(401, { error: "invalid_session" }) : reply(503, { error: "idos_unavailable" });
      }
      await stampSession(db, session, session.userId, now);
      await session.save();
      clearReauthWanted(session.userId);
      flushSpoilsLater(session.userId, ticket);
      return reply(200, { status: stale ? "signed_in" : "same", reauth: true, ...tokenOf(session) });
    }
  }

  const gate = registerLimiter.take(`idos:${clientIp(req)}`);
  if (!gate.ok) return NextResponse.json({ error: "rate_limited" }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(gate.retryAfterSec) } });

  const verdict = await verifyIdosSession(
    { titleId, userId, ticket },
    { baseUrl: process.env.IDOS_API_BASE_URL?.trim() || undefined },
  );
  if (!verdict.ok) return verdict.reason === "invalid" ? reply(401, { error: "invalid_session" }) : reply(503, { error: "idos_unavailable" });

  const [found] = await db.select({ id: users.id }).from(users).where(eq(users.idosUserId, key)).limit(1);
  // A merged account (lib/account/merge.ts) signs in as the account it was merged into.
  const existing = found ? await resolveAccount(db, found.id) : null;
  if (existing) {
    session.guest = false;
    session.userId = existing.id;
    session.nickname = existing.nickname;
    await stampSession(db, session, existing.id);
    await session.save();
    await trackSession({ userId: existing.id, guest: false }, false);
    flushSpoilsLater(existing.id, ticket);
    return reply(200, { status: "signed_in", ...tokenOf(session) });
  }

  const id = randomUUID();
  let depositAddress: string;
  try {
    // Required by the users table (unique); the edition never shows or uses it.
    depositAddress = deriveDepositPubkey(id);
  } catch {
    return reply(503, { error: "server_misconfigured" });
  }
  // No email of its own: a stable placeholder at the reserved .invalid domain (never deliverable).
  const email = `${createHash("sha256").update(key).digest("hex").slice(0, 32)}@${IDOS_ACCOUNT_EMAIL_DOMAIN}`;
  // Not a bcrypt hash, so no password ever matches it: the email/password login can't open this account.
  const passwordHash = `!idos:${randomBytes(16).toString("hex")}`;

  const base = nicknameBase(nickname);
  for (let attempt = 0; attempt < 6; attempt++) {
    const nick = attempt === 0 ? base : `${base}_${randomBytes(2).readUInt16BE(0) % 1000}`;
    const taken = await db.select({ id: users.id }).from(users).where(sql`lower(${users.nickname}) = lower(${nick})`).limit(1);
    if (taken.length > 0) continue;
    const created = await db
      .insert(users)
      .values({ id, email, passwordHash, nickname: nick, depositAddress, idosUserId: key })
      .onConflictDoNothing()
      .returning({ id: users.id });
    if (created.length === 0) {
      // A parallel request made the account (same idos key) or took the nickname: use theirs if any.
      const [raced] = await db.select({ id: users.id, nickname: users.nickname }).from(users).where(eq(users.idosUserId, key)).limit(1);
      if (!raced) continue;
      session.guest = false;
      session.userId = raced.id;
      session.nickname = raced.nickname;
      await stampSession(db, session, raced.id);
      await session.save();
      await trackSession({ userId: raced.id, guest: false }, false);
      return reply(200, { status: "signed_in", ...tokenOf(session) });
    }
    session.guest = false;
    session.userId = id;
    session.nickname = nick;
    await stampSession(db, session, id);
    await session.save();
    await trackSession({ userId: id, guest: false }, true);
    return reply(200, { status: "created", ...tokenOf(session) });
  }
  return reply(409, { error: "nickname_unavailable" });
}
