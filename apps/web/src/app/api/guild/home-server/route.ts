import { z } from "zod";
import { db } from "@/db/client";
import { apiError, caller, json, readJson, registeredOnly } from "@/lib/lobby/route-helpers";
import { worldNow } from "@/lib/world/clock";
import { setHomeServer } from "@/lib/world/home-server";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ serverId: z.string().regex(/^[a-z0-9]{1,16}$/) });

const TEXT: Record<string, string> = {
  not_leader: "Only the guild leader can change the home server.",
  no_server: "That server is not open.",
  too_soon: "The home server was changed recently.",
  frozen: "Home servers are frozen for the end of the season.",
  server_young: "That server is too new to be a home server.",
  server_quiet: "That server is too quiet to be a home server.",
  same: "That is already your home server.",
};

/** The guild leader sets the home server (GS §5.6). */
export async function POST(req: Request) {
  const c = await caller();
  const deny = registeredOnly(c);
  if (deny || c.kind !== "user") return deny!;
  const parsed = bodySchema.safeParse(await readJson(req));
  if (!parsed.success) return apiError(400, "bad_body", "Pick a server.");
  const r = await setHomeServer(db, c.userId, parsed.data.serverId, worldNow());
  if (!r.ok) return apiError(r.code === "not_leader" ? 403 : 409, r.code, TEXT[r.code]);
  return json(r);
}
