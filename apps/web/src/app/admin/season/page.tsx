import Link from "next/link";
import { db } from "@/db/client";
import { requireAdminPage } from "@/lib/admin/server";
import { isIntegrityWriter } from "@/lib/integrity/audit";
import { PLAYER_HOLDS, storedManifest } from "@/lib/season/final";
import { payoutsAdminView } from "@/lib/season/payout";
import { HOLD_MESSAGE, endSeason, explorerCluster, payoutChainConfig, rpcLabel } from "@/lib/season/payout-route";
import { reviewState } from "@/lib/season/review";
import { spoilsPayConfig } from "@/lib/spoils-pay/config";
import { formatBase } from "@/lib/spoils-pay/rules";
import { Panel, Segmented, Tile } from "../ui";
import { CheckMark, Finalize, HoldToggle, PayoutSteps, RemoveGuild, ReviewSteps } from "./actions";

export const dynamic = "force-dynamic";

const TABS = [
  ["review", "Проверка"],
  ["final", "Final"],
  ["payouts", "Выплаты"],
] as const;
type Tab = (typeof TABS)[number][0];

const CHECK_TITLE: Record<string, string> = {
  flags: "Флаги закрыты",
  eligibility: "Право получателей (Z-1…Z-7)",
  links: "Нет связанных среди получателей",
  score_mix: "Состав очков против медианы",
  pvp: "PvP: жертвы",
  resources: "Ресурсы (P-4)",
  replays: "Реплеи топ-3",
  bot_telemetry: "Телеметрия ботов",
  membership: "Журнал членства 30 дней",
  payout: "Выплата: адреса, хэш, фонд",
};

const STATUS_CLS: Record<string, string> = {
  draft: "bg-white/10 text-white/70",
  approved: "bg-sky-500/20 text-sky-200",
  sent: "bg-emerald-500/20 text-emerald-200",
  held: "bg-amber-400/15 text-amber-200",
  returned: "bg-white/5 text-white/40",
};

const PHASE_TEXT: Record<string, string> = {
  live: "сезон идёт",
  grace: "окно доната (T…T+24 ч)",
  review: "проверка (T+1…T+5)",
  provisional: "Provisional, апелляции 72 ч",
  final: "Final",
};

const date = (iso: string | null | undefined) => (iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "—");

/**
 * /admin/season (WP-16, GS §7.4–§7.6): the season that ended last — its review (the checklist of the top 10 with the
 * data next to each item, removals by Z-9 or A-14), the Provisional and the Final (manifest hashes and the fund), the
 * payouts (approval after the sanctions screening, holds, unsigned batches for Vlad's wallet, signatures). Every admin
 * reads; only INTEGRITY_WRITERS write, each write an admin_audit row.
 */
export default async function AdminSeasonPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const admin = await requireAdminPage();
  const sp = await searchParams;
  const tab: Tab = (TABS.find(([k]) => k === sp.tab)?.[0] ?? "review") as Tab;
  const writer = isIntegrityWriter(admin);
  const now = Date.now();
  const season = await endSeason(db, now, typeof sp.season === "string" ? sp.season : null);
  if (!season) {
    return (
      <div className="space-y-4">
        <h1 className="text-2xl font-bold md:text-3xl">Конец сезона</h1>
        <p className="text-sm text-white/60">Ни один сезон с датой конца ещё не закончился.</p>
      </div>
    );
  }
  const review = await reviewState(db, season, now);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold md:text-3xl">Конец сезона · {season.name}</h1>
        <p className="mt-2 max-w-[75ch] text-sm leading-relaxed text-white/60">
          Проверка, Provisional, Final и выплаты (GS §7). Сервер только готовит неподписанные транзакции — подписывает и
          отправляет Влад своим кошельком; ключа на сервере нет. {writer ? "У вас есть право записи." : "Только просмотр: запись — у INTEGRITY_WRITERS."}
        </p>
      </div>
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile label="Фаза" value={PHASE_TEXT[review.phase] ?? review.phase} />
        <Tile label="Конец (T)" value={date(review.timeline?.endsAt)} />
        <Tile label="Provisional с" value={date(review.timeline?.provisionalAt)} />
        <Tile label="Final с" value={date(review.timeline?.finalAt)} />
      </div>
      {/* The tabs keep the season of the page (an older season's payouts stay reachable after the next one ends). */}
      <Segmented
        label="Раздел"
        items={TABS.map(([k, t]) => ({ href: `/admin/season?tab=${k}&season=${encodeURIComponent(season.pointsId)}`, text: t, active: k === tab }))}
      />
      {tab === "review" ? <ReviewTab seasonId={season.pointsId} review={review} writer={writer} /> : null}
      {tab === "final" ? <FinalTab seasonId={season.pointsId} writer={writer} complete={review.complete} /> : null}
      {tab === "payouts" ? <PayoutsTab seasonId={season.pointsId} writer={writer} /> : null}
    </div>
  );
}

function ReviewTab({ seasonId, review, writer }: { seasonId: string; review: Awaited<ReturnType<typeof reviewState>>; writer: boolean }) {
  return (
    <div className="space-y-4">
      <Panel title={`Чек-лист топ-10 · ${review.complete ? "заполнен" : "не заполнен"}`} aside={writer ? <ReviewSteps seasonId={seasonId} phase={review.phase} results={review.results} /> : null}>
        {review.guilds.length === 0 ? <p className="text-sm text-white/60">Черновика ещё нет (T+24 ч).</p> : null}
        <div className="space-y-4">
          {review.guilds.map((g) => (
            <div key={g.guildId} className="rounded-xl border border-white/10 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-sm font-semibold">
                  #{g.place} [{g.tag}] {g.name} · {g.score.toLocaleString("en-US")} {g.complete ? "· ✓" : ""}
                </div>
                {writer ? <RemoveGuild seasonId={seasonId} guildId={g.guildId} removed={false} /> : null}
              </div>
              <ul className="mt-2 space-y-1.5">
                {g.checks.map((c) => (
                  <li key={c.key} className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="w-6 text-white/40">{c.n}.</span>
                    <span className={`min-w-[12rem] font-semibold ${c.mark ? (c.mark.ok ? "text-emerald-300" : "text-red-300") : "text-white/80"}`}>
                      {c.mark ? (c.mark.ok ? "✓ " : "✗ ") : ""}
                      {CHECK_TITLE[c.key] ?? c.key}
                    </span>
                    <span className="min-w-0 flex-1 break-words text-white/50">{c.info}</span>
                    {c.mark ? <span className="text-white/40">{c.mark.by} · {date(c.mark.at)}{c.mark.note ? ` · ${c.mark.note}` : ""}</span> : null}
                    {writer ? <CheckMark seasonId={seasonId} guildId={g.guildId} check={c.key} /> : null}
                    {c.key === "replays" && g.sessions.length ? (
                      <span className="flex w-full flex-wrap gap-1.5 pl-8">
                        {g.sessions.map((x) => (
                          <Link
                            key={x.matchId}
                            href={`/admin/replays/${x.matchId}`}
                            className="inline-flex min-h-[32px] items-center rounded bg-white/5 px-2 font-mono text-sky-200 hover:bg-white/10"
                          >
                            {x.pick === "top" ? "доходная" : "случайная"} {x.matchId.slice(0, 8)} · {x.points.toLocaleString("en-US")} · {x.pinned ? "закреплён" : "не закреплён"}
                          </Link>
                        ))}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      </Panel>
      <Panel title="Сняты с призов">
        {review.removed.length === 0 ? <p className="text-sm text-white/60">Нет.</p> : null}
        <ul className="space-y-1.5 text-sm">
          {review.removed.map((r) => (
            <li key={r.guildId} className="flex flex-wrap items-center gap-2">
              [{r.tag}] Removed: rule {r.rule} {r.note ? <span className="text-white/50">· {r.note}</span> : null}
              {writer ? <RemoveGuild seasonId={seasonId} guildId={r.guildId} removed /> : null}
            </li>
          ))}
        </ul>
      </Panel>
      <Panel title="Сестринские пары Z-9 (подтверждённые)">
        {review.sisters.length === 0 ? <p className="text-sm text-white/60">Нет.</p> : null}
        <ul className="space-y-1 text-sm">
          {review.sisters.map((s) => (
            <li key={`${s.a}:${s.b}`}>
              [{s.tagA}] — [{s.tagB}] {s.removes ? `→ снимается ${s.removes === s.a ? s.tagA : s.tagB}` : ""}
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}

async function FinalTab({ seasonId, writer, complete }: { seasonId: string; writer: boolean; complete: boolean }) {
  const [fin, prov] = await Promise.all([storedManifest(db, { pointsId: seasonId }, "final"), storedManifest(db, { pointsId: seasonId }, "provisional")]);
  const show = (title: string, m: typeof fin) => (
    <Panel title={title}>
      {m ? (
        <div className="space-y-1 text-sm">
          <div className="break-all font-mono text-xs text-white/70">sha256 {m.sha256}</div>
          <div>Фонд: {formatBase(m.fundBase)} SPOILS · выплачивается {formatBase(BigInt(m.body.totals.paid))} · в фонд следующего сезона {formatBase(BigInt(m.body.totals.unallocated))}</div>
          {m.body.fundSources ? (
            <div className="text-xs text-white/60">
              Из чего: взносы сезона {formatBase(BigInt(m.body.fundSources.pool))}
              {m.body.fundSources.carry.map((c) => (
                <span key={c.seasonId}>
                  {" "}
                  · перенос из {c.seasonId}: остатки {formatBase(BigInt(c.unallocated))}, возвраты {formatBase(BigInt(c.returned))}
                </span>
              ))}
              {" "}· добавка {formatBase(BigInt(m.body.fundSources.extra))}
            </div>
          ) : null}
          <ul className="text-xs text-white/60">
            {m.body.unallocated.map((u, k) => (
              <li key={k}>
                место {u.place || "—"}: {u.reason} {formatBase(BigInt(u.amount))}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-sm text-white/60">Ещё нет.</p>
      )}
    </Panel>
  );
  return (
    <div className="space-y-4">
      {show("Provisional", prov)}
      {show("Final", fin)}
      {writer && !fin ? (
        <Panel title="Final">
          <p className="mb-2 text-xs text-white/60">
            С T+8 д и через 72 ч после Provisional, без открытых апелляций; манифест считается дважды (одинаковый хэш),
            сумма ≤ фонда. {complete ? "" : "Чек-лист не заполнен."}
          </p>
          <Finalize seasonId={seasonId} />
        </Panel>
      ) : null}
    </div>
  );
}

async function PayoutsTab({ seasonId, writer }: { seasonId: string; writer: boolean }) {
  const v = await payoutsAdminView(db, { pointsId: seasonId });
  const cfg = payoutChainConfig();
  const pay = spoilsPayConfig();
  // Holds that wait for Vlad never expire (final.ts expirePayouts: only the player's holds do).
  const yours = v.rows.filter((r) => r.status === "held" && !(PLAYER_HOLDS as readonly string[]).includes(r.holdReason ?? ""));
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        {Object.entries(v.totals).map(([k, t]) => (
          <Tile key={k} label={k} value={String(t.count)} sub={`${t.spoils} SPOILS`} />
        ))}
      </div>
      <Panel title="Цепь">
        <p className="text-xs text-white/60">
          RPC {rpcLabel(cfg.rpcUrl)} ({explorerCluster(cfg.rpcUrl)}) · фонд {pay.wallets?.pool ?? "не задан"} · коллекция NFT {cfg.collection ?? "не задана"} · authority {cfg.authority ?? "не задан"}
        </p>
      </Panel>
      {yours.length ? (
        <Panel title={`Ждут вашей проверки (${yours.length})`}>
          <p className="text-xs text-white/60">
            Эти удержания не истекают сами: игрок не теряет приз из-за поздней проверки. Снимите удержание после проверки или
            верните строку в фонд с причиной.
          </p>
          <ul className="mt-1 space-y-0.5 text-xs text-amber-200/80">
            {yours.map((r) => (
              <li key={r.id}>
                #{r.id} [{r.tag}] {r.nickname} · {r.kind} · {HOLD_MESSAGE[r.holdReason ?? ""] ?? r.holdReason}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
      {writer ? (
        <Panel title="Действия">
          <PayoutSteps seasonId={seasonId} rows={v.rows.map((r) => ({ id: r.id, kind: r.kind, status: r.status }))} />
        </Panel>
      ) : null}
      <Panel title={`Выплаты (${v.rows.length})`}>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-xs">
            <thead className="text-white/50">
              <tr>
                <th className="py-1 pr-2">id</th>
                <th className="pr-2">Место</th>
                <th className="pr-2">Гильдия · ник</th>
                <th className="pr-2">Вид</th>
                <th className="pr-2">Сумма</th>
                <th className="pr-2">Статус</th>
                <th className="pr-2">Куда</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {v.rows.map((r) => (
                <tr key={r.id} className="border-t border-white/5">
                  <td className="py-1 pr-2 text-white/50">{r.id}</td>
                  <td className="pr-2">{r.place}</td>
                  <td className="pr-2">
                    [{r.tag}] {r.nickname}
                  </td>
                  <td className="pr-2">{r.kind === "nft" ? `nft ${r.mint?.tier ?? ""}` : r.kind}</td>
                  <td className="pr-2">{r.kind === "spoils" ? `${r.amount} (${r.sharePct}%)` : "—"}</td>
                  <td className="pr-2">
                    <span className={`rounded px-1.5 py-0.5 ${STATUS_CLS[r.status] ?? ""}`}>{r.status}</span>
                    {r.holdReason ? <span className="ml-1 text-amber-200/80" title={HOLD_MESSAGE[r.holdReason] ?? undefined}>{r.holdReason}</span> : null}
                    {r.walletChecked ? <span className="ml-1 text-emerald-300/70" title={`кошелёк ${r.walletChecked} проверен вручную`}>проверен</span> : null}
                  </td>
                  <td className="max-w-[12rem] truncate pr-2 font-mono text-white/50">{r.kind === "nft" ? (r.mint?.owner ?? "—") : (r.dest ?? "—")}</td>
                  <td>
                    {writer && (r.status === "draft" || r.status === "held" || r.status === "approved") ? (
                      <HoldToggle seasonId={seasonId} id={r.id} held={r.status === "held"} returnable={r.kind !== "cosmetic" && r.status !== "approved"} />
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </div>
  );
}
