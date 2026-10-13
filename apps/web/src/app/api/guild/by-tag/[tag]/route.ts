import { NextResponse } from "next/server";
import { parseGuildTag } from "@extract/shared";
import { db } from "@/db/client";
import { publicGuild } from "@/lib/guild/guild";

export const dynamic = "force-dynamic";

/**
 * GET /api/guild/by-tag/<TAG> (GuildPublicDto): a live guild's public card (name, tag, members N/20,
 * description, join mode, leader) for the invite link page /g/<TAG>. Public, cached briefly.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ tag: string }> }) {
  const { tag: raw } = await ctx.params;
  const tag = parseGuildTag(decodeURIComponent(raw));
  const g = tag ? await publicGuild(db, tag) : null;
  if (!g) return NextResponse.json({ error: "not_found", message: "No guild with that tag." }, { status: 404, headers: { "Cache-Control": "no-store" } });
  return NextResponse.json(g, { headers: { "Cache-Control": "public, max-age=30" } });
}
