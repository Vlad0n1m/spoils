import { adminJson } from "../admin/guard";
import type { AdminUser } from "../admin/types";
import { isIntegrityWriter } from "./audit";

/**
 * Integrity writes in /api/admin/integrity/** (GS §8.6): admins read, only INTEGRITY_WRITERS write.
 * null when `admin` may write, else the 403 answer.
 */
export function writerOnly(admin: AdminUser): Response | null {
  return isIntegrityWriter(admin) ? null : adminJson({ error: "read_only", message: "Запись только с аккаунтов INTEGRITY_WRITERS (GS §8.6)." }, 403);
}

export async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const b = (await req.json()) as unknown;
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** A note from a body (trimmed, ≤ 500 chars) or null. */
export function noteOf(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 500) : null;
}
