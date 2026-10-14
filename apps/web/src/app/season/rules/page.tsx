import type { Metadata } from "next";
import Link from "next/link";
import {
  BASE,
  LOAD,
  RES_EVENTS,
  SEASON_RULES,
  TIE_STEP_LABEL,
  ZERO_REASONS,
  ZERO_REASON_LABEL,
  ZERO_REASON_RULE,
  eventCapUnits,
  prizePoolLabel,
  rowCap,
  tierName,
} from "@extract/shared";
import { TopBar } from "@/components/top-bar";
import { db } from "@/db/client";
import { BRAND } from "@/lib/brand";
import { donationUnitPoints, rulesPageData } from "@/lib/season/rules-page";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: `Season rules — ${BRAND.name}`,
  description: `The official season rules of ${BRAND.name} and every rule of the guild season points, generated from the rules book, with its version and sha256.`,
  alternates: { canonical: "/season/rules" },
};

/**
 * /season/rules (GS §0 p. 3, §6.6, §7.6; WP-15): the Official Season Rules (the contest terms — Vlad's and the
 * lawyer's text, a draft until they publish it, with the contact for appeals and disputes; lib/season/official-rules.ts)
 * and then the season points rules printed
 * from the rules book itself (SEASON_RULES, BASE, the zero reasons, the tie order), never retyped: the version
 * (SEASON_RULES_V) and the sha256 of the book's canonical JSON — the same hash `node scripts/rules-digest.mjs` prints
 * for «season» — with the JSON it is of, the season row's frozen hash and the public changelog. This page prints the
 * book, so composing its numbers into text is its job (ui-numbers PRINTS_BOOK); rule ids come from data.
 */
const R = SEASON_RULES;
const MIN = 60_000;
const HOUR = 60 * MIN;
/** The hash's name (an algorithm, not a rule number). */
const HASH = "sha256";
const T = tierName;
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;
const k = (v: number) => v.toLocaleString("en-US");
const day = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const value = (v: unknown): string => (v === null || v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v));

type Line = { rule: string; what: string; value: string };

/** GS §2.5 (P-4): what a donated unit of each weight brings (rules-page.ts donationUnitPoints). */
const UNITS = donationUnitPoints();
/** "90 (Gold 84)": the points of a full load — the common value, then the resources that differ. */
function fullLoadText(): string {
  const count = new Map<number, number>();
  for (const u of UNITS) count.set(u.fullLoad, (count.get(u.fullLoad) ?? 0) + u.resources.length);
  const main = [...count.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0]?.[0] ?? 0;
  const other = UNITS.filter((u) => u.fullLoad !== main).map((u) => `${u.resources.join(", ")} ${u.fullLoad}`);
  return other.length > 0 ? `${main} (${other.join(", ")})` : `${main}`;
}

const TIME: Line[] = [
  { rule: "§1", what: "Season length", value: `${R.LENGTH_DAYS} days from the hex world launch, starting at midnight UTC; days are UTC days` },
  { rule: "§1", what: "Weeks", value: `${R.WEEKS} weeks of ${R.WEEK_DAYS} days counted from the season start; the last one is shorter` },
  { rule: "§5.5", what: "Roster lock", value: `${R.ROSTER_LOCK_DAYS} days before the end: the prize roster is frozen` },
  { rule: "Z-6", what: "Wallet deadline", value: `${R.WALLET_LOCK_DAYS} days before the end` },
  { rule: "§8.8", what: "Re-confirmation", value: `from ${R.REAUTH_FROM_DAYS} days before the end, for leaving, kicks, disbanding, leader transfer and payout address changes` },
  { rule: "P-4", what: "Donations after a week", value: `${R.DONATE_GRACE_MS / HOUR} h after the end of the week the resource was carried out (and after the season end)` },
  {
    rule: "§7.4",
    what: "Review and payout",
    value: `provisional standings ${R.REVIEW_DAYS} days after the end, ${R.APPEAL_MS / HOUR} h of appeals, final standings and the payout ${R.FINAL_DAYS} days after the end`,
  },
];

const SOURCES: Line[] = [
  { rule: "P-1", what: "Whose points", value: `the guild you were in when the raid started; changing guild during the raid scores for nobody; below level ${R.MIN_LEVEL} the points count for you only` },
  { rule: "P-2", what: "Raid-found", value: "loot counts only if the game created it in this raid and you found it; gear brought in adds nothing" },
  {
    rule: "P-3",
    what: "Extract",
    value: `${R.EXTRACT.BASE} + depth (${T(2)} ${R.DEPTH[2]}, ${T(3)} ${R.DEPTH[3]}, ${T(4)} ${R.DEPTH[4]} after ${R.DEPTH_MIN_MS / MIN} min there) + a point per ${R.LOOT_PER_POINT} of raid-found value (up to ${R.EXTRACT.LOOT_MAX}), at most ${R.EXTRACT.MAX}; raids under ${R.MIN_SESSION_MS / MIN} min score nothing; a free-kit raid ×${R.LOW_STAKE_MULT}`,
  },
  {
    rule: "P-4",
    what: "Resource donations",
    value: `${R.DONATE_PTS_PER_BP} points per BP of your guild's own resource donated to its base; an uncontested event ×${R.UNCONTESTED_MULT} (contested: ${R.CONTEST_DMG} PvP damage with a qualified rival guild)`,
  },
  {
    rule: "P-4",
    what: "Points per unit",
    value: `${UNITS.map((u) => `${u.resources.join(", ")}: weight ${u.w} → ${u.points} points a unit`).join(" · ")}. A unit's weight is its BP, the same on every tier; a full load (Load ${LOAD.MAX}) is ${fullLoadText()} points, before the uncontested ×${R.UNCONTESTED_MULT}`,
  },
  { rule: "P-5", what: "Trophies", value: `${pct(R.TROPHY_SHARE)} of the donation points of a rival's resource, at most ${R.TROPHY_DAILY_MAX} per guild a day` },
  {
    rule: "P-6",
    what: "Bosses",
    value: `${T(2)} ${R.BOSS_POINTS[2]}, ${T(3)} ${R.BOSS_POINTS[3]}, ${T(4)} ${R.BOSS_POINTS[4]} × your damage share (at least ${pct(R.BOSS_MIN_SHARE)}), only if you extract`,
  },
  {
    rule: "P-7",
    what: "PvP",
    value: `${T(1)} ${R.PVP_POINTS[1]}, ${T(2)} ${R.PVP_POINTS[2]}, ${T(3)} ${R.PVP_POINTS[3]}, ${T(4)} ${R.PVP_POINTS[4]} for a ranked kill of another guild's raider, only if you extract; the victim's guild is ${R.PVP.VICTIM_GUILD_MIN_AGE_MS / HOUR} h+ old with ${k(R.PVP.LEGIT_MIN_POINTS)} non-PvP points in ${R.PVP.LEGIT_WINDOW_DAYS} days; each victim counts once a day; at most ${R.PVP.KILLER_DAILY} per killer and ${R.PVP.PAIR_DAILY} per pair of guilds a day`,
  },
  {
    rule: "P-8",
    what: "Verified daily",
    value: `+${R.VERIFIED_DAILY} per verified member who plays a raid of ${R.MIN_SESSION_MS / MIN}+ min that day (the pass held at the raid start, ${R.VERIFIED_TENURE_MS / HOUR} h in the guild), at most ${R.VERIFIED_DAILY_MAX} per guild a day`,
  },
  {
    rule: "P-9",
    what: "Home server",
    value: "donation and trophy points count only for resources carried out on your guild's home server; resources from any other server still build the base",
  },
  {
    rule: "P-10",
    what: "Row limits",
    value: `one row counts at most: an extract ${rowCap("extract")}; bosses ${rowCap("boss")} (${R.ROW_CAP.BOSS_KILLS_PER_EXIT} kills of an exit); PvP ${rowCap("pvp")} (${R.ROW_CAP.PVP_KILLS_PER_EXIT} kills of an exit); a donation the event's value × ${R.DONATE_PTS_PER_BP} — a full event is ${T(2)} ${RES_EVENTS.TIER_CAP[2]}, ${T(3)} ${RES_EVENTS.TIER_CAP[3]}, ${T(4)} ${RES_EVENTS.TIER_CAP[4]} BP (oil ${eventCapUnits("oil", 2)} / ${eventCapUnits("oil", 3)} / ${eventCapUnits("oil", 4)} barrels), so up to ${k(rowCap("donate", 4))}; a trophy up to ${k(rowCap("trophy", 4))}. A row above its cap counts zero and alerts the team`,
  },
  {
    rule: "P-10",
    what: "Pause",
    value: "while the season points are paused (a public changelog line below) new rows are written but held for review; the hold is lifted publicly for the whole season at once",
  },
  { rule: "P-10", what: "Rounding", value: "fractional points of a row (an uncontested event, a boss damage share, trophies) are summed and rounded down once per row" },
];

const WEEK: Line[] = [
  { rule: "P-11", what: "Account limit", value: `${k(R.ACCOUNT_WEEK_MAX)} counted points per account a week; directly linked accounts share one limit and one verified bonus` },
  {
    rule: "P-12",
    what: "PvP share",
    value: `PvP from one victim guild ≤ ${pct(R.PVP_FROM_VICTIM_MAX)} of that guild's own non-PvP week; a guild's PvP ≤ ${pct(R.PVP_SHARE_MAX)} of its non-PvP week (cut at the week close)`,
  },
  { rule: "P-13", what: "Weekly knee", value: `a guild's week counts in full up to ${k(R.KNEE_K)} points, above it at ${pct(R.KNEE_RATE)}` },
  { rule: "P-14", what: "Season score", value: `the sum of the guild's best ${R.BEST_WEEKS} weeks of ${R.WEEKS}` },
  {
    rule: "P-15",
    what: "Unique place",
    value: `score, then ${(["reached_at", "donate", "founded", "guild_id"] as const).map((s) => TIE_STEP_LABEL[s]).join(", then ")}`,
  },
];

const PRIZES: Line[] = [
  { rule: "§7.3", what: "Prize pool", value: `${prizePoolLabel()} of the season pool; inside a guild by each recipient's contribution, at most the bigger of ${pct(R.PRIZE.CAP_SHARE)} and an equal share per person` },
  { rule: "§7.3", what: "NFT", value: `${R.PRIZE.NFT.join(" · ")} for every recipient of the prize places, whatever the share` },
  { rule: "§7.3", what: "Cosmetics", value: `places ${R.PRIZE.COSMETIC_PLACES[0]}–${R.PRIZE.COSMETIC_PLACES[1]}: season cosmetics for their recipients` },
  { rule: "Z-1", what: "Season pass", value: `bought before the season ends. ${R.PASS_SHARE_NOTE}` },
  { rule: "Z-2", what: "Roster", value: "on the guild's prize roster at the end and on the roster lock snapshot (or kicked from it); leaving on your own gives the prize up" },
  { rule: "Z-3", what: "Activity", value: `${R.Z.TENURE_DAYS}+ days in the guild, level ${R.Z.MIN_LEVEL}+, ${R.Z.MIN_SESSIONS}+ raids of ${R.MIN_SESSION_MS / MIN}+ min this season, ${R.Z.MIN_EXTRACTS} of them extracts` },
  { rule: "Z-5", what: "No sanctions", value: "no prize or ban sanction this season; not staff" },
  { rule: "Z-6", what: "Payout address", value: `a wallet or an iDos account linked by the wallet deadline — for the SPOILS share only; without one the NFT waits ${R.PRIZE.NFT_WALLET_WAIT_DAYS} days for a wallet` },
  { rule: "Z-7", what: "One prize per person", value: "of directly linked accounts only the one with the biggest contribution holds the prize" },
  {
    rule: "Z-9",
    what: "Sister guilds",
    value: `${pct(R.Z9.MIXED_SQUAD_SHARE)} of sessions in mixed squads, ${R.Z9.HANDOFF_PAIRS} handoff pairs or ${R.Z9.WALLET_ROOTS} shared wallet root: only the better placed guild keeps its prize`,
  },
  {
    rule: "§6.1",
    what: "Board",
    value: `top ${R.BOARD.TOP}; the public top ${R.BOARD.TOP_CONTRIBUTORS_PUBLIC} contributors of each guild; last week's top ${R.BOARD.HONOR_PLACES} wear an honour banner for ${R.BOARD.HONOR_DAYS} days (no SPOILS)`,
  },
];

function Table({ id, title, lines }: { id: string; title: string; lines: Line[] }) {
  return (
    <section aria-labelledby={id} className="toon-panel bg-[#141a24] p-5 md:p-6">
      <h2 id={id} className="font-display text-2xl text-white md:text-3xl">
        {title}
      </h2>
      <dl className="font-body mt-3 flex flex-col gap-2 text-sm">
        {lines.map((l) => (
          <div key={`${l.rule}:${l.what}`} className="grid gap-1 rounded-xl border-2 border-black bg-black/30 px-3 py-2 sm:grid-cols-[4.5rem_10rem_1fr] sm:gap-3">
            <dt className="font-mono text-xs text-zooa-lime">{l.rule}</dt>
            <dt className="font-bold text-white">{l.what}</dt>
            <dd className="text-white/80">{l.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export default async function SeasonRulesPage() {
  const data = await rulesPageData(db, Date.now());
  const v = data.view;
  const frozen = v?.season.rulesSha256 ?? null;
  const o = data.official;
  return (
    <div className="min-h-[100dvh] overflow-x-clip bg-[#0b0f14] text-white">
      <TopBar />
      <main className="mx-auto flex w-full max-w-5xl flex-col gap-5 px-4 py-10 md:px-8 md:py-16">
        <header className="flex flex-col gap-3">
          <p className="font-body text-xs font-extrabold uppercase tracking-wider text-white/65">
            <Link href="/season" className="hover:text-zooa-lime">
              {v?.season.name ?? "Season"}
            </Link>{" "}
            · rules
          </p>
          <h1 className="toon-text font-display text-5xl leading-[0.95] md:text-7xl">Season rules</h1>
          <div className="toon-panel flex flex-col gap-1.5 bg-[#141a24] p-4 text-sm">
            <p className="font-body text-white/85">
              Rules v{data.version} · {HASH} of the rules book:
            </p>
            <code data-testid="rules-sha256" className="font-mono break-all text-xs text-zooa-lime">
              {data.sha256}
            </code>
            <p className="font-body text-xs text-white/60">
              {frozen
                ? frozen === data.sha256
                  ? `Frozen for ${v?.season.name}: the hash matches the rules this page shows.`
                  : `Frozen for ${v?.season.name} with ${frozen.slice(0, 12)}… — the rules changed since; see the changelog.`
                : "Not frozen yet: the rules are a draft until the season starts. The hash changes with any change of a rule."}
            </p>
          </div>
        </header>

        <section id="official" aria-labelledby="official-title" className="toon-panel scroll-mt-24 bg-[#141a24] p-5 md:p-6">
          <h2 id="official-title" className="font-display text-3xl text-zooa-lime md:text-4xl">
            Official Season Rules
          </h2>
          <p className="font-body mt-1 text-xs text-white/60">
            {o.draft ? "Draft — the final text is published before the season starts." : `Version ${o.version} · published ${o.publishedAt}`} · {HASH}{" "}
            <code className="font-mono break-all">{o.sha256.slice(0, 16)}…</code>
          </p>
          <div className="mt-4 flex flex-col gap-4">
            {o.sections.map((s) => (
              <div key={s.id} id={`official-${s.id}`}>
                <h3 className="font-display text-xl text-white">{s.title}</h3>
                {s.body.map((p) => (
                  <p key={p} className="font-body mt-1 text-sm leading-relaxed text-white/80">
                    {p}
                  </p>
                ))}
              </div>
            ))}
            <div id="official-contact">
              <h3 className="font-display text-xl text-white">{o.contact.title}</h3>
              <p className="font-body mt-1 text-sm leading-relaxed text-white/80">
                {o.contact.body}{" "}
                <a href={`mailto:${o.contact.email}`} className="font-bold text-sky-300 underline-offset-4 hover:underline">
                  {o.contact.email}
                </a>
              </p>
            </div>
          </div>
        </section>

        <Table id="r-time" title="Season and time" lines={TIME} />
        <Table id="r-sources" title="Where points come from" lines={SOURCES} />
        <Table id="r-week" title="Week, season and place" lines={WEEK} />

        <section aria-labelledby="r-zero" className="toon-panel bg-[#141a24] p-5 md:p-6">
          <h2 id="r-zero" className="font-display text-2xl text-white md:text-3xl">
            Why a row counts zero
          </h2>
          <p className="font-body mt-1 text-sm text-white/65">Every raid writes its rows, counted or not; a row that does not count carries one of these reasons.</p>
          <ul className="font-body mt-3 grid gap-1.5 text-sm sm:grid-cols-2">
            {ZERO_REASONS.map((z) => (
              <li key={z} className="flex items-baseline justify-between gap-3 rounded-lg bg-black/30 px-3 py-1.5">
                <span className="text-white">{ZERO_REASON_LABEL[z]}</span>
                <span className="font-mono text-xs text-zooa-lime">{ZERO_REASON_RULE[z]}</span>
              </li>
            ))}
          </ul>
        </section>

        <Table id="r-prizes" title="Prizes" lines={PRIZES} />

        <section aria-labelledby="r-base" className="toon-panel bg-[#141a24] p-5 md:p-6">
          <h2 id="r-base" className="font-display text-2xl text-white md:text-3xl">
            Guild base
          </h2>
          <p className="font-body mt-1 text-sm text-white/65">
            The base gives storage, officers, cosmetic slots, the workshop and a daily ration — never points, multipliers, seats or combat power. Members: {BASE.SEATS}{" "}
            seats and {BASE.RECRUIT_SLOTS} recruit seats.
          </p>
          <div className="mt-3 overflow-x-auto">
            <table className="font-body w-full min-w-[28rem] text-sm">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wider text-white/55">
                  <th className="py-1 font-bold">Level</th>
                  <th className="py-1 text-right font-bold">Step BP</th>
                  <th className="py-1 text-right font-bold">Total BP</th>
                  <th className="py-1 text-right font-bold">Officers</th>
                  <th className="py-1 text-right font-bold">Storage</th>
                </tr>
              </thead>
              <tbody>
                {BASE.LEVELS.map((l) => (
                  <tr key={l.level} className="border-t border-white/10">
                    <td className="py-1 text-white">
                      {l.level} · {l.name}
                    </td>
                    <td className="py-1 text-right tabular-nums">{k(l.stepBp)}</td>
                    <td className="py-1 text-right tabular-nums">{k(l.totalBp)}</td>
                    <td className="py-1 text-right tabular-nums">{l.officers}</td>
                    <td className="py-1 text-right tabular-nums">{l.storageSlots}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>

        <section aria-labelledby="r-changelog" className="toon-panel bg-[#141a24] p-5 md:p-6">
          <h2 id="r-changelog" className="font-display text-2xl text-white md:text-3xl">
            Changelog
          </h2>
          {!v ? (
            <p className="font-body mt-2 text-sm text-white/65">The changelog is unavailable right now.</p>
          ) : v.changelog.length === 0 ? (
            <p className="font-body mt-2 text-sm text-white/65">No change this season. A change takes effect from the next season week and is listed here.</p>
          ) : (
            <ul className="font-body mt-3 flex flex-col gap-1.5 text-sm">
              {v.changelog.map((c, i) => (
                <li key={`${c.at}:${c.param}:${i}`} className="rounded-lg bg-black/30 px-3 py-1.5">
                  <span className="text-white">{c.param}</span>{" "}
                  <span className="text-white/60">
                    {value(c.was)} → {value(c.now)}
                  </span>
                  <span className="block text-xs text-white/55">
                    {day(c.at)} · v{c.version}
                    {c.effectiveWeek !== null && <> · from week {c.effectiveWeek}</>} · {c.reason}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        <details className="toon-panel bg-[#141a24] p-5 md:p-6">
          <summary className="font-display cursor-pointer text-xl text-white">The rules book as data</summary>
          <p className="font-body mt-2 text-sm text-white/65">
            The canonical JSON of the season rules (keys sorted, no spaces). Its {HASH} is the hash above; anyone can check it.
          </p>
          <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all rounded-xl bg-black/40 p-3 font-mono text-[11px] text-white/75">{data.canonical}</pre>
        </details>
      </main>
    </div>
  );
}
