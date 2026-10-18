import { CHAT } from "@extract/shared";
import { db } from "@/db/client";
import { json } from "@/lib/lobby/route-helpers";
import { canRead, markRead } from "@/lib/chat/channels";
import { chatCaller, chatNow, hub, parseCursors } from "@/lib/chat/route";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/chat/poll?after=<ch>@<rev>,…&wait=<ms>&seen=<ch>@<id>,… (docs/HEX_WORLD.md §11.2): the account's
 * channels (Global, Guild, Party, Feed) above the client's cursors — at once when there is something, else
 * after up to `wait` ≤ CHAT.POLL.WAIT_MAX_MS. One waiting poll per account (`superseded`), over the process's
 * cap `retryInMs`. `seen` — the newest line id of each channel on screen, comma-separated (the dock's open tab and,
 * on PC, the Guild panel's channel; HW §11.7 `reading` in lib/chat/client.ts): moves the account's cursor of each
 * readable one (unread badges in /api/party). Guests read Global and the feed. Private, no-store.
 */
export async function GET(req: Request) {
  const c = await chatCaller({ registered: false });
  if ("res" in c) return c.res;
  const url = new URL(req.url);
  const h = hub();
  const after = parseCursors(url.searchParams.get("after"));
  const waitRaw = Number(url.searchParams.get("wait") ?? CHAT.POLL.WAIT_MAX_MS);
  const wait = Number.isFinite(waitRaw) ? Math.max(0, Math.min(CHAT.POLL.WAIT_MAX_MS, waitRaw)) : CHAT.POLL.WAIT_MAX_MS;
  if (!c.who.guest) {
    const seen = parseCursors(url.searchParams.get("seen"));
    if (seen.size > 0) {
      const ctx = await h.context(c.who);
      for (const [ch, id] of seen) if (canRead(ctx, ch) && id > 0) await markRead(db, c.who.userId, ch, id, chatNow());
    }
  }
  const r = await h.poll(c.who, after, wait, req.signal);
  return json(r);
}
