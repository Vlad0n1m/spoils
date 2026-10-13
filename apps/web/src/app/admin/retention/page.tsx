import { db } from "@/db/client";
import { PLATFORMS } from "@/lib/analytics/types";
import { PLATFORM_LABEL, type AdminRetention } from "@/lib/admin/player-types";
import { adminRetention, parseInternal, parseKind, parseMode, parsePeriod, parsePlatform } from "@/lib/admin/players";
import { requireAdminPage } from "@/lib/admin/server";
import { LineChart, Panel, Segmented, hrefWith, pctText, shortDay, utcText } from "../ui";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

/** Heat cell: lime with the share as opacity (a minimum so small shares stay visible). */
function heat(v: number): string {
  return `rgba(204, 255, 0, ${v <= 0 ? 0 : 0.12 + 0.75 * Math.min(1, v)})`;
}

/**
 * /admin/retention (Vlad 13.10): cohorts by first-seen UTC day (or week), the share of each cohort
 * active N days (weeks) later as heat cells, and the curve weighted over the cohorts old enough for
 * each offset. Filters: platform (the person's first platform), account / guest (has an account now),
 * cohorts of the last 7 / 30 / 90 days, our own traffic (?internal=1).
 */
export default async function AdminRetentionPage({ searchParams }: { searchParams: Search }) {
  await requireAdminPage();
  const sp = await searchParams;
  const mode = parseMode(sp.mode);
  const days = parsePeriod(sp.days, 30);
  const platform = parsePlatform(sp.platform);
  const kind = parseKind(sp.kind);
  const internal = parseInternal(sp.internal);
  let r: AdminRetention | null = null;
  try {
    r = await adminRetention(db, { mode, days, platform, kind, includeInternal: internal });
  } catch (e) {
    console.error("[admin] retention failed", e);
  }
  const cur = {
    mode: mode === "week" ? "week" : undefined,
    days: String(days),
    platform: platform ?? undefined,
    kind: kind === "all" ? undefined : kind,
    internal: internal ? "1" : undefined,
  };
  const h = (patch: Record<string, string | undefined>) => hrefWith("/admin/retention", cur, patch);
  const unit = mode === "week" ? "W" : "D";

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="text-2xl font-bold md:text-3xl">Удержание</h1>
        <p className="text-xs text-white/45">
          {r ? `обновлено ${utcText(r.generatedAt)} · ` : ""}JSON: <code>/api/admin/retention</code>
        </p>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <Segmented
          label="Когорты"
          items={[
            { href: h({ mode: undefined }), text: "по дням", active: mode === "day" },
            { href: h({ mode: "week" }), text: "по неделям", active: mode === "week" },
          ]}
        />
        <Segmented label="Впервые за" items={[7, 30, 90].map((d) => ({ href: h({ days: String(d) }), text: `${d} дн.`, active: d === days }))} />
        <Segmented
          label="Платформа"
          items={[
            { href: h({ platform: undefined }), text: "все", active: platform === null },
            ...PLATFORMS.map((p) => ({ href: h({ platform: p }), text: PLATFORM_LABEL[p], active: platform === p })),
          ]}
        />
        <Segmented
          label="Кто"
          items={[
            { href: h({ kind: undefined }), text: "все", active: kind === "all" },
            { href: h({ kind: "account" }), text: "с аккаунтом", active: kind === "account" },
            { href: h({ kind: "guest" }), text: "гости", active: kind === "guest" },
          ]}
        />
        <Segmented
          label="Наш трафик"
          items={[
            { href: h({ internal: undefined }), text: "без него", active: !internal },
            { href: h({ internal: "1" }), text: "включить", active: internal },
          ]}
        />
      </div>

      {!r ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
          Удержание не загрузилось, см. логи сервера (применена ли миграция 027_player_analytics?).
        </p>
      ) : r.rows.length === 0 ? (
        <p className="rounded-xl border border-white/10 bg-[#141925] p-4 text-sm text-white/60">Новых людей с такими фильтрами за период нет.</p>
      ) : (
        <>
          <Panel title="Кривая удержания" aside={`${r.rows.reduce((s, x) => s + x.size, 0).toLocaleString("ru-RU")} чел. в когортах`}>
            <LineChart
              title="Кривая удержания"
              labels={r.curve.slice(1).map((p) => `${unit}${p.offset}`)}
              max={1}
              fmt={(v) => pctText(v)}
              series={[{ label: `Доля вернувшихся на ${mode === "week" ? "неделе" : "дне"} N`, color: "#CCFF00", values: r.curve.slice(1).map((p) => p.rate) }]}
            />
            <p className="mt-2 text-xs leading-relaxed text-white/45">
              Точка N = вернувшиеся на {mode === "week" ? "N-й неделе" : "N-й день"} / все люди когорт, у которых этот{" "}
              {mode === "week" ? "неделя уже началась" : "день уже наступил"} (молодые когорты не тянут хвост к нулю).
            </p>
          </Panel>

          <Panel title="Когорты" aside={mode === "week" ? "неделя = с понедельника, UTC" : "день первого визита, UTC"}>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[36rem] border-separate border-spacing-0.5 text-xs tabular-nums">
                <thead>
                  <tr className="text-white/45">
                    <th className="sticky left-0 z-[1] bg-[#141925] px-1.5 py-1 text-left font-normal">Когорта</th>
                    <th className="px-1.5 py-1 text-right font-normal">Людей</th>
                    {r.columns.map((c) => (
                      <th key={c} className="px-1 py-1 text-center font-normal">
                        {unit}
                        {c}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {r.rows.map((row) => (
                    <tr key={row.cohort}>
                      <td className="sticky left-0 z-[1] whitespace-nowrap bg-[#141925] px-1.5 py-1 text-white/80">
                        {mode === "week" ? `с ${shortDay(row.cohort)}` : shortDay(row.cohort)}
                      </td>
                      <td className="px-1.5 py-1 text-right text-white/80">{row.size}</td>
                      {r.columns.map((c) => {
                        const v = row.cells[c] ?? null;
                        return v === null ? (
                          <td key={c} className="px-1 py-1 text-center text-white/20">
                            ·
                          </td>
                        ) : (
                          <td
                            key={c}
                            className={`rounded px-1 py-1 text-center ${v >= 0.45 ? "text-black" : "text-white/85"}`}
                            style={{ background: heat(v) }}
                            title={`${shortDay(row.cohort)} · ${unit}${c}: ${pctText(v, 1)} из ${row.size}`}
                          >
                            {pctText(v)}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-white/45">
              {unit}0 = день (неделя) первого визита, всегда 100%. «·» — ещё не наступило. Человек активен, если открыл лобби,
              нажал PLAY или сыграл рейд; гость и его аккаунт — один человек. Платформа — первая, с которой человек пришёл.
            </p>
          </Panel>
        </>
      )}
    </div>
  );
}
