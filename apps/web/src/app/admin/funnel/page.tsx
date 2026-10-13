import { db } from "@/db/client";
import { PLATFORMS } from "@/lib/analytics/types";
import { PLATFORM_LABEL, type AdminFunnel } from "@/lib/admin/player-types";
import { adminFunnel, parseInternal, parsePeriod } from "@/lib/admin/players";
import { requireAdminPage } from "@/lib/admin/server";
import { Panel, Segmented, hrefWith, pctText, shortDay, utcText } from "../ui";

export const dynamic = "force-dynamic";

type Search = Promise<Record<string, string | string[] | undefined>>;

const n = (v: number) => v.toLocaleString("ru-RU");

/**
 * /admin/funnel (Vlad 13.10): landing → PLAY → session → map → first raid end → first extraction →
 * second raid → account → back the next day. People whose first step falls in the period (7 / 30 /
 * 90 UTC days), each step counted once whenever it happened, split by the person's platform, with the
 * conversion from the step before. Landing steps exist only on spoils.gg (the apps and iDos start at
 * the session), so a step can exceed the one before it.
 */
export default async function AdminFunnelPage({ searchParams }: { searchParams: Search }) {
  await requireAdminPage();
  const sp = await searchParams;
  const days = parsePeriod(sp.days, 30);
  const internal = parseInternal(sp.internal);
  let f: AdminFunnel | null = null;
  try {
    f = await adminFunnel(db, { days, includeInternal: internal });
  } catch (e) {
    console.error("[admin] funnel failed", e);
  }
  const cur = { days: String(days), internal: internal ? "1" : undefined };
  const h = (patch: Record<string, string | undefined>) => hrefWith("/admin/funnel", cur, patch);
  const shown = f ? PLATFORMS.filter((p) => f.steps.some((s) => s.byPlatform[p] > 0)) : [];
  const peak = f ? Math.max(1, ...f.steps.map((s) => s.total)) : 1;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="text-2xl font-bold md:text-3xl">Воронка</h1>
        <p className="text-xs text-white/45">
          {f ? `${shortDay(f.range.from)}–${shortDay(f.range.to)} (UTC) · обновлено ${utcText(f.generatedAt)} · ` : ""}JSON: <code>/api/admin/funnel</code>
        </p>
      </div>

      <div className="flex flex-wrap gap-x-6 gap-y-2">
        <Segmented label="Период" items={[7, 30, 90].map((d) => ({ href: h({ days: String(d) }), text: `${d} дн.`, active: d === days }))} />
        <Segmented
          label="Наш трафик"
          items={[
            { href: h({ internal: undefined }), text: "без него", active: !internal },
            { href: h({ internal: "1" }), text: "включить", active: internal },
          ]}
        />
      </div>

      {!f ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">
          Воронка не загрузилась, см. логи сервера (применена ли миграция 027_player_analytics?).
        </p>
      ) : (
        <Panel title="Шаги" aside={`${n(f.people)} чел. начали в периоде`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[34rem] text-sm tabular-nums">
              <thead>
                <tr className="text-left text-xs text-white/45">
                  <th className="py-1.5 pr-2 font-normal">Шаг</th>
                  <th className="py-1.5 pr-2 text-right font-normal">Всего</th>
                  <th className="py-1.5 pr-3 text-right font-normal">от пред.</th>
                  {shown.map((p) => (
                    <th key={p} className="py-1.5 pl-2 text-right font-normal">
                      {PLATFORM_LABEL[p]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {f.steps.map((s) => (
                  <tr key={s.step}>
                    <td className="py-2 pr-2">
                      <span className="text-white/85">{s.label}</span>
                      <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-white/[0.06]">
                        <span className="block h-full rounded-full bg-zooa-lime/80" style={{ width: `${(s.total / peak) * 100}%` }} />
                      </span>
                    </td>
                    <td className="py-2 pr-2 text-right text-white">{n(s.total)}</td>
                    <td className="py-2 pr-3 text-right text-white/70">{pctText(s.conv)}</td>
                    {shown.map((p) => (
                      <td key={p} className="py-2 pl-2 text-right">
                        <span className="text-white/85">{n(s.byPlatform[p])}</span>{" "}
                        <span className="text-xs text-white/40">{pctText(s.convByPlatform[p])}</span>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <ul className="mt-3 space-y-1 text-xs leading-relaxed text-white/45">
            <li>Человек попадает в период, если его первый шаг (любой) был в эти дни; дальнейшие шаги считаются, когда бы ни случились.</li>
            <li>Лендинг и PLAY — анонимная first-party кука на spoils.gg (с 13.10); Android-приложение и iDos начинаются с сессии, поэтому шаг может быть больше предыдущего.</li>
            <li>«Второй рейд» — второй вход на карту; «вернулись» — активен на следующий UTC-день после первого. Гость и его аккаунт — один человек.</li>
          </ul>
        </Panel>
      )}
    </div>
  );
}
