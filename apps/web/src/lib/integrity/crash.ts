import { z } from "zod";
import { HEADERS, INTEGRITY, type CrashReport } from "@extract/shared";
import { checkGameServerSignature, readCappedText } from "../game-server-hmac";
import type { Db } from "../inventory/db";
import { raiseFlags, weekKey, type FlagDraft } from "./flags";

/**
 * A-10 «a process crash within CRASH_AFTER_MSG_MS of one player's message» (GS §8.3): the game server's
 * crash report (rooms/message-ring.ts — a tick failure at once, a dead process's report at the next boot)
 * becomes an A-10 `crash_after_msg` flag on the account whose non-input message came LAST before the
 * crash, with the other recent senders as evidence. One flag per crash and account (idempotent: a report
 * posted twice raises nothing new). A reviewer looks at the replay and the server log; no sanction follows
 * by itself. POST CRASH_INGEST_PATH, HMAC-signed like every game-server call.
 */

const MAX_BODY = 32_000;
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

export const crashReportSchema = z
  .object({
    server: z.string().max(64),
    at: z.number().int().positive(),
    kind: z.enum(["process", "tick"]),
    matchId: uuid.nullable(),
    error: z.string().max(200),
    senders: z
      .array(
        z
          .object({ userId: uuid, matchId: uuid, lastAt: z.number().int().positive(), msgs: z.number().int().min(1).max(10_000), type: z.string().max(40) })
          .strict(),
      )
      .min(1)
      .max(20),
  })
  .strict() satisfies z.ZodType<CrashReport>;

/** The flag of a crash (pure): the last sender before it, within CRASH_AFTER_MSG_MS; null when none qualifies. */
export function crashDraft(r: CrashReport, seasonId: string): FlagDraft | null {
  const within = r.senders.filter((s) => s.lastAt <= r.at && r.at - s.lastAt <= INTEGRITY.A10.CRASH_AFTER_MSG_MS).sort((a, b) => b.lastAt - a.lastAt);
  const last = within[0];
  if (!last) return null;
  return {
    detector: "crash_after_msg",
    subjectKind: "user",
    subjectId: `${last.userId.toLowerCase()}@crash:${r.at}`,
    side: "self",
    windowKey: weekKey(r.at),
    userIds: [last.userId],
    seasonId,
    evidence: {
      at: new Date(r.at).toISOString(),
      kind: r.kind,
      server: r.server,
      matchId: last.matchId,
      error: r.error,
      lastMessage: { type: last.type, msBeforeCrash: r.at - last.lastAt, msgs: last.msgs },
      others: within.slice(1).map((s) => ({ userId: s.userId, type: s.type, msBeforeCrash: r.at - s.lastAt })),
    },
  };
}

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** The route body (free of next/*: tests call it with the test DB and a test secret). */
export async function handleCrashReport(req: Request, db: Db, secret: string, seasonId: string, now: number = Date.now()): Promise<Response> {
  try {
    let text: string | null;
    try {
      text = await readCappedText(req, MAX_BODY);
    } catch {
      return json({ error: "body_aborted" }, 400);
    }
    if (text === null) return json({ error: "too_large" }, 413);
    const sig = checkGameServerSignature(secret, req.headers.get(HEADERS.GAME_SERVER_TS), req.headers.get(HEADERS.GAME_SERVER_SIG), text, now);
    if (sig !== "ok") return json({ error: sig }, 401);
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return json({ error: "bad_json" }, 400);
    }
    const parsed = crashReportSchema.safeParse(raw);
    if (!parsed.success) return json({ error: "bad_body" }, 400);
    const draft = crashDraft(parsed.data, seasonId);
    if (!draft) return json({ ok: true, flagged: false });
    const [f] = await raiseFlags(db, [draft], new Date(now));
    if (f?.created) console.warn(`[integrity] crash after a message: flag #${f.id} (${parsed.data.kind}, ${parsed.data.server})`);
    return json({ ok: true, flagged: true, flagId: f?.id ?? null });
  } catch (e) {
    console.error("[integrity/crash] failed", e);
    return json({ error: "internal" }, 500);
  }
}
