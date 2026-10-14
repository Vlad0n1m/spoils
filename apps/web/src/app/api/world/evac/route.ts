import { z } from "zod";
import type { EvacUseRequest } from "@extract/shared";
import { db } from "@/db/client";
import { readSignedJson } from "@/lib/game-server-hmac";
import { worldNow } from "@/lib/world/clock";
import { useEvac } from "@/lib/world/evac";

export const dynamic = "force-dynamic";

const bodySchema = z
  .object({ matchId: z.string().uuid(), entryId: z.string().uuid(), userId: z.string().uuid(), useId: z.string().uuid() })
  .strict() satisfies z.ZodType<EvacUseRequest>;

/**
 * Host → web, HMAC-signed (HW §8.1): a paid T2 extract starts — one of EVAC.PAID_PER_CYCLE of the tile
 * cycle, counted under the room's row lock. `used_up`: the 5th concurrent channel is refused. `useId`
 * names the channel start: the host's retries of a lost answer count once.
 */
export async function POST(req: Request) {
  const signed = await readSignedJson(req);
  if (!signed.ok) return signed.res;
  const parsed = bodySchema.safeParse(signed.json);
  if (!parsed.success) return Response.json({ error: "bad_body", details: parsed.error.flatten() }, { status: 400 });
  try {
    return Response.json(await useEvac(db, parsed.data, worldNow()));
  } catch (e) {
    console.error("[world/evac] failed", e);
    return Response.json({ error: "internal" }, { status: 500 });
  }
}
