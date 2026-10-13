import { db } from "@/db/client";
import type { AdminOverview, OverviewKpi } from "@/lib/admin/player-types";
import { adminOverview, parseInternal, parsePeriod } from "@/lib/admin/players";
import { requireAdminPage } from "@/lib/admin/server";
import { DeltaText, LineChart, Panel, Segmented, Tile, durationText, hrefWith, pctText, shortDay, utcText } from "./ui";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");

function kpiText(k: Pick<OverviewKpi, "fmt">, v: number | null): string {
  if (v === null) return "—";
  if (k.fmt === "pct") return pctText(v);
  if (k.fmt === "ms") return durationText(v);
  if (k.fmt === "dec") return v.toLocaleString("ru-RU", { maximumFractionDigits: 1 });
  return n(v);
}

/** The KPI tile order of the overview (ids of lib/admin/cohorts.ts overviewKpis). */
const MAIN = ["dau", "wau", "mau", "new"] as const;
const QUALITY = ["d1", "d7", "d30", "conversion", "accounts_share", "raids_per_dau", "on_map_raid", "on_map_day", "active"] as const;

/**
 * /admin «Обзор» (Vlad 13.10): who plays. Online now, DAU / WAU / MAU, new people, D1 / D7 / D30,
 * guest → account, raids per DAU, on-map time; period 7 / 30 / 90 UTC days with the change vs the
 * previous period of the same length; DAU by day. People, not sessions (lib/admin/person.ts); our own
 * traffic is out unless ?internal=1. The economy moved to /admin/economy.
 */
export default async function AdminOverviewPage({ searchParams }: { searchParams: Search }) {
  await requireAdminPage();
  const sp = await searchParams;
  const days = parsePeriod(sp.days, 30);
  const internal = parseInternal(sp.internal);
  let o: AdminOverview | null = null;
  try {
    o = await adminOverview(db, { days, includeInternal: internal });
  } catch (e) {
    console.error("[admin] overview failed", e);
  }
  const cur = { days: String(days), internal: internal ? "1" : undefined };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="text-2xl font-bold md:text-3xl">Обзор</h1>
        <p className="text-xs text-white/45">
          {o ? `${shortDay(o.range.from)}–${shortDay(o.range.to)} (UTC) против ${shortDay(o.range.prevFrom)}–${shortDay(o.range.prevTo)} · обновлено ${utcText(o.generatedAt)} · ` : ""}
          JSON: <code>/api/admin/overview</code>
        </p>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <Segmented
          label="Период"
          items={[7, 30, 90].map((d) => ({ href: hrefWith("/admin", cur, { days: String(d) }), text: `${d} дн.`, active: d === days }))}
        />
        <Segmented
          label="Наш трафик"
          items={[
            { href: hrefWith("/admin", cur, { internal: undefined }), text: "без него", active: !internal },
            { href: hrefWith("/admin", cur, { internal: "1" }), text: "включить", active: internal },
          ]}
        />
      </div>

      {!o ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
          Обзор не загрузился, см. логи сервера (применена ли миграция 027_player_analytics?).
        </p>
      ) : (
        <OverviewBody o={o} />
      )}
    </div>
  );
}

function OverviewBody({ o }: { o: AdminOverview }) {
  const k = new Map(o.kpis.map((x) => [x.id, x]));
  const tile = (id: string, tone?: string) => {
    const x = k.get(id);
    if (!x) return null;
    return (
      <div key={id} title={x.note}>
        <Tile label={x.label} value={kpiText(x, x.value)} tone={tone} />
        <p className="-mt-1 px-1 pt-2 text-xs text-white/50">
          <DeltaText value={x.value} prev={x.prev} /> <span className="text-white/35">· было {kpiText(x, x.prev)}</span>
        </p>
      </div>
    );
  };
  const labels = o.series.map((d, i) => (i === o.series.length - 1 ? "сегодня" : shortDay(d.day)));
  return (
    <>
      <section aria-label="Сейчас" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile
          label="Онлайн на карте"
          value={n(o.online.total)}
          sub={`${n(o.online.registered)} с аккаунтом · ${n(o.online.guests)} гостей · карта №${o.online.mapNumber}`}
          tone="text-zooa-lime"
        />
        {MAIN.map((id) => tile(id))}
      </section>

      <Panel title="DAU по дням" aside="люди в день, UTC">
        <LineChart
          title="DAU по дням"
          labels={labels}
          lastRunning
          series={[
            { label: "Всего", color: "#CCFF00", values: o.series.map((d) => d.dau) },
            { label: "С аккаунтом", color: "#38bdf8", values: o.series.map((d) => d.accounts) },
            { label: "Гости", color: "#94a3b8", values: o.series.map((d) => d.guests) },
          ]}
        />
      </Panel>

      <section aria-label="Качество" className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-5">
        {QUALITY.map((id) => tile(id))}
      </section>

      <Panel title="Как считается">
        <ul className="space-y-1.5 text-sm leading-relaxed text-white/65">
          {o.kpis.map((x) => (
            <li key={x.id}>
              <span className="text-white/85">{x.label}</span> — {x.note}
            </li>
          ))}
          <li>
            Человек = один игрок: гость и аккаунт, созданный из него, и объединённые аккаунты считаются один раз. Активный
            день = открыл лобби, нажал PLAY или сыграл рейд (до 13.10 — только рейды и регистрации, восстановлено из истории).
            Наш трафик (админы и analytics_exclude) не считается, пока не включён переключатель.
          </li>
        </ul>
      </Panel>
    </>
  );
}
