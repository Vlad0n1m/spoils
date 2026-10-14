/**
 * Player-facing texts of the chat's error codes (docs/HEX_WORLD.md §11.3–§11.5), one place for the dock and
 * the guild chat wrapper. Rule numbers come from CHAT.
 */
import { NextResponse } from "next/server";
import { CHAT } from "@extract/shared";

export const CHAT_ERROR_TEXT: Readonly<Record<string, string>> = {
  unauthenticated: "Sign in first.",
  guest: CHAT.GUEST_LABEL,
  bad_body: "That request is malformed.",
  no_channel: "You can't write there.",
  chat_muted: "You're muted in chat.",
  chat_locked_new: CHAT.LOCKED_NEW_LABEL,
  chat_locked: "This channel is locked for now.",
  chat_empty: "Type a message first.",
  chat_link: "Links aren't allowed in Global.",
  chat_address: "Wallet addresses aren't allowed in Global.",
  chat_blocked: "That message breaks the chat rules.",
  chat_slow: "Slow down a little.",
  chat_repeat: "You just said that.",
  no_message: "That message is gone.",
  self: "That's you.",
  system: "System lines can't be reported.",
  already_reported: "Already reported.",
  report_limit: "Too many reports. Try again later.",
  bad_reason: "Pick a reason.",
  not_found: "No raider with that nickname.",
  no_sanction: "That restriction can't be found.",
  block_limit: "Your block list is full.",
  not_blocked: "Not blocked.",
  not_yours: "That isn't yours.",
  revoked: "That restriction is already lifted.",
  already_appealed: "You already appealed it.",
  too_late: "The appeal window is over.",
  bad_text: `Write your appeal (up to ${CHAT.APPEAL_MAX_CHARS} characters).`,
  not_chat: "Only chat restrictions are appealed here.",
  not_officer: "Only officers can delete others' messages.",
  rate_limited: "Too many requests. Wait a moment and try again.",
};

const STATUS: Readonly<Record<string, number>> = {
  unauthenticated: 401, guest: 403, bad_body: 400, no_channel: 403, chat_muted: 403, chat_locked_new: 403, chat_locked: 403,
  chat_empty: 400, chat_link: 400, chat_address: 400, chat_blocked: 400, chat_slow: 429, chat_repeat: 400,
  no_message: 404, self: 400, system: 400, already_reported: 409, report_limit: 429, bad_reason: 400,
  not_found: 404, no_sanction: 404, block_limit: 409, not_blocked: 404, not_yours: 403, revoked: 409, already_appealed: 409, too_late: 410,
  bad_text: 400, not_chat: 400, not_officer: 403, rate_limited: 429,
};

/** The JSON error of a chat route: `{ error, message, …extra }`, Retry-After for a 429 with retryAfterMs. */
export function chatError(code: string, extra: { retryAfterMs?: number; until?: number | null; sanctionId?: number } = {}): NextResponse {
  const headers: Record<string, string> = { "Cache-Control": "no-store" };
  const body: Record<string, unknown> = { error: code, message: CHAT_ERROR_TEXT[code] ?? "Something went wrong." };
  if (extra.retryAfterMs !== undefined) {
    const sec = Math.max(1, Math.ceil(extra.retryAfterMs / 1000));
    headers["Retry-After"] = String(sec);
    body.retryAfterSec = sec;
  }
  if (extra.until !== undefined) body.until = extra.until;
  if (extra.sanctionId !== undefined) body.sanctionId = extra.sanctionId;
  return NextResponse.json(body, { status: STATUS[code] ?? 400, headers });
}
