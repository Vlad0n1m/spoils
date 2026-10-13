import { db } from "@/db/client";
import { KILLER_GROUP_LABEL, WEEKDAYS, type KillerGroup } from "@/lib/admin/buckets";
import { adminGameplay, type AdminGameplay } from "@/lib/admin/gameplay";
import { parsePeriod } from "@/lib/admin/period";
import { requireAdminPage } from "@/lib/admin/server";
import { HBars, Heatmap, Panel, PeriodBar, SeriesBars, Tile, shortDay, utcText } from "../ui";

export const dynamic = "force-dynamic";

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");
const pct = (a: number, b: number) => (b > 0 ? `${Math.round((a / b) * 100)}%` : "—");
const minutes = (ms: number | null) => (ms === null ? "—" : `${(ms / 60_000).toFixed(1)} мин`);

const KILLER_COLOR: Record<KillerGroup, string> = {
  human: "#c8a3ff",
  boss: "#f87171",
  guard: "#fb923c",
  marauder: "#fbbf24",
  unknown: "#64748b",
};

/**
 * /admin/gameplay: raid outcomes, first raids, who kills players, extract rate by level, bosses, NPC
 * kills, the load heatmap and shard occupancy over 7 / 30 / 90 UTC days (lib/admin/gameplay.ts).
 */
export default async function AdminGameplayPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const period = parsePeriod(await searchParams);
  let g: AdminGameplay | null = null;
  try {
    g = await adminGameplay(db, period);
  } catch (e) {
    console.error("[admin] gameplay failed", e);
  }
  const caption = `(за ${period.days} дн.)`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold md:text-3xl">Геймплей</h1>
          <p className="mt-1 text-xs text-white/45">
            {period.days} UTC-дней с {shortDay(period.dayKeys[0]!)} · {period.internal ? "наш трафик учтён" : "без админов и analytics_exclude"}
            {g ? ` · обновлено ${utcText(g.generatedAt)}` : ""} · JSON: <code>/api/admin/gameplay</code>
          </p>
        </div>
        <PeriodBar base="/admin/gameplay" days={period.days} internal={period.internal} />
      </div>

      {!g ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Данные не загрузились, см. логи сервера.</p>
      ) : (
        <>
          <section aria-label="Итоги" className="grid grid-cols-2 gap-3 md:grid-cols-5">
            <Tile label="Завершённых входов" value={n(g.totals.exits)} sub={`${n(g.totals.actors)} игроков и гостей`} />
            <Tile label="Вышли с картой" value={pct(g.totals.extract, g.totals.exits)} sub={`${n(g.totals.extract)} выходов`} tone="text-zooa-lime" />
            <Tile label="Погибли" value={pct(g.totals.dead, g.totals.exits)} sub={`${n(g.totals.dead)} смертей`} tone="text-red-300" />
            <Tile label="MIA" value={pct(g.totals.mia, g.totals.exits)} sub={`${n(g.totals.mia)} застали вайп`} tone="text-amber-300" />
            <Tile label="Среднее время на карте" value={minutes(g.totals.avgOnMapMs)} sub="по всем исходам" />
          </section>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <Panel title="Исходы по дням" aside="raid_exits">
              <SeriesBars
                title="Исходы по дням"
                days={g.dayKeys}
                caption={caption}
                series={[
                  { label: "Вышли", color: "#CCFF00", values: g.outcomes.extract },
                  { label: "Погибли", color: "#f87171", values: g.outcomes.dead },
                  { label: "MIA", color: "#fbbf24", values: g.outcomes.mia },
                ]}
              />
            </Panel>

            <Panel title="Первый рейд" aside={`${n(g.firstRaids.total)} новичков · гостей ${n(g.firstRaids.guests)}`}>
              {g.firstRaids.total === 0 ? (
                <p className="text-sm text-white/50">Первых рейдов за период нет.</p>
              ) : (
                <>
                  <div className="grid grid-cols-3 gap-2 text-center text-sm">
                    <div className="rounded-lg bg-white/[0.04] p-2">
                      <p className="text-lg font-bold text-zooa-lime tabular-nums">{pct(g.firstRaids.extract, g.firstRaids.total)}</p>
                      <p className="text-xs text-white/50">вышли ({n(g.firstRaids.extract)})</p>
                    </div>
                    <div className="rounded-lg bg-white/[0.04] p-2">
                      <p className="text-lg font-bold text-red-300 tabular-nums">{pct(g.firstRaids.dead, g.firstRaids.total)}</p>
                      <p className="text-xs text-white/50">погибли ({n(g.firstRaids.dead)})</p>
                    </div>
                    <div className="rounded-lg bg-white/[0.04] p-2">
                      <p className="text-lg font-bold text-amber-300 tabular-nums">{pct(g.firstRaids.mia, g.firstRaids.total)}</p>
                      <p className="text-xs text-white/50">MIA ({n(g.firstRaids.mia)})</p>
                    </div>
                  </div>
                  <p className="mt-4 text-xs font-semibold text-white/60">Через сколько погибли в первом рейде</p>
                  <div className="mt-2">
                    <HBars color="#f87171" rows={g.firstRaids.deathTime} />
                  </div>
                  {g.firstRaids.killers.length ? (
                    <p className="mt-3 text-xs leading-relaxed text-white/55">
                      Кто убил новичков:{" "}
                      {g.firstRaids.killers.map((k) => `${KILLER_GROUP_LABEL[k.label as KillerGroup] ?? k.label} ${n(k.value)}`).join(" · ")}
                    </p>
                  ) : null}
                  <p className="mt-2 text-xs leading-relaxed text-white/40">
                    Первый рейд — первый завершённый выход этого id; у аккаунта, зарегистрированного из гостя, первым считается
                    рейд гостя. Время — на карте до выхода (on_map_ms).
                  </p>
                </>
              )}
            </Panel>

            <Panel title="Кто убивает игроков" aside="PlayerExitReport.killedBy">
              {g.killerGroups.length === 0 ? (
                <p className="text-sm text-white/50">Смертей за период нет.</p>
              ) : (
                <>
                  <ul className="space-y-1.5 text-sm">
                    {g.killerGroups.map((k) => (
                      <li key={k.group} className="flex items-center gap-2">
                        <span className="inline-block h-2.5 w-2.5 rounded-sm" style={{ background: KILLER_COLOR[k.group] }} aria-hidden />
                        <span className="flex-1 text-white/75">{KILLER_GROUP_LABEL[k.group]}</span>
                        <span className="tabular-nums">{n(k.n)}</span>
                        <span className="w-12 text-right text-xs tabular-nums text-white/45">{pct(k.n, g!.totals.dead)}</span>
                      </li>
                    ))}
                  </ul>
                  {g.topKillers.length ? (
                    <>
                      <p className="mt-4 text-xs font-semibold text-white/60">Топ убийц (NPC — по имени, игроки — по нику)</p>
                      <div className="mt-2">
                        <HBars
                          color="#c8a3ff"
                          rows={g.topKillers.map((k) => ({ label: `${k.name}`, value: k.n, note: KILLER_GROUP_LABEL[k.group] }))}
                        />
                      </div>
                    </>
                  ) : null}
                  {g.deathsNoKiller ? (
                    <p className="mt-3 text-xs text-white/45">Без данных об убийце (старые отчёты сервера): {n(g.deathsNoKiller)}.</p>
                  ) : null}
                </>
              )}
            </Panel>

            <Panel title="Выход с картой по уровню" aside="уровень на старте рейда">
              {g.byLevel.length === 0 ? (
                <p className="text-sm text-white/50">Нет выходов за период.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[22rem] text-sm">
                    <thead>
                      <tr className="text-left text-xs text-white/45">
                        <th className="py-1.5 font-normal">Уровень</th>
                        <th className="py-1.5 text-right font-normal">Входов</th>
                        <th className="py-1.5 text-right font-normal">Вышли</th>
                        <th className="py-1.5 text-right font-normal">Погибли</th>
                        <th className="py-1.5 text-right font-normal">MIA</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/10">
                      {g.byLevel.map((r) => (
                        <tr key={r.band}>
                          <td className="py-1.5">{r.band}</td>
                          <td className="py-1.5 text-right tabular-nums">{n(r.total)}</td>
                          <td className="py-1.5 text-right font-semibold tabular-nums text-zooa-lime">{pct(r.extract, r.total)}</td>
                          <td className="py-1.5 text-right tabular-nums text-red-300">{pct(r.dead, r.total)}</td>
                          <td className="py-1.5 text-right tabular-nums text-amber-300">{pct(r.mia, r.total)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Panel>

            <Panel title="Боссы" aside="raids · raid_exits.boss_kills">
              <SeriesBars
                title="Убийства боссов по дням"
                days={g.dayKeys}
                caption={caption}
                series={[{ label: "Убито боссов (у игроков в отчётах)", color: "#f87171", values: g.bosses.killsByDay }]}
              />
              {g.bosses.byKind.length ? (
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full min-w-[20rem] text-sm">
                    <thead>
                      <tr className="text-left text-xs text-white/45">
                        <th className="py-1.5 font-normal">Босс</th>
                        <th className="py-1.5 text-right font-normal">Появился</th>
                        <th className="py-1.5 text-right font-normal">Убит</th>
                        <th className="py-1.5 text-right font-normal">Игроком</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-white/10">
                      {g.bosses.byKind.map((b) => (
                        <tr key={b.kind}>
                          <td className="py-1.5">{b.kind}</td>
                          <td className="py-1.5 text-right tabular-nums">{n(b.spawned)}</td>
                          <td className="py-1.5 text-right tabular-nums">
                            {n(b.killed)} <span className="text-xs text-white/40">{pct(b.killed, b.spawned)}</span>
                          </td>
                          <td className="py-1.5 text-right tabular-nums">{n(b.byRaider)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="mt-3 text-sm text-white/50">Событийных боссов за период не было.</p>
              )}
            </Panel>

            <Panel title="Убийства NPC за рейд" aside={g.npc.avg === null ? "нет выходов" : `в среднем ${g.npc.avg.toFixed(2)}`}>
              <SeriesBars
                title="Среднее убийств NPC за рейд по дням"
                mode="group"
                days={g.dayKeys}
                caption={caption}
                showTotals={false}
                fmt={(v) => v.toFixed(2)}
                series={[{ label: "NPC за рейд (среднее)", color: "#fbbf24", values: g.npc.perRaidByDay }]}
              />
              <p className="mt-3 text-xs font-semibold text-white/60">Распределение: убийств NPC за один рейд</p>
              <div className="mt-2">
                <HBars color="#fbbf24" rows={g.npc.dist} />
              </div>
            </Panel>

            <Panel title="Нагрузка: час × день недели" aside="входы, UTC" className="lg:col-span-2">
              <Heatmap grid={g.heat} rows={WEEKDAYS} title="Входы по часам и дням недели (UTC)" />
              <p className="mt-2 text-xs text-white/45">
                Входы на карту (raid_entries) за {period.days} дн., сумма по дню недели. Наведи на клетку — точное число.
              </p>
            </Panel>

            <Panel title="Шарды и циклы" aside="raids kind = world" className="lg:col-span-2">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
                <Tile label="Циклов (карт)" value={n(g.occupancy.cycles)} sub={`${n(g.occupancy.shardCycles)} шард-циклов`} />
                <Tile
                  label="Шардов на цикл"
                  value={g.occupancy.avgShardsPerCycle === null ? "—" : g.occupancy.avgShardsPerCycle.toFixed(2)}
                  sub={`максимум ${n(g.occupancy.maxShards)}`}
                />
                <Tile
                  label="Игроков на шард"
                  value={g.occupancy.avgPlayersPerShard === null ? "—" : g.occupancy.avgPlayersPerShard.toFixed(2)}
                  sub="разных id за цикл"
                />
                <Tile label="Пустые шард-циклы" value={n(g.occupancy.emptyShardCycles)} sub={pct(g.occupancy.emptyShardCycles, g.occupancy.shardCycles)} />
              </div>
              <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
                <div>
                  <p className="text-xs font-semibold text-white/60">Игроков на шарде за цикл</p>
                  <div className="mt-2">
                    <HBars color="#38bdf8" rows={g.occupancy.fill} />
                  </div>
                </div>
                <SeriesBars
                  title="Максимум шардов в цикле по дням"
                  mode="group"
                  days={g.dayKeys}
                  caption={caption}
                  showTotals={false}
                  series={[{ label: "Шардов в самом людном цикле", color: "#38bdf8", values: g.occupancy.maxShardsByDay }]}
                />
              </div>
            </Panel>
          </div>
        </>
      )}
    </div>
  );
}
