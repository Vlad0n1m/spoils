/**
 * The two iDos calls that pay SPOILS for a daily task (knowledge/iDos/Раздача SPOILS из reward
 * pool.md, verified on 8YECHSD4-DEV 09.10), made by our server with the player's own session ticket,
 * like the SPOILS shop (store-pay.ts):
 *
 * 1. executeAward → POST {base}/api/v2/{TitleID}/Client/CloudCode/Execute/{UserID}
 *    body {UserID, ClientSessionTicket, FunctionName:"spoilsAward", FunctionParameter:{k, grantId, metric, value}}.
 *    The handler checks the shared key `k` (env IDOS_CC_AWARD_KEY), dedups by grantId, applies its
 *    per-player daily cap and calls server.AddQuestProgress(metric, value) for the calling player.
 *    Answer: `Data.FunctionResult` ({duplicate:true} for a repeat, {reason:"daily_cap"} over the cap);
 *    a script exception (a wrong key → "forbidden") comes back in `Data.Error`.
 * 2. claimReward → POST …/Client/Quest/ClaimQuestReward/{UserID} with {QuestID, CycleID:"daily"}.
 *    `Data.Resources.Grant.Standard.Entries` says what was paid: Main (the token, from the reward pool)
 *    or Main_IOU (an IOU while the pool is empty; repaid from the pool on withdrawal).
 *
 * An expired ticket answers 401 "Session expired" (invalid_session): the grant stays where it was and
 * goes out with the next live ticket.
 */
import {
  SPOILS_AWARD_FUNCTION,
  SPOILS_CURRENCY,
  SPOILS_IOU_CURRENCY,
  SPOILS_QUEST_CYCLE,
} from "./spoils-rules";
import { callIdos, type IdosCallOptions, type IdosCallResult, type IdosPlayer } from "./store-pay";

export interface AwardArgs {
  grantId: string;
  metric: string;
  value: number;
}

export interface SpoilsCallOptions extends IdosCallOptions {
  /** The handler's shared key; default env IDOS_CC_AWARD_KEY. */
  awardKey?: string | null;
}

export type ExecuteResult =
  /** Progress added: the quest of `metric` is done and can be claimed. */
  | { kind: "awarded" }
  /** The script saw this grantId before: progress was already added, claim it. */
  | { kind: "duplicate" }
  /** The script's per-player daily cap: try again on the next iDos day. */
  | { kind: "daily_cap" }
  /** The script threw or refused (Data.Error, an unknown `reason`, iDos Success:false). */
  | { kind: "script_error"; error: string }
  | { kind: "invalid_session" }
  | { kind: "unavailable" }
  /** No IDOS_CC_AWARD_KEY, or the stored iDos account key is malformed: nothing was sent. */
  | { kind: "not_configured" };

export type ClaimResult =
  | { kind: "claimed"; amount: number }
  | { kind: "iou"; amount: number }
  /** iDos says the reward was already claimed (an earlier claim whose answer we lost). */
  | { kind: "already_claimed" }
  /** The quest is not complete yet (progress not applied), or the answer paid neither Main nor the IOU. */
  | { kind: "not_ready"; error: string }
  | { kind: "refused"; error: string }
  | { kind: "invalid_session" }
  | { kind: "unavailable" }
  | { kind: "not_configured" };

function errText(e: unknown): string {
  if (typeof e === "string") return e.slice(0, 300);
  try {
    return JSON.stringify(e).slice(0, 300);
  } catch {
    return "error";
  }
}

/** The ExecuteResult of a CloudCode/Execute answer (exported for tests). */
export function parseExecute(r: IdosCallResult): ExecuteResult {
  if (r.kind === "invalid_session" || r.kind === "unavailable") return { kind: r.kind };
  if (r.kind === "refused") return { kind: "script_error", error: r.error };
  const d = (r.data ?? {}) as { FunctionResult?: unknown; Error?: unknown };
  if (d.Error !== undefined && d.Error !== null && d.Error !== "") return { kind: "script_error", error: errText(d.Error) };
  const fr = d.FunctionResult as { duplicate?: unknown; reason?: unknown } | null | undefined;
  if (fr && typeof fr === "object") {
    if (fr.duplicate === true) return { kind: "duplicate" };
    if (fr.reason === "daily_cap") return { kind: "daily_cap" };
    if (fr.reason !== undefined && fr.reason !== null) return { kind: "script_error", error: `reason: ${errText(fr.reason)}` };
  }
  return { kind: "awarded" };
}

/** Σ amounts of Main and Main_IOU in `Resources.Grant.Standard.Entries` (exported for tests). */
export function grantedSpoils(data: unknown): { main: number; iou: number } {
  const d = data as { Resources?: unknown } | null;
  const res = (d && typeof d === "object" && "Resources" in d ? d.Resources : data) as
    | { Grant?: { Standard?: { Entries?: unknown } } }
    | null
    | undefined;
  const entries = res?.Grant?.Standard?.Entries;
  const out = { main: 0, iou: 0 };
  if (!Array.isArray(entries)) return out;
  for (const e of entries) {
    const x = e as { CurrencyID?: unknown; Amount?: unknown };
    const n = Number(x?.Amount);
    if (!Number.isFinite(n) || n <= 0) continue;
    if (x.CurrencyID === SPOILS_CURRENCY) out.main += n;
    else if (x.CurrencyID === SPOILS_IOU_CURRENCY) out.iou += n;
  }
  return out;
}

/** The ClaimResult of a Quest/ClaimQuestReward answer (exported for tests). */
export function parseClaim(r: IdosCallResult): ClaimResult {
  if (r.kind === "invalid_session" || r.kind === "unavailable") return { kind: r.kind };
  if (r.kind === "refused") {
    if (/already/i.test(r.error)) return { kind: "already_claimed" };
    if (/not\s+(yet\s+)?(complete|finished|done)|incomplete|progress/i.test(r.error)) return { kind: "not_ready", error: r.error };
    return { kind: "refused", error: r.error };
  }
  const g = grantedSpoils(r.data);
  if (g.iou > 0) return { kind: "iou", amount: g.main + g.iou };
  if (g.main > 0) return { kind: "claimed", amount: g.main };
  return { kind: "not_ready", error: "the claim paid neither Main nor Main_IOU" };
}

/** `{TitleID}/{UserID}` (users.idos_user_id, like shop.ts parseIdosAccountKey; kept local so raids.ts does not import the shop). */
function playerOf(ticket: string, idosAccount: string): IdosPlayer | null {
  const i = idosAccount.indexOf("/");
  if (i <= 0 || i === idosAccount.length - 1) return null;
  return { titleId: idosAccount.slice(0, i), userId: idosAccount.slice(i + 1), ticket };
}

/**
 * Runs `spoilsAward` for the player of `idosAccount` (users.idos_user_id, `{TitleID}/{UserID}`) with
 * their live `ticket`.
 */
export async function executeAward(ticket: string, idosAccount: string, args: AwardArgs, opts: SpoilsCallOptions = {}): Promise<ExecuteResult> {
  const key = opts.awardKey !== undefined ? opts.awardKey : process.env.IDOS_CC_AWARD_KEY?.trim() || null;
  const p = playerOf(ticket, idosAccount);
  if (!key || !p) return { kind: "not_configured" };
  const r = await callIdos(
    p,
    "CloudCode/Execute",
    { FunctionName: SPOILS_AWARD_FUNCTION, FunctionParameter: { k: key, grantId: args.grantId, metric: args.metric, value: args.value } },
    opts,
  );
  return parseExecute(r);
}

/**
 * Claims the quest `questId` for the player of `idosAccount`: a daily quest (CycleID "daily") by
 * default, a permanent one (social tasks, no CycleID) with `permanent`.
 */
export async function claimReward(
  ticket: string,
  idosAccount: string,
  questId: string,
  opts: IdosCallOptions & { permanent?: boolean } = {},
): Promise<ClaimResult> {
  const p = playerOf(ticket, idosAccount);
  if (!p) return { kind: "not_configured" };
  const body = opts.permanent ? { QuestID: questId } : { QuestID: questId, CycleID: SPOILS_QUEST_CYCLE };
  return parseClaim(await callIdos(p, "Quest/ClaimQuestReward", body, opts));
}
