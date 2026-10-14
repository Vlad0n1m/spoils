/**
 * Legacy postMessage protocol of the old iframe bridge (the site framed by an iDos shell). The iframe
 * page side is gone: the iDos client (deploy/idos-shell) now bundles the lobby itself and posts the
 * session to /api/idos/session directly. Kept for the message parser's tests and nicknameBase, which
 * that route uses.
 *
 *   page → shell  { type: "spoils:idos:hello", v: 1 }
 *   shell → page  { type: "spoils:idos:session", v: 1, titleId, userId, ticket, nickname? }
 */
import { nameAllowed } from "../chat/filter";

export const BRIDGE_VERSION = 1;
export const MSG_HELLO = "spoils:idos:hello";
export const MSG_SESSION = "spoils:idos:session";

export interface ShellSessionMessage {
  titleId: string;
  userId: string;
  ticket: string;
  nickname?: string;
}

/** The session message, or null for anything else (other messages, wrong version, wrong types). */
export function parseShellMessage(data: unknown): ShellSessionMessage | null {
  if (!data || typeof data !== "object") return null;
  const m = data as Record<string, unknown>;
  if (m.type !== MSG_SESSION || m.v !== BRIDGE_VERSION) return null;
  const { titleId, userId, ticket, nickname } = m;
  if (typeof titleId !== "string" || typeof userId !== "string" || typeof ticket !== "string") return null;
  if (!titleId || !userId || !ticket) return null;
  const out: ShellSessionMessage = { titleId, userId, ticket };
  if (typeof nickname === "string" && nickname.length > 0) out.nickname = nickname.slice(0, 64);
  return out;
}

/**
 * Our nickname rules (2–16 of [a-zA-Z0-9_]) applied to an iDos username: other characters dropped,
 * cut to 12 so a numeric suffix still fits; too short, or refused by the chat's nickname filter
 * (WP-14 name_filtered: profanity, reserved roots like admin / staff) → "raider".
 */
export function nicknameBase(raw: string | undefined): string {
  const clean = (raw ?? "").replace(/[^a-zA-Z0-9_]/g, "").slice(0, 12);
  return clean.length >= 2 && nameAllowed(clean) ? clean : "raider";
}
