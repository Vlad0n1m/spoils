import Link from "next/link";
import clsx from "clsx";
import { worldServerName } from "@extract/shared";
import type { DigestDto, RulesDto } from "@/lib/season/types";
import type { SeasonChangelogDto } from "@/lib/season/public-log";
import { GuildTag } from "@/components/menu/guild-look";
import { sourceLines } from "./board-text";

/**
 * The public journals of /season (GS §6.6, §8.7; HW §4, §9.2; WP-15), server-rendered:
 * - the week digests — `Week 3 digest: 9f2c…` (sha256 of the week's journal rows), the public voids of the week
 *   (`[TAG] −X pts (rule N)`, voidedPointsLabel) and the week's totals per guild (counted, voided, under review, by
 *   source — GS §8.7), collapsed; the first TOTALS_SHOWN guilds on the page, all of them in GET /api/season/digests;
 * - the rules changelog (season_rules_changelog: a version, the week it takes effect, was → now, why);
 * - the open level of the world per server (WP-7 world_tile_open, migration 034) and the season's events per server
 *   (planned, contested, carried out; WP-10 world_events, migration 036) — each block says so while its table is
 *   missing or empty (today only the events wait for their table). Servers by their display name (`EU-1`,
 *   worldServerName), as the rest of the UI prints them.
 * The economy steps (economy_param_log) are their own block (economy-changes.tsx). Times in UTC.
 */
const day = (at: number) => new Date(at).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const value = (v: unknown): string => (v === null || v === undefined ? "—" : typeof v === "string" ? v : JSON.stringify(v));
const pct = (v: number) => `${Math.round(v * 100)}%`;
const pts = (v: number) => Math.round(v).toLocaleString("en-US");
/** The hash's name (an algorithm, not a rule number). */
const HASH = "sha256";

function Card({ id, title, children, className }: { id: string; title: string; children: React.ReactNode; className?: string }) {
  return (
    <section aria-labelledby={id} className={clsx("toon-panel bg-[#141a24] p-5 md:p-6", className)}>
      <h3 id={id} className="font-display text-2xl text-white md:text-3xl">
        {title}
      </h3>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** Guild lines a week's totals print on the page; the rest are in GET /api/season/digests (the same totals, in full). */
const TOTALS_SHOWN = 30;

/**
 * GS §8.7: a week's totals per guild as the digest published them — counted (the journal rows before the weekly knee,
 * voids subtracted), voided, under review and counted by source — collapsed under the week's hash.
 */
function WeekTotals({ guilds }: { guilds: DigestDto["weeks"][number]["guilds"] }) {
  if (guilds.length === 0) return null;
  const shown = guilds.slice(0, TOTALS_SHOWN);
  const more = guilds.length - shown.length;
  return (
    <details className="mt-1.5">
      <summary className="cursor-pointer text-xs font-bold text-sky-300">Totals by guild ({guilds.length.toLocaleString("en-US")})</summary>
      <p className="mt-1 text-[11px] text-white/55">Journal points of the week before the weekly knee: counted, voided and under review.</p>
      <p className="mt-1.5 flex justify-between gap-3 text-[11px] font-bold uppercase tracking-wider text-white/55">
        <span>Guild</span>
        <span>Counted</span>
      </p>
      <ul className="mt-1 flex flex-col text-xs">
        {shown.map((g) => {
          const sources = sourceLines(g.bySource);
          return (
            <li key={g.guildId ?? "none"} className="flex flex-col gap-1.5 border-t border-white/10 py-1.5">
              <span className="flex items-center justify-between gap-3">
                {g.guildId === null ? (
                  <span className="text-white/70">No guild</span>
                ) : g.tag ? (
                  <span className="flex min-w-0 items-center gap-1.5">
                    <GuildTag tag={g.tag} look={g.look} className="text-[10px]" />
                    <span className="truncate text-white/85">{g.name}</span>
                  </span>
                ) : (
                  <code className="font-mono text-white/60">{g.guildId.slice(0, 8)}…</code>
                )}
                <span className="shrink-0 tabular-nums text-white">{pts(g.counted)}</span>
              </span>
              {sources.length > 0 && <span className="text-[11px] leading-snug text-white/55">{sources.map((x) => `${x.label} ${pts(x.points)}`).join(" · ")}</span>}
              {(g.voided > 0 || g.held > 0) && (
                <span className="flex flex-wrap gap-x-3 text-[11px]">
                  {g.voided > 0 && <span className="text-rose-200">Voided −{pts(g.voided)}</span>}
                  {g.held > 0 && <span className="text-amber-200">Under review {pts(g.held)}</span>}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      {more > 0 && (
        <p className="mt-1 text-[11px] text-white/55">
          And {more.toLocaleString("en-US")} more —{" "}
          <a href="/api/season/digests" className="text-sky-300 underline-offset-4 hover:underline">
            every guild&apos;s totals as data
          </a>
          .
        </p>
      )}
    </details>
  );
}

export function SeasonJournals({ digests, rules, changelog }: { digests: DigestDto | null; rules: RulesDto | null; changelog: SeasonChangelogDto | null }) {
  const weeks = [...(digests?.weeks ?? [])].reverse();
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Card id="j-digests" title="Week digests">
        {weeks.length === 0 ? (
          <p className="font-body text-sm text-white/65">A digest is published when a season week closes: the hash of every journal row of that week and the totals per guild.</p>
        ) : (
          <ol className="font-body flex flex-col gap-2 text-sm">
            {weeks.map((w) => (
              <li key={w.week} className="rounded-xl border-2 border-black bg-black/30 px-3 py-2">
                <p className="text-white">
                  Week {w.weekNo} digest: <code className="font-mono text-zooa-lime" title={w.sha256}>{w.sha256.slice(0, 4)}…</code>
                  <span className="ml-2 text-xs text-white/55">
                    {w.rows.toLocaleString("en-US")} rows · closed {day(w.closedAt)}
                  </span>
                </p>
                {w.voided.length > 0 && (
                  <ul className="mt-1 text-xs text-rose-200">
                    {w.voided.map((v, k) => (
                      <li key={`${v.guildId}:${v.rule}:${k}`}>
                        {v.tag ? `[${v.tag}] ` : ""}
                        {v.label}
                      </li>
                    ))}
                  </ul>
                )}
                <WeekTotals guilds={w.guilds} />
              </li>
            ))}
          </ol>
        )}
      </Card>

      <Card id="j-rules" title="Rules changelog">
        {rules && (
          <p className="font-body text-sm text-white/75">
            <Link href="/season/rules" className="text-sky-300 underline underline-offset-4">
              Rules v{rules.season.rulesVersion}
            </Link>{" "}
            · {HASH} <code className="font-mono text-xs text-white/70" title={rules.code.sha256}>{rules.code.sha256.slice(0, 12)}…</code>
          </p>
        )}
        {!rules || rules.changelog.length === 0 ? (
          <p className="font-body mt-2 text-sm text-white/65">No change to the rules this season. Any change is listed here with the week it takes effect.</p>
        ) : (
          <ul className="font-body mt-2 flex flex-col gap-1.5 text-sm">
            {rules.changelog.map((c, k) => (
              <li key={`${c.at}:${c.param}:${k}`} className="rounded-lg bg-black/25 px-2 py-1">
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
      </Card>

      <Card id="j-open" title="Open world by server">
        {!changelog?.tiles.available ? (
          <p className="font-body text-sm text-white/65">The hex world publishes here how much of the map is open on each server and every change of it.</p>
        ) : changelog.tiles.steps.length === 0 ? (
          <p className="font-body text-sm text-white/65">No change yet.</p>
        ) : (
          <ul className="font-body flex flex-col gap-1 text-sm">
            {changelog.tiles.steps.map((t, k) => (
              <li key={`${t.at}:${t.server}:${k}`} className="flex flex-wrap justify-between gap-x-3 rounded-lg bg-black/25 px-2 py-1">
                <span className="text-white">
                  {worldServerName(t.server)}: level {t.prev ?? "—"} → {t.level}
                </span>
                <span className="text-xs text-white/55">
                  {day(t.at)} · {t.source}
                  {t.reason ? ` · ${t.reason}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card id="j-events" title="Events by server">
        {!changelog?.events.available ? (
          <p className="font-body text-sm text-white/65">Resource events show up here per server once they run: how many were planned, how many were contested and how much was carried out.</p>
        ) : changelog.events.servers.length === 0 ? (
          <p className="font-body text-sm text-white/65">No event this season yet.</p>
        ) : (
          <table className="font-body w-full text-sm">
            <thead>
              <tr className="text-left text-xs uppercase tracking-wider text-white/55">
                <th className="py-1 font-bold">Server</th>
                <th className="py-1 text-right font-bold">Planned</th>
                <th className="py-1 text-right font-bold">Contested</th>
                <th className="py-1 text-right font-bold">Carried out</th>
              </tr>
            </thead>
            <tbody>
              {changelog.events.servers.map((x) => (
                <tr key={x.server} className="border-t border-white/10">
                  <td className="py-1 text-white">{worldServerName(x.server)}</td>
                  <td className="py-1 text-right tabular-nums">{x.planned}</td>
                  <td className="py-1 text-right tabular-nums">{x.contested}</td>
                  <td className="py-1 text-right tabular-nums">{x.extractedShare === null ? "—" : pct(x.extractedShare)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>
    </div>
  );
}
