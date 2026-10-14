/**
 * One "web process" of the chat load test (WP-14, docs/HEX_WORLD.md §11.2; driver: chat-poll.mjs): the real
 * chat hub of apps/web (lib/chat/poll.ts — ring, LISTEN bus, waiters, supersede) and the real send
 * (lib/chat/send.ts) behind a bare HTTP server on 127.0.0.1, without Next.js and without sessions: the
 * account is the `u` query parameter. Test only — it trusts its caller.
 *   GET  /poll?u=<id>&after=<ch>@<rev>,…&wait=<ms>   → PollResult (hub.poll)
 *   POST /send?u=<id>  { channel, text }               → { ok, id } | { error }
 *   GET  /stats                                         → { cpuMs, wallMs, waiting, rings }
 * Env: DATABASE_URL (a local test database: lib/inventory/test-db.ts picks it), PORT. Run from apps/web:
 *   DATABASE_URL=… PORT=4101 node --import tsx ../../scripts/load/chat-web.mts
 */
import http from "node:http";
import { loadChatContext } from "../../apps/web/src/lib/chat/channels.ts";
import { parseCursors } from "../../apps/web/src/lib/chat/lines.ts";
import { ChatHub } from "../../apps/web/src/lib/chat/poll.ts";
import { sendLine } from "../../apps/web/src/lib/chat/send.ts";
// The app's own drizzle and pg (resolved from apps/web), on a database whose name has "test" (it refuses others).
import { TEST_DATABASE_URL, openTestDb } from "../../apps/web/src/lib/inventory/test-db.ts";

const url = TEST_DATABASE_URL;
const port = Number(process.env.PORT ?? 4101);
const { db, pool } = openTestDb();
const hub = new ChatHub(db);
hub.start(url);

const nicks = new Map<string, string>();
async function nickOf(id: string): Promise<string> {
  const have = nicks.get(id);
  if (have) return have;
  const r = await pool.query<{ nickname: string }>("select nickname from users where id = $1", [id]);
  const n = r.rows[0]?.nickname ?? "x";
  nicks.set(id, n);
  return n;
}

const started = { cpu: process.cpuUsage(), wall: Date.now() };

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const reply = (status: number, body: unknown) => {
    if (res.writableEnded) return;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    if (u.pathname === "/stats") {
      const c = process.cpuUsage(started.cpu);
      return reply(200, { cpuMs: (c.user + c.system) / 1000, wallMs: Date.now() - started.wall, waiting: hub.waiting, rings: hub.rings.size, listening: hub.listening });
    }
    if (u.pathname === "/reset-stats") {
      started.cpu = process.cpuUsage();
      started.wall = Date.now();
      return reply(200, { ok: true });
    }
    const userId = (u.searchParams.get("u") ?? "").toLowerCase();
    if (!/^[0-9a-f-]{36}$/.test(userId)) return reply(400, { error: "u" });
    const who = { userId, nickname: await nickOf(userId), guest: false };
    if (u.pathname === "/poll") {
      const ctrl = new AbortController();
      res.on("close", () => ctrl.abort());
      const r = await hub.poll(who, parseCursors(u.searchParams.get("after")), Number(u.searchParams.get("wait") ?? 25_000), ctrl.signal);
      return reply(200, r);
    }
    if (u.pathname === "/send" && req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const b = JSON.parse(raw || "{}") as { channel?: string; text?: string };
      const now = Date.now();
      const ctx = await loadChatContext(db, who, now);
      const r = await sendLine(db, ctx, b.channel ?? "", b.text, await hub.settings(b.channel ?? ""), now);
      return r.ok ? reply(200, { ok: true, id: r.line.id }) : reply(r.status, { error: r.error });
    }
    return reply(404, { error: "not_found" });
  } catch (e) {
    console.error("[chat-web]", e);
    reply(500, { error: "internal" });
  }
});
server.keepAliveTimeout = 60_000;
server.headersTimeout = 65_000;
server.listen(port, "127.0.0.1", () => console.log(`[chat-web] listening on 127.0.0.1:${port} pid ${process.pid}`));

const stop = async () => {
  server.close();
  await hub.stop();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
