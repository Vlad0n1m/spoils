import { sql } from "drizzle-orm";
import { INTEGRITY, isLinked, linkPair, linkWeight, type LinkSignal } from "@extract/shared";
import type { AccountLinkEvidence } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";
import { handoffPairs, loadSessions } from "./detectors/handoff";
import { sharedRoots } from "./roots";
import { sharedMarks } from "./signals";

/**
 * The account graph (GS §8.2): pairs of accounts and the DIRECT strong signals between them. Two
 * accounts are linked when their own signals weigh at least INTEGRITY.LINK_MIN_WEIGHT. A component is
 * never built: A–B and B–C link A to nobody but B (Z-7 and Z-9 work on pairs, season-rules.ts).
 *
 * Signals (weights INTEGRITY.SIGNAL_WEIGHT):
 *   wallet_root  the wallets' funding walks meet (roots.ts);
 *   pass_payer   a wallet linked to one account paid a SPOILS purchase of the other (pass, guild, shop);
 *   dev_h        the same device hash on ≥ DEV_H_MIN_DAYS days for each (session marks);
 *   handoff      they take turns on ≥ HANDOFF.MIN_DAYS days and are never on together (detectors/handoff.ts);
 *   visitor      the same visitor cookie (session marks, or the first-touch visitor of both origins);
 *   merge        the two ids of one merged player (lib/account/merge.ts).
 * Evidence only grows (an entry per signal and address or source, with its time; a repeat refreshes it):
 * what once decided a link stays on record even after the marks behind it expire.
 */

export interface PairEvidence {
  a: string;
  b: string;
  signal: LinkSignal;
  detail: string;
  source: string;
}

const DAY = 86_400_000;

/** Every pair signal the database shows now (since the marks' retention window). */
export async function collectEvidence(db: Db, now: Date = new Date()): Promise<PairEvidence[]> {
  const since = new Date(now.getTime() - INTEGRITY.MARKS.RETENTION_DAYS * DAY);
  const out: PairEvidence[] = [];
  for (const r of await sharedRoots(db)) out.push({ a: r.a, b: r.b, signal: "wallet_root", detail: r.detail, source: "wallet_roots" });
  const payers = await db.execute<{ a: string; b: string; detail: string }>(sql`
    select distinct i.user_id::text as a, u.id::text as b, i.reason || ':' || i.id::text as detail
    from spoils_payments p join spoils_intents i on i.id = p.intent_id join users u on u.wallet_pubkey = p.payer
    where p.payer is not null and u.id <> i.user_id`);
  for (const r of payers.rows) out.push({ a: r.a, b: r.b, signal: "pass_payer", detail: r.detail, source: "spoils_payments" });
  for (const r of await sharedMarks(db, "dev", INTEGRITY.DEV_H_MIN_DAYS, since)) {
    out.push({ a: r.a, b: r.b, signal: "dev_h", detail: `${r.days}d`, source: "session_marks" });
  }
  for (const r of await sharedMarks(db, "visitor", 1, since)) {
    out.push({ a: r.a, b: r.b, signal: "visitor", detail: `${r.days}d`, source: "session_marks" });
  }
  const origins = await db.execute<{ a: string; b: string }>(sql`
    select x.actor_id::text as a, y.actor_id::text as b
    from player_origin x join player_origin y on y.visitor_id = x.visitor_id and y.actor_id > x.actor_id
    join users ux on ux.id = x.actor_id join users uy on uy.id = y.actor_id
    where x.visitor_id is not null and not x.guest and not y.guest`);
  for (const r of origins.rows) out.push({ a: r.a, b: r.b, signal: "visitor", detail: "first visit", source: "player_origin" });
  for (const h of handoffPairs(await loadSessions(db, new Date(now.getTime() - INTEGRITY.HANDOFF.WINDOW_DAYS * DAY)))) {
    out.push({ a: h.a, b: h.b, signal: "handoff", detail: `${h.days}d`, source: "raid_entries" });
  }
  const merged = await db.execute<{ a: string; b: string }>(sql`
    select id::text as a, merged_into::text as b from users where merged_into is not null`);
  for (const r of merged.rows) out.push({ a: r.a, b: r.b, signal: "merge", detail: "merged", source: "users" });
  return out;
}

/**
 * One entry per (signal, address) for wallet roots and payers, per (signal, source) for the rest: a
 * repeat replaces the entry (a newer day count), it does not pile up.
 */
function evidenceKey(e: Pick<AccountLinkEvidence, "signal" | "detail" | "source">): string {
  return e.signal === "wallet_root" || e.signal === "pass_payer" ? `${e.signal}|${e.detail}` : `${e.signal}|${e.source}`;
}

export interface LinkUpdate {
  pairs: number;
  linked: number;
  /** Pairs that became linked in this run. */
  newlyLinked: Array<[string, string]>;
}

/**
 * Merges evidence into account_links (one statement per touched pair, lower id first): an entry per
 * evidenceKey is kept once, the weight and `linked` are recomputed from the whole evidence.
 */
export async function upsertLinks(q: Db | Tx, evidence: readonly PairEvidence[], now: Date = new Date()): Promise<LinkUpdate> {
  const byPair = new Map<string, AccountLinkEvidence[]>();
  for (const e of evidence) {
    if (e.a.toLowerCase() === e.b.toLowerCase()) continue;
    const [lo, hi] = linkPair(e.a, e.b);
    const key = `${lo}|${hi}`;
    let l = byPair.get(key);
    if (!l) byPair.set(key, (l = []));
    l.push({ signal: e.signal, detail: e.detail.slice(0, 120), at: now.getTime(), source: e.source });
  }
  let linked = 0;
  const newlyLinked: Array<[string, string]> = [];
  for (const [key, add] of byPair) {
    const [lo, hi] = key.split("|") as [string, string];
    const prev = await q.execute<{ evidence: AccountLinkEvidence[]; linked: boolean }>(sql`
      select evidence, linked from account_links where user_lo = ${lo}::uuid and user_hi = ${hi}::uuid for update`);
    const merged = [...(prev.rows[0]?.evidence ?? [])];
    const at = new Map(merged.map((x, k) => [evidenceKey(x), k] as const));
    for (const x of add) {
      const k = evidenceKey(x);
      const i = at.get(k);
      if (i === undefined) {
        at.set(k, merged.length);
        merged.push(x);
      } else merged[i] = x;
    }
    const weight = linkWeight(merged as Array<{ signal: LinkSignal }>);
    const isNow = isLinked(merged as Array<{ signal: LinkSignal }>);
    if (isNow) linked++;
    if (isNow && !prev.rows[0]?.linked) newlyLinked.push([lo, hi]);
    await q.execute(sql`
      insert into account_links (user_lo, user_hi, weight, linked, evidence, first_at, linked_at, updated_at)
      values (${lo}::uuid, ${hi}::uuid, ${weight}, ${isNow}, ${JSON.stringify(merged)}::jsonb, ${now}, ${isNow ? now : null}, ${now})
      on conflict (user_lo, user_hi) do update set
        weight = excluded.weight, linked = excluded.linked, evidence = excluded.evidence, updated_at = excluded.updated_at,
        linked_at = coalesce(account_links.linked_at, excluded.linked_at)`);
  }
  return { pairs: byPair.size, linked, newlyLinked };
}

/** Collect and merge every signal (the integrity cron). */
export async function rebuildGraph(db: Db, now: Date = new Date()): Promise<LinkUpdate & { evidence: number }> {
  const evidence = await collectEvidence(db, now);
  const r = await db.transaction((tx) => upsertLinks(tx, evidence, now));
  return { ...r, evidence: evidence.length };
}

export interface LinkedAccount {
  userId: string;
  weight: number;
  signals: LinkSignal[];
}

/** The accounts DIRECTLY linked to `userId` (never through a third one). */
export async function linkedAccounts(db: Pick<Db, "execute">, userId: string): Promise<LinkedAccount[]> {
  const r = await db.execute<{ other: string; weight: number; evidence: AccountLinkEvidence[] }>(sql`
    select case when user_lo = ${userId}::uuid then user_hi else user_lo end::text as other, weight, evidence
    from account_links where linked and (user_lo = ${userId}::uuid or user_hi = ${userId}::uuid)
    order by weight desc, other`);
  return r.rows.map((x) => ({
    userId: x.other,
    weight: Number(x.weight),
    signals: [...new Set((x.evidence ?? []).map((e) => e.signal as LinkSignal))].sort(),
  }));
}

/** Are these two accounts directly linked? */
export async function areLinked(db: Pick<Db, "execute">, a: string, b: string): Promise<boolean> {
  if (a.toLowerCase() === b.toLowerCase()) return false;
  const [lo, hi] = linkPair(a, b);
  const r = await db.execute(sql`select 1 from account_links where user_lo = ${lo}::uuid and user_hi = ${hi}::uuid and linked`);
  return r.rows.length > 0;
}

/** A merge (lib/account/merge.ts): the two ids stay a linked pair — the secondary remains a node (GS §5.7). */
export async function linkMergedPair(q: Db | Tx, primaryId: string, secondaryId: string, now: Date = new Date()): Promise<void> {
  await upsertLinks(q, [{ a: primaryId, b: secondaryId, signal: "merge", detail: "merged", source: "merge" }], now);
}
