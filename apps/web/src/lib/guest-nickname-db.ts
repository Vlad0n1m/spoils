import { sql } from "drizzle-orm";
import { db } from "@/db/client";
import { generateGuestNickname } from "./guest-nickname";

/**
 * A guest never wears a registered player's name (any case): it reaches the map, the kill feed and
 * dog tags through the signed ticket (security audit).
 */
export async function nicknameRegistered(nickname: string): Promise<boolean> {
  const taken = await db.execute(sql`select 1 from users where lower(nickname) = lower(${nickname}) limit 1`);
  return taken.rows.length > 0;
}

/** A generated guest nickname no registered player has (null after 5 unlucky draws). */
export async function freeGuestNickname(): Promise<string | null> {
  for (let i = 0; i < 5; i++) {
    const nick = generateGuestNickname();
    if (!(await nicknameRegistered(nick))) return nick;
  }
  return null;
}
