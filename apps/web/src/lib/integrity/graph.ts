import { sql } from "drizzle-orm";
import { INTEGRITY, isLinked, linkPair, linkWeight, type LinkSignal } from "@extract/shared";
import type { AccountLinkEvidence } from "../../db/schema";
import type { Db, Tx } from "../inventory/db";
import { handoffPairs, loadSessions } from "./detectors/handoff";
import { funderCrowds, sharedRoots } from "./roots";
import { CROWD_LIST, markCrowds, sharedMarks, type Crowd } from "./signals";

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
 * Evidence only grows (an entry per signal and address or source, with the time it was first seen; a
 * repeat with a new detail — a longer day count — replaces it): what once decided a link stays on record
 * even after the marks behind it expire. Crowds (INTEGRITY.CROWD): a source shared by more than
 * EDGE_MAX accounts gives no pairs; from REVIEW_FROM on it is an A-1 `link_crowd` flag (crowds.ts).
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
    with o as (
      select distinct p.visitor_id, p.actor_id from player_origin p join users u on u.id = p.actor_id
      where p.visitor_id is not null and not p.guest
    ), grp as (
      select visitor_id from o group by visitor_id having count(*) between 2 and ${INTEGRITY.CROWD.EDGE_MAX}
    )
    select x.actor_id::text as a, y.actor_id::text as b
    from o x join grp g on g.visitor_id = x.visitor_id join o y on y.visitor_id = x.visitor_id and y.actor_id > x.actor_id`);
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
 * The crowds of the night (INTEGRITY.CROWD): funders, device hashes and visitors shared by more than
 * REVIEW_FROM accounts — A-1 `link_crowd` flags (crowds.ts). Above EDGE_MAX they gave no pairs above.
 */
export async function collectCrowds(db: Db, now: Date = new Date()): Promise<Crowd[]> {
  const since = new Date(now.getTime() - INTEGRITY.MARKS.RETENTION_DAYS * DAY);
  const origins = await db.execute<{ v: string; n: number; users: string[] }>(sql`
    with o as (
      select distinct p.visitor_id, p.actor_id from player_origin p join users u on u.id = p.actor_id
      where p.visitor_id is not null and not p.guest
    )
    select visitor_id::text as v, count(*)::int as n, (array_agg(actor_id::text order by actor_id))[1:${CROWD_LIST}] as users
    from o group by visitor_id having count(*) > ${INTEGRITY.CROWD.REVIEW_FROM}`);
  return [
    ...(await funderCrowds(db)),
    ...(await markCrowds(db, "dev", INTEGRITY.DEV_H_MIN_DAYS, since)),
    ...(await markCrowds(db, "visitor", 1, since)),
    ...origins.rows.map((x) => ({ kind: "origin" as const, label: `origin#${x.v.replace(/-/g, "").slice(0, 8)}`, accounts: Number(x.n), userIds: x.users })),
  ];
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

/** Pairs written per statement (two statements a chunk: read with FOR UPDATE, then one upsert). */
const UPSERT_CHUNK = 1_000;

/** An evidence list without the times, to tell a real change from a refresh. */
const evidenceShape = (l: readonly AccountLinkEvidence[]): string =>
  JSON.stringify(l.map((e) => [e.signal, e.detail, e.source ?? null]));

/**
 * Merges evidence into account_links, set-based (a chunk of UPSERT_CHUNK pairs is one read FOR UPDATE and
 * one upsert, lower ids first): an entry per evidenceKey is kept once, the weight and `linked` are
 * recomputed from the whole evidence. A pair whose evidence did not change but for the time it was seen
 * again is not rewritten (most pairs, most nights).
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
  const keys = [...byPair.keys()].sort();
  for (let c = 0; c < keys.length; c += UPSERT_CHUNK) {
    const chunk = keys.slice(c, c + UPSERT_CHUNK).map((k) => k.split("|") as [string, string]);
    const prev = await q.execute<{ lo: string; hi: string; evidence: AccountLinkEvidence[]; linked: boolean }>(sql`
      select l.user_lo::text as lo, l.user_hi::text as hi, l.evidence, l.linked from account_links l
      join unnest(${`{${chunk.map((p) => p[0]).join(",")}}`}::uuid[], ${`{${chunk.map((p) => p[1]).join(",")}}`}::uuid[]) as k(lo, hi)
        on l.user_lo = k.lo and l.user_hi = k.hi
      order by l.user_lo, l.user_hi
      for update of l`);
    const old = new Map(prev.rows.map((r) => [`${r.lo}|${r.hi}`, r] as const));
    const rows: Array<{ lo: string; hi: string; weight: number; linked: boolean; evidence: AccountLinkEvidence[]; linked_at: string | null }> = [];
    for (const [lo, hi] of chunk) {
      const before = old.get(`${lo}|${hi}`);
      const merged = [...(before?.evidence ?? [])];
      const at = new Map(merged.map((x, k) => [evidenceKey(x), k] as const));
      for (const x of byPair.get(`${lo}|${hi}`)!) {
        const k = evidenceKey(x);
        const i = at.get(k);
        if (i === undefined) {
          at.set(k, merged.length);
          merged.push(x);
        } else if (merged[i]!.detail !== x.detail || merged[i]!.source !== x.source) merged[i] = x;
      }
      const isNow = isLinked(merged as Array<{ signal: LinkSignal }>);
      if (isNow) linked++;
      if (isNow && !before?.linked) newlyLinked.push([lo, hi]);
      if (before && before.linked === isNow && evidenceShape(before.evidence ?? []) === evidenceShape(merged)) continue;
      rows.push({ lo, hi, weight: linkWeight(merged as Array<{ signal: LinkSignal }>), linked: isNow, evidence: merged, linked_at: isNow ? now.toISOString() : null });
    }
    if (rows.length === 0) continue;
    await q.execute(sql`
      insert into account_links (user_lo, user_hi, weight, linked, evidence, first_at, linked_at, updated_at)
      select x.lo, x.hi, x.weight, x.linked, x.evidence, ${now}, x.linked_at, ${now}
      from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as x(lo uuid, hi uuid, weight smallint, linked boolean, evidence jsonb, linked_at timestamptz)
      on conflict (user_lo, user_hi) do update set
        weight = excluded.weight, linked = excluded.linked, evidence = excluded.evidence, updated_at = excluded.updated_at,
        linked_at = coalesce(account_links.linked_at, excluded.linked_at)`);
  }
  return { pairs: byPair.size, linked, newlyLinked };
}

/** Collect and merge every signal, and list the crowds (the integrity cron). */
export async function rebuildGraph(db: Db, now: Date = new Date()): Promise<LinkUpdate & { evidence: number; crowds: Crowd[] }> {
  const evidence = await collectEvidence(db, now);
  const r = await db.transaction((tx) => upsertLinks(tx, evidence, now));
  return { ...r, evidence: evidence.length, crowds: await collectCrowds(db, now) };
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
