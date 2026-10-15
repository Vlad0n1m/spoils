/**
 * Text of the season board (GS §6.1, §6.5, §6.8; WP-15): one place for the labels the lobby's Leaderboards · Guilds,
 * Guild · Contribution and /season print. `bySource` and `notCounted` of the board DTO are open maps (GS §6.8): a key
 * this client does not know yet still gets a line (its own name), so a new source or reason never breaks the board.
 * Numbers of the rules come from the rules book's builders (zeroReasonLabel, leftMembersPointsLabel, …), never typed
 * here (ui-numbers.test.ts).
 */
import { RESOURCE_NAME, TILE_TIERS, leftMembersPointsLabel, tierName, zeroReasonLabel, ZERO_REASON_LABEL, type PointSource, type TileTier } from "@extract/shared";
import type { BoardDto, BoardMeDto, BoardRowDto, BoardStateDto, MyPointRowDto } from "@/lib/season/types";

/** Point sources (GS §2.1) as the board names them. */
export const SOURCE_LABEL: Readonly<Record<PointSource, string>> = {
  extract: "Extracts",
  boss: "Bosses",
  pvp: "PvP",
  verified_daily: "Verified daily",
  donate: "Donations",
  trophy: "Trophies",
};

/** "verified_daily" → "Verified daily"; a source this client does not know keeps its own name. */
export function sourceLabel(key: string): string {
  if (Object.prototype.hasOwnProperty.call(SOURCE_LABEL, key)) return SOURCE_LABEL[key as PointSource];
  const t = key.replace(/_/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : "Other";
}

/** Not-counted keys of the board that are not zero_reason codes (board.ts). */
const OWN_KEYS: Readonly<Record<string, string>> = {
  held: "Under review",
  joined_after_lock: "Joined after the roster lock",
  knee: "Above the weekly knee",
  best_weeks: "Outside the best weeks",
};

/**
 * One `Not counted` line (GS §6.1): a zero_reason code → its label (ZERO_REASON_LABEL); `rule:<N>` (a compensating row)
 * → `Removed: rule N`; `left` → leftMembersPointsLabel (M-4: members who left before the roster lock); `held`,
 * `joined_after_lock`, `knee`, `best_weeks` → their own words; any other key → `Not counted: <key>`.
 */
export function notCountedLabel(key: string, points: number): string {
  if (key.startsWith("rule:")) return `Removed: rule ${key.slice("rule:".length) || "?"}`;
  if (key === "left") return leftMembersPointsLabel(points);
  if (Object.prototype.hasOwnProperty.call(OWN_KEYS, key)) return OWN_KEYS[key]!;
  if (Object.prototype.hasOwnProperty.call(ZERO_REASON_LABEL, key)) return zeroReasonLabel(key);
  return `Not counted: ${key.replace(/_/g, " ")}`;
}

/** The `Not counted` block of a row: positive amounts, biggest first; `left` carries its amount in its own label. */
export function notCountedLines(map: Readonly<Record<string, number>> | null | undefined): Array<{ key: string; label: string; points: number; inLabel: boolean }> {
  const out: Array<{ key: string; label: string; points: number; inLabel: boolean }> = [];
  for (const [key, v] of Object.entries(map ?? {})) {
    const points = Math.round(Number(v));
    if (!Number.isFinite(points) || points <= 0) continue;
    out.push({ key, label: notCountedLabel(key, points), points, inLabel: key === "left" });
  }
  return out.sort((a, b) => b.points - a.points || a.key.localeCompare(b.key));
}

/** The `bySource` block of a row: counted points by source, biggest first (zero and negative skipped). */
export function sourceLines(map: Readonly<Record<string, number>> | null | undefined): Array<{ key: string; label: string; points: number }> {
  const out: Array<{ key: string; label: string; points: number }> = [];
  for (const [key, v] of Object.entries(map ?? {})) {
    const points = Math.round(Number(v));
    if (!Number.isFinite(points) || points <= 0) continue;
    out.push({ key, label: sourceLabel(key), points });
  }
  return out.sort((a, b) => b.points - a.points || a.key.localeCompare(b.key));
}

/** The trend arrow against yesterday's snapshot (GS §6.1): +3 → "▲3", −2 → "▼2", 0 or none → "". */
export function trendLabel(trend: number | null | undefined): string {
  if (trend === null || trend === undefined || !Number.isFinite(trend) || trend === 0) return "";
  return trend > 0 ? `▲${Math.round(trend)}` : `▼${Math.round(-trend)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
/** "Oct 23, 00:00 UTC" — a deadline as the season texts write it (no locale lookup). */
export function utcDeadline(at: number): string {
  const d = new Date(at);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${hh}:${mm} UTC`;
}

/**
 * The board's season state line (GS §6.5): `live` — none; `closing` — `Final donations until …` (the end of the
 * donation window, `donateUntil`); `review` — `Final standings under review`; `provisional` — the table is published
 * and the guild leaders may appeal; `final` — the standings are frozen.
 */
export function stateBanner(state: BoardStateDto, donateUntil: number | null): string | null {
  switch (state) {
    case "live":
      return null;
    case "closing":
      return donateUntil !== null ? `Final donations until ${utcDeadline(donateUntil)}` : "Final donations are open";
    case "review":
      return "Final standings under review";
    case "provisional":
      return "Provisional standings — guild leaders can appeal";
    case "final":
      return "Final standings — prizes are being paid";
  }
  return null;
}

/** "Ends in 45d 12h" / "Ends in 3h 05m" / "Ended" for the board header (GS §6.1). */
export function endsInLabel(endsAt: number | null, now: number): string | null {
  if (endsAt === null) return null;
  const left = endsAt - now;
  if (left <= 0) return "Ended";
  const h = Math.floor(left / 3_600_000);
  const d = Math.floor(h / 24);
  if (d > 0) return `ends in ${d}d ${h % 24}h`;
  const m = Math.floor((left % 3_600_000) / 60_000);
  return `ends in ${h}h ${String(m).padStart(2, "0")}m`;
}

/**
 * The one line under the prize checklist (GS §6.3): what is still missing for the prize, or what the player holds.
 * The wallet (Z-6) only decides the SPOILS share — without it the NFT stays (GS §7.1).
 */
export function prizeMissingLine(i: { eligible: boolean; spoils: boolean; checks: ReadonlyArray<{ key: string; ok: boolean }>; labels: readonly string[] }): string | null {
  if (i.checks.length === 0) return null;
  if (i.eligible && i.spoils) return "You hold the prize right: if your guild places, you get its NFT and a share of the prize.";
  if (i.eligible) return "You hold the prize right: the NFT is yours if your guild places — link a payout wallet for the SPOILS share.";
  const missing = i.checks
    .map((c, k) => ({ c, label: (i.labels[k] ?? "").replace(/^✗\s*/, "") }))
    .filter((x) => !x.c.ok && x.c.key !== "wallet" && x.label)
    .map((x) => x.label);
  return missing.length > 0 ? `Missing for the prize: ${missing.join(" · ")}` : null;
}

/** A journal row's reason (GS §6.3, §9.5): the zero reason label, `Removed: rule N` of a compensation, `Under review`. */
export function journalReason(r: { reasonLabel: string | null; rule: string | null; held: boolean; points: number }): string | null {
  if (r.held) return "Under review";
  if (r.rule && r.points <= 0) return `Removed: rule ${r.rule}`;
  return r.reasonLabel;
}

/** The first block of an id (a uuid's first eight characters) — enough to find the row in the journal. */
const shortId = (id: string) => id.slice(0, 8);

/**
 * A journal row's reference as GS §9.5 names it: `entry 1a2b3c4d` (the raid entry of an extract or a boss row),
 * `kill 5e6f7a8b` (a PvP kill), `donation 812 · event 9c0d1e2f`, `day 2026-10-15` (the verified bonus); an unknown
 * shape keeps its first characters.
 */
export function journalRefLabel(source: string, ref: string, eventId: string | null = null): string {
  const parts = ref.split(":");
  switch (source) {
    case "extract":
    case "boss":
      return `entry ${shortId(ref)}`;
    case "pvp":
      return parts[0] === "kill" && parts[1] ? `kill ${shortId(parts[1])}` : `kill ${shortId(ref)}`;
    case "donate":
    case "trophy": {
      const ev = eventId ?? parts[1] ?? null;
      return ev ? `donation ${parts[0]} · event ${shortId(ev)}` : `donation ${parts[0]}`;
    }
    case "verified_daily": {
      const d = parts.find((x) => /^\d{4}-\d{2}-\d{2}$/.test(x));
      return d ? `day ${d}` : shortId(ref);
    }
  }
  return ref.length > 12 ? `${ref.slice(0, 12)}…` : ref;
}

/**
 * What a journal row comes from (GS §9.5), as short parts the Contribution tab joins with « · »: the tile tier and
 * the leg (`T3`, `Leg 2`), the PvP victim's guild (`vs [DUST]`), a donation's units × weight (`20 Oil × w 1`) and the
 * reference (journalRefLabel). Empty parts are left out.
 */
export function journalDetail(r: Pick<MyPointRowDto, "source" | "tier" | "leg" | "ref" | "victimTag" | "donate">): string[] {
  const out: string[] = [];
  if (r.tier !== null && (TILE_TIERS as readonly number[]).includes(r.tier)) out.push(tierName(r.tier as TileTier));
  if (r.leg !== null && r.leg > 0) out.push(`Leg ${r.leg}`);
  if (r.victimTag) out.push(`vs [${r.victimTag}]`);
  if (r.donate) {
    const name = Object.prototype.hasOwnProperty.call(RESOURCE_NAME, r.donate.resource) ? RESOURCE_NAME[r.donate.resource as keyof typeof RESOURCE_NAME] : r.donate.resource;
    out.push(`${r.donate.units.toLocaleString("en-US")} ${name} × w ${r.donate.w}`);
  }
  if (r.ref) out.push(journalRefLabel(r.source, r.ref, r.donate?.eventId ?? null));
  return out;
}

/** The guild board's tabs (guild-board.tsx). */
export type BoardTab = "season" | "week" | "last";

/**
 * The caller's guild row of a board tab (GS §6.1: the own row at the bottom of every tab): board/me's season row, or
 * its week rows (`?weeks=1`) on `This week` / `Last week`; null without one (not asked yet, nothing on that board).
 */
export function ownRowOf(me: BoardMeDto["guild"] | null | undefined, tab: BoardTab): BoardRowDto | null {
  if (!me) return null;
  if (tab === "season") return me.row;
  return (tab === "week" ? me.weekRows?.current : me.weekRows?.prev) ?? null;
}

/**
 * The board header's week bits (GS §2.8, §6.1): `Week N` on a week tab and, until that week is closed (the digest row
 * of cron season-week-close), the line that its PvP is still provisional — `this week` on `This week`, `last week` on
 * `Last week` (between the week's end and its close). None on the season tab, nor on `Last week` in the season's first
 * week (weekNo 0: there is no last week).
 */
export function weekHeaderBits(data: Pick<BoardDto, "scope" | "weekNo" | "weekClosed">, tab: BoardTab): { week: string | null; provisional: string | null } {
  if (data.scope !== "week" || data.weekNo < 1) return { week: null, provisional: null };
  return {
    week: `Week ${data.weekNo}`,
    provisional: data.weekClosed
      ? null
      : tab === "last"
        ? "PvP of last week is provisional until the week is closed"
        : "PvP of this week is provisional until the week closes",
  };
}
