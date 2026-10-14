import Link from "next/link";
import clsx from "clsx";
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
 * - the open level of the world per server (world_tile_open) and the season's events per server (planned, contested,
 *   carried out) — empty, with a line saying so, until the hex world writes them.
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
      <table className="mt-1 w-full text-xs">
        <thead>
          <tr className="text-left text-[11px] uppercase tracking-wider text-white/55">
            <th className="py-0.5 font-bold">Guild</th>
            <th className="py-0.5 text-right font-bold">Counted</th>
            <th className="py-0.5 text-right font-bold">Voided</th>
            <th className="py-0.5 text-right font-bold">Review</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((g) => {
            const sources = sourceLines(g.bySource);
            return (
              <tr key={g.guildId ?? "none"} className="border-t border-white/10 align-top">
                <td className="py-1 pr-2">
                  {g.guildId === null ? (
                    <span className="text-white/70">No guild</span>
                  ) : g.tag ? (
                    <span className="flex flex-wrap items-center gap-1">
                      <GuildTag tag={g.tag} look={g.look} className="text-[10px]" />
                      <span className="text-white/80">{g.name}</span>
                    </span>
                  ) : (
                    <code className="font-mono text-white/60">{g.guildId.slice(0, 8)}…</code>
                  )}
                  {sources.length > 0 && <span className="block text-[11px] text-white/50">{sources.map((x) => `${x.label} ${pts(x.points)}`).join(" · ")}</span>}
                </td>
                <td className="py-1 text-right tabular-nums text-white">{pts(g.counted)}</td>
                <td className="py-1 text-right tabular-nums text-rose-200">{g.voided > 0 ? `−${pts(g.voided)}` : "—"}</td>
                <td className="py-1 text-right tabular-nums text-amber-200">{g.held > 0 ? pts(g.held) : "—"}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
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
                  {t.server}: level {t.prev ?? "—"} → {t.level}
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
                  <td className="py-1 text-white">{x.server}</td>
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
