import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/db/client";
import { readJson } from "@/lib/lobby/route-helpers";
import { handleTelegramUpdate } from "@/lib/idos/spoils-social-db";
import { socialEnv } from "@/lib/idos/spoils-social";

export const dynamic = "force-dynamic";

function sameSecret(got: string | null, want: string): boolean {
  if (!got) return false;
  const a = Buffer.from(got);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * POST /api/social/telegram/webhook: the Telegram bot's updates (setWebhook with
 * secret_token = env TELEGRAM_WEBHOOK_SECRET; Telegram sends it in X-Telegram-Bot-Api-Secret-Token).
 * `/start <code>` in a private chat binds that Telegram user to the SPOILS account of the code
 * (social task social_tg_join). 404 while the bot or the secret is not configured, 401 on a wrong
 * secret, otherwise always 200 (Telegram retries anything else).
 */
export async function POST(req: Request) {
  const se = socialEnv();
  if (!se.tg || !se.webhookSecret) return NextResponse.json({ error: "not_found" }, { status: 404 });
  if (!sameSecret(req.headers.get("x-telegram-bot-api-secret-token"), se.webhookSecret)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  try {
    await handleTelegramUpdate(db, await readJson(req));
  } catch (e) {
    console.error("[social-tasks] telegram update failed", e);
  }
  return NextResponse.json({ ok: true });
}
