import { sql } from "drizzle-orm";
import { SEASON_RULES, sisterGuilds } from "@extract/shared";
import type { AccountLinkEvidence } from "../../db/schema";
import type { Db } from "../inventory/db";
import { seasonKey, type FlagDraft } from "./flags";
import { historyNote, historyState, membershipSpans, rosterOf } from "./membership";
import { DAY_MS, tableColumns, type Detector, type DetectorResult } from "./detectors/types";

/**
 * Z-9 sister guilds (GS §7.2, §8.1): the inputs of season-rules.ts sisterGuilds for every pair of guilds,
 * on the season's roster — from the roster lock (T−21) on, the T−21 roster (score holders at the lock,
 * M-8: later leavers in, later joiners out), before it the holders now (lib/integrity/membership.ts):
 *   handoffPairs       account pairs across the two guilds with a `handoff` edge (graph.ts);
 *   sharedWalletRoots  wallet funders the two guilds' accounts share (`wallet_root` edges, by address);
 *   mixedSquadShare    the larger of the two guilds' shares of season sessions played in one squad with
 *                      the other guild: squads are (match, party) of raid_entries.party_id — WP-8's
 *                      column (HW §15); until it exists the share is null (the rule runs on the other two).
 * The nightly detector raises a Z-9 `sister_guilds` flag per pair that meets sisterGuilds; at the review
 * WP-16 reads the CONFIRMED ones (confirmedSisterPairs) into sisterRemoved(board, pairs).
 */

export interface SisterPair {
  /** Guild ids, a < b. */
  a: string;
  b: string;
  tagA: string;
  tagB: string;
  handoffPairs: number;
  sharedWalletRoots: number;
  /** null until WP-8's raid_entries.party_id exists. */
  mixedSquadShare: number | null;
  /** Account pairs across the two guilds with any direct link. */
  linkedPairs: number;
  sister: boolean;
}

export interface SisterRun {
  pairs: SisterPair[];
  /** Which members: the T−21 roster (`t21`), the holders now (`holders`), or current members only (`current`, no history). */
  roster: "t21" | "holders" | "current";
  notes: string[];
}

const pk = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Every guild pair with a Z-9 input (or only the pairs of `guildId`). */
export async function sisterPairs(
  db: Pick<Db, "execute">,
  opts: { now: Date; rosterLockAt: number | null; guildId?: string | null },
): Promise<SisterRun> {
  const now = opts.now.getTime();
  const seasonFrom = new Date(now - SEASON_RULES.LENGTH_DAYS * DAY_MS);
  const history = await historyState(db);
  const notes: string[] = [];
  const hn = historyNote(history);
  if (hn) notes.push(hn);
  const spans = await membershipSpans(db, seasonFrom, history);
  const locked = opts.rosterLockAt !== null && now >= opts.rosterLockAt;
  const roster = rosterOf(spans, now, opts.rosterLockAt);
  const guildOf = new Map<string, Set<string>>();
  for (const [g, users] of roster) for (const u of users) (guildOf.get(u) ?? guildOf.set(u, new Set()).get(u)!).add(g);

  const acc = new Map<string, { handoff: number; roots: Set<string>; linked: number; share: number | null }>();
  const at = (g: string, h: string) => {
    const k = pk(g, h);
    let e = acc.get(k);
    if (!e) acc.set(k, (e = { handoff: 0, roots: new Set(), linked: 0, share: null }));
    return e;
  };
  const only = opts.guildId?.toLowerCase() ?? null;

  const links = await db.execute<{ lo: string; hi: string; linked: boolean; evidence: AccountLinkEvidence[] }>(sql`
    select user_lo::text as lo, user_hi::text as hi, linked, evidence from account_links
    where linked or evidence @> '[{"signal":"handoff"}]'::jsonb or evidence @> '[{"signal":"wallet_root"}]'::jsonb`);
  for (const l of links.rows) {
    const ga = guildOf.get(l.lo);
    const gb = guildOf.get(l.hi);
    if (!ga || !gb) continue;
    const ev = l.evidence ?? [];
    const handoff = ev.some((e) => e.signal === "handoff");
    const roots = ev.filter((e) => e.signal === "wallet_root").map((e) => e.detail);
    for (const g of ga)
      for (const h of gb) {
        if (g === h || (only && g !== only && h !== only)) continue;
        const e = at(g, h);
        if (l.linked) e.linked++;
        if (handoff) e.handoff++;
        for (const r of roots) e.roots.add(r);
      }
  }

  // Mixed squads: WP-8's raid_entries.party_id (squad = match + party), sessions of the season by their session guild (P-1).
  const squads = (await tableColumns(db, "raid_entries")).has("party_id");
  if (squads) {
    const r = await db.execute<{ g: string; h: string; n: number; total: number }>(sql`
      with s as (
        select match_id, party_id, guild_id from raid_entries
        where not guest and guild_id is not null and created_at >= ${seasonFrom}
      ), tot as (
        select guild_id, count(*)::int as n from s group by guild_id
      ), sq as (
        select distinct match_id, party_id, guild_id from s where party_id is not null
      )
      select s.guild_id::text as g, o.guild_id::text as h, count(*)::int as n, t.n as total
      from s join sq o on o.match_id = s.match_id and o.party_id = s.party_id and o.guild_id <> s.guild_id
      join tot t on t.guild_id = s.guild_id
      group by s.guild_id, o.guild_id, t.n`);
    const share = new Map<string, number>();
    for (const x of r.rows) {
      if (only && x.g !== only && x.h !== only) continue;
      const k = pk(x.g, x.h);
      share.set(k, Math.max(share.get(k) ?? 0, Number(x.n) / Math.max(1, Number(x.total))));
    }
    for (const [k, v] of share) {
      const [g, h] = k.split("|") as [string, string];
      at(g, h).share = v;
    }
    for (const e of acc.values()) e.share ??= 0;
  } else notes.push("raid_entries.party_id missing (WP-8): mixed squads not counted");

  const ids = [...new Set([...acc.keys()].flatMap((k) => k.split("|")))];
  const tags = new Map<string, string>();
  if (ids.length) {
    const t = await db.execute<{ id: string; tag: string }>(sql`select id::text as id, tag from guilds where id = any(${`{${ids.join(",")}}`}::uuid[])`);
    for (const x of t.rows) tags.set(x.id, x.tag);
  }
  const pairs: SisterPair[] = [...acc.entries()]
    .map(([k, e]) => {
      const [a, b] = k.split("|") as [string, string];
      return {
        a,
        b,
        tagA: tags.get(a) ?? "",
        tagB: tags.get(b) ?? "",
        handoffPairs: e.handoff,
        sharedWalletRoots: e.roots.size,
        mixedSquadShare: squads ? (e.share ?? 0) : null,
        linkedPairs: e.linked,
        sister: sisterGuilds({ mixedSquadShare: e.share ?? 0, handoffPairs: e.handoff, sharedWalletRoots: e.roots.size }),
      };
    })
    .sort((x, y) => Number(y.sister) - Number(x.sister) || y.linkedPairs - x.linkedPairs || (x.a + x.b < y.a + y.b ? -1 : 1));
  return { pairs, roster: history.state !== "ok" ? "current" : locked ? "t21" : "holders", notes };
}

/** Z-9 flags of the sister pairs (pure). */
export function sisterDrafts(run: SisterRun, seasonId: string): FlagDraft[] {
  return run.pairs
    .filter((p) => p.sister)
    .map((p) => ({
      detector: "sister_guilds" as const,
      subjectKind: "guild" as const,
      subjectId: `${p.a}:${p.b}`,
      side: "self" as const,
      windowKey: seasonKey(seasonId),
      userIds: [],
      guildId: p.a,
      seasonId,
      evidence: {
        guilds: [p.tagA, p.tagB],
        handoffPairs: p.handoffPairs,
        sharedWalletRoots: p.sharedWalletRoots,
        mixedSquadShare: p.mixedSquadShare,
        linkedPairs: p.linkedPairs,
        roster: run.roster,
      },
    }));
}

export const sisterGuildsDetector: Detector = {
  name: "sister_guilds",
  async run(ctx): Promise<DetectorResult> {
    const run = await sisterPairs(ctx.db, { now: ctx.now, rosterLockAt: ctx.rosterLockAt });
    const drafts = sisterDrafts(run, ctx.seasonId);
    if (run.notes.length === 0) return { drafts };
    return { drafts, status: run.notes.some((n) => n.includes("lacks")) ? "schema_mismatch" : "partial", note: run.notes.join("; ") };
  },
};

/**
 * The sister pairs confirmed at the review (Z-9 flags of the season an admin confirmed), as guild-id
 * pairs for season-rules.ts sisterRemoved(ranked, pairs) — WP-16's prize review.
 */
export async function confirmedSisterPairs(db: Pick<Db, "execute">, seasonId: string): Promise<Array<[string, string]>> {
  const r = await db.execute<{ s: string }>(sql`
    select subject_id as s from integrity_flags where rule = 'Z-9' and status = 'confirmed' and window_key = ${seasonKey(seasonId)}`);
  return r.rows.map((x) => x.s.split(":") as [string, string]).filter((p) => p.length === 2);
}
