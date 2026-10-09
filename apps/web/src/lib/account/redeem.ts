import type { Db } from "../inventory/db";
import { consumeLinkCode, findLinkCode } from "./link";
import { MergeRefused, REFUSAL_MESSAGES, executeMergeTx, previewMerge, type AccountSummary, type MergeRefusal } from "./merge";
import { noteMergedAccount, resolveAccount } from "./merged";

/**
 * What entering a link code does (POST /api/account/link), without the HTTP / session parts:
 *  - a guest or signed-out caller signs in as the code's account (the end of its merge chain);
 *  - a registered caller of another account gets a merge preview, and with `confirm` the merge.
 * `session` in the result is the account the caller's session must switch to.
 */

export type RedeemCaller = { kind: "anon" } | { kind: "guest" } | { kind: "user"; userId: string };

export type RedeemResult =
  | { status: "signed_in"; session: { userId: string; nickname: string } }
  | { status: "preview"; primary: AccountSummary; secondary: AccountSummary; callerIs: "primary" | "secondary" }
  | { status: "merged"; session: { userId: string; nickname: string }; secondaryId: string }
  | { status: "error"; http: 400 | 404 | 409; error: "invalid_code" | "same_account" | MergeRefusal; message: string };

const INVALID = { status: "error", http: 404, error: "invalid_code", message: "This code is wrong, expired or already used." } as const;

class CodeGone extends Error {}

export async function redeemLinkCode(db: Db, who: RedeemCaller, code: unknown, confirm: boolean, now = new Date()): Promise<RedeemResult> {
  const found = await findLinkCode(db, code, now);
  if (!found) return INVALID;

  if (who.kind !== "user") {
    return db.transaction(async (tx) => {
      if (!(await consumeLinkCode(tx, found.codeHash, now))) return INVALID;
      const target = await resolveAccount(tx, found.userId);
      if (!target) return INVALID;
      return { status: "signed_in", session: { userId: target.id, nickname: target.nickname } } as const;
    });
  }

  if (who.userId === found.userId) {
    return { status: "error", http: 400, error: "same_account", message: "This code belongs to the account you are signed in to." };
  }

  if (!confirm) {
    const p = await previewMerge(db, who.userId, found.userId, now);
    if (!p.ok) {
      if (p.error === "not_found") return INVALID;
      if (p.error === "same_account") return { status: "error", http: 400, error: "same_account", message: "This code belongs to the account you are signed in to." };
      return { status: "error", http: 409, error: p.error, message: REFUSAL_MESSAGES[p.error] };
    }
    return { status: "preview", primary: p.primary, secondary: p.secondary, callerIs: p.callerIs };
  }

  try {
    const r = await db.transaction(async (tx) => {
      if (!(await consumeLinkCode(tx, found.codeHash, now))) throw new CodeGone();
      return executeMergeTx(tx, who.userId, found.userId, now);
    });
    noteMergedAccount(r.secondaryId);
    return { status: "merged", session: { userId: r.primaryId, nickname: r.nickname }, secondaryId: r.secondaryId };
  } catch (e) {
    if (e instanceof CodeGone) return INVALID;
    if (e instanceof MergeRefused) return { status: "error", http: 409, error: e.code, message: REFUSAL_MESSAGES[e.code] };
    throw e;
  }
}
