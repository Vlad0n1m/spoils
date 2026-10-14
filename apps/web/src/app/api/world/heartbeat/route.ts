import { z } from "zod";
import type { HostHeartbeat } from "@extract/shared";
import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { worldNow } from "@/lib/world/clock";
import { recordHeartbeat } from "@/lib/world/heartbeat";

export const dynamic = "force-dynamic";

const n = (max: number) => z.number().finite().min(0).max(max);
const roomSchema = z.object({
  matchId: z.string().uuid(),
  tileKey: z.string().regex(/^-?\d{1,2},-?\d{1,2}$/),
  tileCycle: z.number().int().min(0).max(0x7fffffff),
  seatHolders: n(9999),
  humans: n(9999),
  bodies: n(9999),
  runtimesLeft: n(99_999),
  stepP99: n(1_000_000),
  bySide: z.record(z.string().max(64), n(9999)),
  active: n(9999),
  asleep: z.boolean(),
  evacLeft: n(99),
});
const heartbeatSchema = z
  .object({
    serverId: z.string().min(1).max(64),
    instanceId: z.string().min(1).max(64),
    worldId: z.string().regex(/^[a-z0-9]{1,16}$/),
    at: z.number().finite().min(0),
    rooms: z.array(roomSchema.strict()).max(64),
  })
  .strict() satisfies z.ZodType<HostHeartbeat>;

/**
 * Host → web, HMAC-signed (HW §5.4): every SERVER.HEARTBEAT_MS one row per room into the unlogged
 * room_heartbeats (seats, humans, bodies, runtimes left, tick p99, seats by side, active sessions, asleep,
 * paid extracts left). raids is never touched.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = heartbeatSchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    return Response.json(await recordHeartbeat(db, parsed.data, worldNow()));
  } catch (e) {
    console.error("[world/heartbeat] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
