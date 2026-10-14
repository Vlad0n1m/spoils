import Link from "next/link";
import { db } from "@/db/client";
import type { InvariantRunRow } from "@/db/schema";
import { adminEconomyExtra, type AdminEconomyExtra } from "@/lib/admin/economy";
import { latestInvariantRuns } from "@/lib/admin/invariants";
import { adminMetrics } from "@/lib/admin/metrics";
import { parsePeriod } from "@/lib/admin/period";
import { requireAdminPage } from "@/lib/admin/server";
import type { AdminKpi, AdminMetrics, KpiStatus } from "@/lib/admin/types";
import { formatSpoils } from "@/lib/idos/shop-rules";
import { DayBars, HBars, Panel, PeriodBar, SeriesBars, Tile, shortDay, utcText } from "../ui";

export const dynamic = "force-dynamic";

const CR_REASON: Record<string, string> = {
  autosell: "Автопродажа хлама",
  consumables: "Барахольщик: патроны и аптечки",
  repair: "Ремонт у торговца",
  cosmetic: "CR-косметика",
  admin: "Правки админа",
  // До лута v2 (WP-3): старые строки журнала.
  giveaway: "Стартовые наборы (до лута v2)",
  bound: "Торговец: снаряжение за CR (до лута v2)",
  listing_fee: "Сборы CR-рынка (до лута v2)",
};

const ITEM_STATE: Record<string, string> = {
  in_stash: "На складах",
  listed: "Выставлены",
  in_raid: "В рейдах",
  destroyed: "Уничтожены",
  // Закрыты миграцией 033 (лут v2): здесь всегда 0, иначе красный инвариант closed_states.
  lost_pool: "Пул потерь (закрыт)",
  treasury: "Казна (закрыта)",
  onchain: "On-chain (закрыт)",
};

/** item_events.reason of a destroyed item (loot v2, HW §10.12; migration 033). */
const DESTROY_REASON: Record<string, string> = {
  break: "Сломалась при смерти",
  mia: "MIA на вайпе",
  expire: "Истёк срок тела / земли",
  armor_zero: "Броня до 0",
  wear_zero: "Износ оружия до 0",
  sweep: "Зачистка в конце карты",
  guest: "Вынес гость",
  v2_pool_closed: "Закрытие пула и казны (033)",
  v2_devnet_closed: "Закрытие devnet-рынка (033)",
};

const STATUS: Record<KpiStatus, { text: string; cls: string }> = {
  ok: { text: "норма", cls: "bg-emerald-400/15 text-emerald-300" },
  warn: { text: "вне нормы", cls: "bg-amber-400/15 text-amber-300" },
  alarm: { text: "тревога", cls: "bg-red-500/20 text-red-300" },
  none: { text: "нет данных", cls: "bg-white/[0.06] text-white/50" },
};

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");

function plural(k: number, one: string, few: string, many: string): string {
  const a = k % 100;
  const b = k % 10;
  if (a >= 11 && a <= 14) return many;
  return b === 1 ? one : b >= 2 && b <= 4 ? few : many;
}

/**
 * /admin/economy: the former /admin metrics page (online, today, the 7-day series, CR flows, items by
 * state, ALPHA_PLAN §4 KPIs; always 7 days, everyone counted), then the period sections (?days=7|30|90,
 * our own traffic out unless ?internal=1): loot v2 (the M / D regulator, finds, destroyed items,
 * legendary tokens, the public journal of steps), the P2P market in SPOILS, SPOILS grants, Alpha Pass.
 * Loot v2 (WP-3) removed the lost pool, the treasury (house) and the CR market: none is shown.
 */
export default async function AdminEconomyPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const period = parsePeriod(await searchParams);
  let m: AdminMetrics | null = null;
  let extra: AdminEconomyExtra | null = null;
  try {
    m = await adminMetrics(db);
  } catch (e) {
    console.error("[admin] metrics failed", e);
  }
  try {
    extra = await adminEconomyExtra(db, period);
  } catch (e) {
    console.error("[admin] economy failed", e);
  }
  let inv: InvariantRunRow | null | undefined;
  try {
    inv = (await latestInvariantRuns(db, 1))[0] ?? null;
  } catch (e) {
    console.error("[admin] invariant runs failed", e);
  }
  if (!m) {
    return <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Метрики не загрузились, см. логи сервера.</p>;
  }

  const days = m.days.map((d) => d.day);
  const today = m.days[m.days.length - 1]!;
  const todayExits = today.exits.extract + today.exits.dead + today.exits.mia + today.exits.timeout;
  const crInToday = today.crIn;
  const crOutToday = today.crOut;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <h1 className="text-2xl font-bold md:text-3xl">Экономика</h1>
        <p className="text-xs text-white/45">
          Окно: 7 UTC-дней с {shortDay(days[0]!)} · обновлено {utcText(m.generatedAt)} · JSON: <code>/api/admin/metrics</code>,{" "}
          <code>/api/admin/economy</code>
        </p>
      </div>

      <InvariantBanner run={inv} />

      <section aria-label="Сейчас" className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile
          label="На карте сейчас"
          value={n(m.online.total)}
          sub={`${n(m.online.registered)} зарег. · ${n(m.online.guests)} гостей`}
          tone="text-zooa-lime"
        />
        <Tile
          label={`Карта №${m.online.mapNumber}`}
          value={m.online.shards.length ? `${m.online.shards.length} ${plural(m.online.shards.length, "шард", "шарда", "шардов")}` : "не открыта"}
          sub={m.online.shards.map((s) => `#${s.shard}: ${s.registered + s.guests}`).join(" · ") || `цикл ${m.online.cycle}`}
        />
        <Tile
          label="Зависшие входы"
          value={n(m.online.staleActive)}
          sub="активные входы прошлых карт (крон void-raids)"
          tone={m.online.staleActive > 0 ? "text-amber-300" : "text-white"}
        />
        <Tile label="Вещей в базе" value={n(m.items.total)} sub={`уничтожено ${n(m.items.byState.find((s) => s.state === "destroyed")?.n ?? 0)}`} />
      </section>

      <section aria-label="Сегодня" className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Tile label="Входы сегодня" value={n(today.entries)} sub={`гостей ${n(today.entriesGuest)}`} />
        <Tile label="Выходы с картой" value={n(today.exits.extract)} sub={`из ${n(todayExits)} завершённых`} tone="text-zooa-lime" />
        <Tile label="Смерти" value={n(today.deaths)} sub={`MIA ${n(today.exits.mia)}`} tone="text-red-300" />
        <Tile label="PvP-убийства" value={n(today.pvpKills)} sub={`ранговых ${n(today.pvpRanked)}`} />
        <Tile label="CR приток / сток" value={`${n(crInToday)} / ${n(crOutToday)}`} sub="сегодня" tone="text-amber-300" />
      </section>

      <Panel title="KPI альфы" aside="ALPHA_PLAN §4 · доп. из GAME_DESIGN §22">
        <KpiTable kpis={m.kpis} />
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Входы по дням">
          <DayBars
            title="Входы по дням"
            days={days}
            series={[
              { label: "Зарегистрированные", color: "#38bdf8", values: m.days.map((d) => d.entries - d.entriesGuest) },
              { label: "Гости", color: "#64748b", values: m.days.map((d) => d.entriesGuest) },
            ]}
          />
        </Panel>
        <Panel title="Исходы по дням">
          <DayBars
            title="Исходы по дням"
            days={days}
            series={[
              { label: "Вышли", color: "#CCFF00", values: m.days.map((d) => d.exits.extract) },
              { label: "Погибли", color: "#f87171", values: m.days.map((d) => d.exits.dead) },
              { label: "MIA", color: "#fbbf24", values: m.days.map((d) => d.exits.mia) },
              ...(m.days.some((d) => d.exits.timeout) ? [{ label: "Таймаут (старые)", color: "#94a3b8", values: m.days.map((d) => d.exits.timeout) }] : []),
            ]}
          />
        </Panel>
        <Panel title="Смерти и PvP-убийства">
          <DayBars
            title="Смерти и PvP-убийства"
            mode="group"
            days={days}
            series={[
              { label: "Смерти", color: "#f87171", values: m.days.map((d) => d.deaths) },
              { label: "PvP-убийства", color: "#c8a3ff", values: m.days.map((d) => d.pvpKills) },
              { label: "из них ранговые", color: "#9945ff", values: m.days.map((d) => d.pvpRanked) },
            ]}
          />
        </Panel>
        <Panel title="CR: приток и сток">
          <DayBars
            title="CR: приток и сток"
            mode="group"
            days={days}
            series={[
              { label: "Приток", color: "#34d399", values: m.days.map((d) => d.crIn) },
              { label: "Сток", color: "#f472b6", values: m.days.map((d) => d.crOut) },
            ]}
          />
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="CR по причинам" aside="credit_ledger">
          {m.credits.byReason.length === 0 ? (
            <p className="text-sm text-white/50">За 7 дней движений CR не было.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[26rem] text-sm">
                <thead>
                  <tr className="text-left text-xs text-white/45">
                    <th className="py-1.5 font-normal">Причина</th>
                    <th className="py-1.5 text-right font-normal">Сегодня +/−</th>
                    <th className="py-1.5 text-right font-normal">7 дней +/−</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {m.credits.byReason.map((r) => (
                    <tr key={r.reason}>
                      <td className="py-1.5 pr-2">
                        {CR_REASON[r.reason] ?? r.reason} <span className="text-xs text-white/35">{r.reason}</span>
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        <span className="text-emerald-300">+{n(r.inToday)}</span> / <span className="text-pink-300">−{n(r.outToday)}</span>
                      </td>
                      <td className="py-1.5 text-right tabular-nums">
                        <span className="text-emerald-300">+{n(r.in7d)}</span> / <span className="text-pink-300">−{n(r.out7d)}</span>
                      </td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="border-t border-white/25">
                  <tr>
                    <td className="py-1.5 font-semibold">Итого за 7 дней</td>
                    <td />
                    <td className="py-1.5 text-right font-semibold tabular-nums">
                      +{n(m.credits.in7d)} / −{n(m.credits.out7d)}
                    </td>
                  </tr>
                </tfoot>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Вещи по состояниям" aside={`всего ${n(m.items.total)}`}>
          <HBars rows={m.items.byState.map((s) => ({ label: ITEM_STATE[s.state] ?? s.state, value: s.n, note: s.state }))} />
        </Panel>
      </div>

      <section aria-label="За период" className="space-y-4 border-t border-white/10 pt-6">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div>
            <h2 className="text-xl font-bold">Лут v2, рынок, SPOILS и Alpha Pass</h2>
            <p className="mt-1 text-xs text-white/45">
              {period.days} UTC-дней с {shortDay(period.dayKeys[0]!)} · {period.internal ? "наш трафик учтён" : "без админов и analytics_exclude"}
            </p>
          </div>
          <PeriodBar base="/admin/economy" days={period.days} internal={period.internal} />
        </div>
        {extra ? (
          <EconomyExtra x={extra} />
        ) : (
          <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Разделы за период не загрузились, см. логи сервера.</p>
        )}
      </section>
    </div>
  );
}

const SPOILS_STATUS: Record<string, string> = {
  pending: "ждёт отправки",
  sent: "отправлен в iDos",
  claimed: "получен",
  iou: "долг (пул пуст)",
  failed: "не прошёл",
};

const LISTING_STATUS: Record<string, string> = {
  active: "активны",
  sold: "проданы",
  cancelled: "сняты",
  expired: "истекли",
};

const PASS_SOURCE: Record<string, string> = { daily: "Дневные задания", weekly: "Недельные задания", tester: "Задания тестера" };

/** The period sections of /admin/economy (lib/admin/economy.ts). */
function EconomyExtra({ x }: { x: AdminEconomyExtra }) {
  const caption = `(за ${x.days} дн.)`;
  const mk = x.market;
  const lt = x.loot;
  const t2 = lt.regulator.find((r) => r.tier === 2);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile
          label="M/D (T2, 7 дней)"
          value={t2?.md !== null && t2?.md !== undefined ? t2.md.toFixed(2) : "—"}
          sub={`mint_mult ${t2?.mintMult ?? 1} · цель 0,8–0,95`}
          tone={t2?.md !== null && t2?.md !== undefined && (t2.md < 0.8 || t2.md > 0.95) ? "text-amber-300" : "text-zooa-lime"}
        />
        <Tile
          label="Находки"
          value={n(lt.finds.tradable + lt.finds.tradableBound + lt.finds.worn + lt.finds.field)}
          sub={`торг. ${n(lt.finds.tradable)} · Worn ${n(lt.finds.worn + lt.finds.field)}`}
        />
        <Tile label="Продажи P2P" value={n(mk.totals.sales)} sub={`${n(mk.totals.buyers)} покуп. · ${n(mk.totals.sellers)} прод.`} tone="text-zooa-lime" />
        <Tile label="SPOILS-награды" value={n(x.spoils.byReason.reduce((s, r) => s + r.n, 0))} sub={`${n(x.spoils.players)} игроков`} tone="text-amber-300" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Регулятор M/D по тирам" aside="7 дней до сейчас · HW §10.15">
          <div className="overflow-x-auto">
            <table className="w-full min-w-[26rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-white/45">
                  <th className="py-1.5 font-normal">Тир</th>
                  <th className="py-1.5 text-right font-normal">M, ¢ (шт.)</th>
                  <th className="py-1.5 text-right font-normal">D, ¢ (шт.)</th>
                  <th className="py-1.5 text-right font-normal">M/D</th>
                  <th className="py-1.5 text-right font-normal">mint_mult</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {lt.regulator.map((r) => (
                  <tr key={r.tier}>
                    <td className="py-1.5 pr-2">T{r.tier}</td>
                    <td className="py-1.5 text-right tabular-nums">
                      {n(r.mintedRv)} ({n(r.minted)})
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      {n(r.destroyedRv)} ({n(r.destroyed)})
                    </td>
                    <td className="py-1.5 text-right tabular-nums">{r.md === null ? "—" : r.md.toFixed(2)}</td>
                    <td className="py-1.5 text-right tabular-nums">{r.mintMult}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-3 text-xs leading-relaxed text-white/45">
            M — RV созданных и вынесенных находок, D — RV уничтоженных торгуемых вещей. Шаг раз в сутки (economy-daily): M/D
            выше 0,95 → ×0,95, ниже 0,8 → ×1,05, меньше 50 уничтоженных — не двигается; диапазон 0,5–1,2. На Steppe вся карта —
            T2. Легендарки за период: токенов {n(lt.legendary.tokens)}, создано {n(lt.legendary.made)}.
          </p>
          {lt.steps.length ? (
            <p className="mt-2 text-xs leading-relaxed text-white/55">
              Шаги: {lt.steps.map((st) => `${st.key} ${st.from ?? "—"} → ${st.to} (${shortDay(new Date(st.at).toISOString().slice(0, 10))})`).join(" · ")}
            </p>
          ) : null}
        </Panel>
        <Panel title="Уничтожено по причинам" aside="item_events · за период">
          {lt.destroyedByReason.length ? (
            <HBars rows={lt.destroyedByReason.map((r) => ({ label: DESTROY_REASON[r.reason] ?? r.reason, value: r.n, note: r.reason }))} />
          ) : (
            <p className="text-sm text-white/50">Ничего не уничтожено.</p>
          )}
          <p className="mt-3 text-xs leading-relaxed text-white/45">
            Находки за период: торгуемые {n(lt.finds.tradable)}, торгуемые bound (мягкий лимит, ремонт) {n(lt.finds.tradableBound)}, Worn{" "}
            {n(lt.finds.worn)}, находки поля {n(lt.finds.field)}.
          </p>
        </Panel>

        <Panel title="Рынок P2P: лоты и продажи" aside="spoils_listings">
          <SeriesBars
            title="Лоты и продажи по дням"
            mode="group"
            days={x.dayKeys}
            caption={caption}
            series={[
              { label: "Лоты", color: "#38bdf8", values: mk.lotsByDay },
              { label: "Продажи", color: "#CCFF00", values: mk.salesByDay },
            ]}
          />
        </Panel>
        <Panel title="Рынок P2P: оборот, SPOILS" aside={`комиссия ${formatSpoils(mk.totals.feeSpoils)}`}>
          <SeriesBars
            title="Оборот рынка по дням"
            days={x.dayKeys}
            caption={caption}
            fmt={(v) => formatSpoils(Math.round(v))}
            series={[{ label: "Оборот", color: "#c8a3ff", values: mk.volumeByDay }]}
          />
        </Panel>
        <Panel title="Лоты по статусу" aside="выставлены за период">
          {mk.lotStatus.length ? (
            <HBars rows={mk.lotStatus.map((s) => ({ label: LISTING_STATUS[s.status] ?? s.status, value: s.n, note: s.status }))} />
          ) : (
            <p className="text-sm text-white/50">Лотов за период нет.</p>
          )}
        </Panel>
        <Panel title="Что покупают" aside="топ-10 шаблонов">
          {mk.topTemplates.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[20rem] text-sm">
                <thead>
                  <tr className="text-left text-xs text-white/45">
                    <th className="py-1.5 font-normal">Шаблон</th>
                    <th className="py-1.5 text-right font-normal">Продаж</th>
                    <th className="py-1.5 text-right font-normal">Оборот, SPOILS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {mk.topTemplates.map((t) => (
                    <tr key={t.template}>
                      <td className="py-1.5 pr-2 font-mono text-xs">{t.template}</td>
                      <td className="py-1.5 text-right tabular-nums">{n(t.sales)}</td>
                      <td className="py-1.5 text-right tabular-nums">{formatSpoils(t.volumeSpoils)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-white/50">Продаж за период нет.</p>
          )}
        </Panel>

        <Panel title="SPOILS-награды по дням" aside="spoils_grants">
          <SeriesBars
            title="SPOILS-награды по дням"
            mode="group"
            days={x.dayKeys}
            caption={caption}
            series={[{ label: "Награды", color: "#fbbf24", values: x.spoils.grantsByDay }]}
          />
          <SeriesBars
            title="SPOILS по дням"
            days={x.dayKeys}
            caption={`${caption}, по ставке задания`}
            series={[{ label: "SPOILS", color: "#f59e0b", values: x.spoils.amountByDay }]}
          />
        </Panel>
        <Panel title="SPOILS по причинам" aside={`бюджет тайтла: дневные ${n(x.spoils.titleDaily)} · соц. ${n(x.spoils.titleSocial)}`}>
          {x.spoils.byReason.length ? (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[20rem] text-sm">
                <thead>
                  <tr className="text-left text-xs text-white/45">
                    <th className="py-1.5 font-normal">Причина</th>
                    <th className="py-1.5 text-right font-normal">Наград</th>
                    <th className="py-1.5 text-right font-normal">SPOILS</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-white/10">
                  {x.spoils.byReason.map((r) => (
                    <tr key={r.reason}>
                      <td className="py-1.5 pr-2">
                        {r.label} <span className="text-xs text-white/35">{r.reason}</span>
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{n(r.n)}</td>
                      <td className="py-1.5 text-right tabular-nums">{n(r.spoils)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-white/50">Наград SPOILS за период нет.</p>
          )}
          {x.spoils.byStatus.length ? (
            <p className="mt-3 text-xs leading-relaxed text-white/55">
              Статусы: {x.spoils.byStatus.map((s) => `${SPOILS_STATUS[s.status] ?? s.status} ${n(s.n)}`).join(" · ")}
            </p>
          ) : null}
          {x.spoils.social.length ? (
            <p className="mt-2 text-xs leading-relaxed text-white/55">
              Соцзадания (начато / выполнено): {x.spoils.social.map((s) => `${s.title} ${n(s.started)}/${n(s.done)}`).join(" · ")}
            </p>
          ) : null}
          <p className="mt-2 text-xs leading-relaxed text-white/40">
            SPOILS считаются по ставке задания (100 / 200 / 500 за 1-е / 2-е / 3-е задание дня, соцзадание — его награда), не по
            факту выплаты iDos.
          </p>
        </Panel>

        <Panel title="Alpha Pass: AP по дням" aside={`${n(x.pass.players)} игроков`}>
          <SeriesBars title="AP по дням" days={x.dayKeys} caption={caption} series={[{ label: "AP", color: "#9945ff", values: x.pass.apByDay }]} />
          {x.pass.bySource.length ? (
            <p className="mt-3 text-xs leading-relaxed text-white/55">
              {x.pass.bySource.map((s) => `${PASS_SOURCE[s.source] ?? s.source}: ${n(s.awards)} наград, ${n(s.ap)} AP`).join(" · ")}
            </p>
          ) : null}
        </Panel>
        <Panel title="Alpha Pass: уровни и награды" aside="уровни — за всё время">
          <HBars color="#9945ff" rows={x.pass.tiers.map((t) => ({ label: t.tier ? `уровень ${t.tier}` : "без уровня", value: t.n }))} />
          <p className="mt-3 text-xs leading-relaxed text-white/55">
            Разблокировки за период:{" "}
            {x.pass.unlocks.length ? x.pass.unlocks.map((u) => `${u.source} ${n(u.n)}`).join(" · ") : "нет"}
            {x.pass.unlocksByReward.length ? ` (${x.pass.unlocksByReward.slice(0, 8).map((u) => `${u.reward} ${n(u.n)}`).join(", ")})` : ""}
          </p>
        </Panel>
      </div>
    </div>
  );
}

function KpiTable({ kpis }: { kpis: AdminKpi[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[40rem] text-sm">
        <thead>
          <tr className="text-left text-xs text-white/45">
            <th className="py-1.5 font-normal">Метрика</th>
            <th className="py-1.5 text-right font-normal">Сейчас</th>
            <th className="py-1.5 pl-4 font-normal">Норма</th>
            <th className="py-1.5 font-normal">Тревога</th>
            <th className="py-1.5 font-normal">Статус</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/10">
          {kpis.map((k) => {
            const s = STATUS[k.status];
            return (
              <tr key={k.id} className="align-top">
                <td className="py-2 pr-2">
                  <span className="font-semibold">{k.label}</span>
                  {k.source === "§22" ? <span className="ml-1.5 text-[0.65rem] text-white/35">§22</span> : null}
                  <p className="mt-1 max-w-[46ch] text-xs leading-snug text-white/45">{k.note}</p>
                </td>
                <td className="py-2 text-right text-base font-bold tabular-nums">{k.value ?? <span className="text-sm font-normal text-white/40">нет данных</span>}</td>
                <td className="py-2 pl-4 tabular-nums text-white/70">{k.norm}</td>
                <td className="py-2 tabular-nums text-white/70">{k.alarm}</td>
                <td className="py-2">
                  <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-semibold ${s.cls}`}>{s.text}</span>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Latest nightly invariant check (B6), linking to /admin/invariants. */
function InvariantBanner({ run }: { run: InvariantRunRow | null | undefined }) {
  const tone =
    run === undefined || run === null
      ? "border-white/10 bg-[#141925] text-white/70"
      : run.ok
        ? "border-emerald-400/25 bg-emerald-500/10 text-emerald-100"
        : "border-red-400/40 bg-red-500/15 text-red-100";
  const text =
    run === undefined
      ? "Сверка инвариантов: не загрузилась"
      : run === null
        ? "Сверка инвариантов: прогонов ещё не было"
        : run.ok
          ? `Сверка инвариантов: всё сходится · ${utcText(run.startedAt.getTime())}`
          : `Сверка инвариантов: не сошлось ${run.failed} (${run.checks
              .filter((c) => c.status !== "ok")
              .map((c) => c.key)
              .join(", ")}) · ${utcText(run.startedAt.getTime())}`;
  return (
    <Link href="/admin/invariants" className={`flex min-h-[44px] items-center justify-between gap-3 rounded-xl border px-4 py-2 text-sm font-semibold ${tone}`}>
      <span>{text}</span>
      <span aria-hidden className="opacity-60">→</span>
    </Link>
  );
}
