import Link from "next/link";
import { notFound } from "next/navigation";
import { db } from "@/db/client";
import { KILLER_GROUP_LABEL, calendarWeeks, killerGroup } from "@/lib/admin/buckets";
import { CARD_CALENDAR_DAYS, playerCard, type PlayerCard } from "@/lib/admin/players";
import { requireAdminPage } from "@/lib/admin/server";
import { ActivityCalendar, HBars, Panel, Tile, utcText } from "../../ui";

export const dynamic = "force-dynamic";

const n = (v: number | null | undefined) => (v === null || v === undefined ? "—" : Math.round(v).toLocaleString("ru-RU"));

const EXIT: Record<string, { text: string; cls: string }> = {
  extract: { text: "вышел", cls: "text-zooa-lime" },
  dead: { text: "погиб", cls: "text-red-300" },
  mia: { text: "MIA", cls: "text-amber-300" },
  timeout: { text: "таймаут", cls: "text-white/50" },
};

const ITEM_STATE: Record<string, string> = {
  in_stash: "На складе",
  listed: "Выставлены",
  in_raid: "В рейде",
  lost_pool: "Пул потерь",
  treasury: "Казна",
  destroyed: "Уничтожены",
  onchain: "В кошельке (on-chain)",
};

const minutes = (ms: number | null) => (ms === null ? "—" : `${Math.floor(ms / 60_000)}:${String(Math.floor((ms % 60_000) / 1000)).padStart(2, "0")}`);

/** /admin/players/:id: the read-only card of one account or guest id (lib/admin/players.ts playerCard). */
export default async function AdminPlayerPage({ params }: { params: Promise<{ id: string }> }) {
  await requireAdminPage();
  const { id } = await params;
  let c: PlayerCard | null = null;
  try {
    c = await playerCard(db, id);
  } catch (e) {
    console.error("[admin] player card failed", e);
    return <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Карточка не загрузилась, см. логи сервера.</p>;
  }
  if (!c) notFound();
  const p = c.profile;
  const counts = new Map(c.activity.days.map((d) => [d.day, d.n]));
  const weeks = calendarWeeks(c.activity.firstDay, c.activity.lastDay, counts);
  const activeDays = c.activity.days.filter((d) => d.n > 0).length;
  const exits = (k: string) => c!.raids.byExit.find((e) => e.exit === k)?.n ?? 0;
  const exitTotal = c.raids.byExit.reduce((s, e) => s + e.n, 0);

  return (
    <div className="space-y-6">
      <div>
        <Link href="/admin/players" className="text-sm text-white/55 underline decoration-white/25 underline-offset-2 hover:text-white">
          ← Игроки
        </Link>
        <div className="mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="break-all text-2xl font-bold md:text-3xl">{p.nickname ?? `Гость ${c.id.slice(0, 8)}`}</h1>
          {c.guest ? <Badge cls="bg-white/[0.08] text-white/60">гость</Badge> : null}
          {p.admin ? <Badge cls="bg-amber-400/15 text-amber-300">админ</Badge> : null}
          {c.internal ? <Badge cls="bg-amber-400/15 text-amber-300">не в метриках</Badge> : null}
        </div>
        <p className="mt-1 break-all font-mono text-xs text-white/40">
          {c.id} · JSON: /api/admin/players/{c.id}
        </p>
      </div>

      <section className="grid grid-cols-2 gap-3 md:grid-cols-6">
        <Tile label="Уровень" value={c.guest ? "—" : String(p.level)} sub={c.guest ? "гость" : `${n(p.xp)} XP`} />
        <Tile label="Рейды" value={n(c.raids.total)} sub={`активных дней за ${CARD_CALENDAR_DAYS}: ${activeDays}`} />
        <Tile label="Вышли с картой" value={exitTotal ? `${Math.round((exits("extract") / exitTotal) * 100)}%` : "—"} sub={`${n(exits("extract"))} из ${n(exitTotal)}`} tone="text-zooa-lime" />
        <Tile label="PvP-убийства" value={n(c.raids.pvpKills)} sub={`ранговых ${n(c.raids.pvpRanked)}`} />
        <Tile label="CR" value={n(p.credits)} sub={c.guest ? "у гостя нет баланса" : "баланс"} tone="text-amber-300" />
        <Tile label="SPOILS" value={c.spoils.balance ?? "—"} sub={c.spoils.balanceAt ? `прочитано ${utcText(c.spoils.balanceAt)}` : "не читался"} />
      </section>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Профиль">
          <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-4 gap-y-1.5 text-sm">
            <Row k="С нами с">{utcText(p.createdAt)}</Row>
            {!c.guest ? <Row k="Рейдов в отчётах">{n(p.matchesPlayed)}</Row> : null}
            <Row k="iDos">{p.idosUserId ? <span className="break-all font-mono text-xs">{p.idosUserId}</span> : "нет"}</Row>
            <Row k="Кошелёк">{p.wallet ? `${p.wallet} · привязан ${utcText(p.walletLinkedAt)}` : "не привязан"}</Row>
            <Row k="Seeker">{p.seeker ? `${p.seeker.sgt ? "SGT есть" : "SGT нет"} · ${p.seeker.skr ? "SKR есть" : "SKR нет"}` : "—"}</Row>
            {p.mergedInto ? (
              <Row k="Объединён в">
                <PlayerLink id={p.mergedInto.id} label={p.mergedInto.nickname} />
              </Row>
            ) : null}
            {p.mergedFrom.length ? (
              <Row k="Влиты сюда">
                {p.mergedFrom.map((m, i) => (
                  <span key={m.id}>
                    {i ? ", " : ""}
                    <PlayerLink id={m.id} label={m.nickname} />
                  </span>
                ))}
              </Row>
            ) : null}
            {p.guestOrigin ? (
              <Row k="Пришёл из гостя">
                <PlayerLink id={p.guestOrigin} label={`гость ${p.guestOrigin.slice(0, 8)}`} />
              </Row>
            ) : null}
            {p.registeredAs ? (
              <Row k="Зарегистрировался как">
                <PlayerLink id={p.registeredAs.id} label={p.registeredAs.nickname} />
              </Row>
            ) : null}
            {p.title || p.skin ? <Row k="Косметика">{[p.title, p.skin].filter(Boolean).join(" · ")}</Row> : null}
            <Row k="Друзья / пати">
              {n(c.social.friends)} друзей{c.social.pending ? ` (+${n(c.social.pending)} заявок)` : ""} ·{" "}
              {c.social.partySize ? `в пати из ${c.social.partySize}${c.social.partyLeader ? ", лидер" : ""}` : "не в пати"}
            </Row>
          </dl>
        </Panel>

        <Panel title="Активность" aside={`входы по UTC-дням, ${CARD_CALENDAR_DAYS} дней`}>
          <ActivityCalendar weeks={weeks} title="Календарь активности" />
          <p className="mt-2 text-xs text-white/45">
            Исходы за всё время: {c.raids.byExit.length ? c.raids.byExit.map((e) => `${EXIT[e.exit]?.text ?? e.exit} ${n(e.n)}`).join(" · ") : "нет"}
            {c.raids.carried ? ` · перенесено из гостя ${n(c.raids.carried)}` : ""}
          </p>
        </Panel>
      </div>

      <Panel title="Рейды" aside={`последние ${c.raids.recent.length}`}>
        {c.raids.recent.length === 0 ? (
          <p className="text-sm text-white/50">Рейдов нет.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[48rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-white/45">
                  <th className="py-1.5 pr-2 font-normal">Вход</th>
                  <th className="py-1.5 pr-2 font-normal">Исход</th>
                  <th className="py-1.5 text-right font-normal">На карте</th>
                  <th className="py-1.5 text-right font-normal">Убийств</th>
                  <th className="py-1.5 text-right font-normal">NPC</th>
                  <th className="py-1.5 text-right font-normal">CR</th>
                  <th className="py-1.5 text-right font-normal">XP</th>
                  <th className="py-1.5 pl-3 font-normal">Реплей</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {c.raids.recent.map((r) => {
                  const e = r.exit ? EXIT[r.exit] : null;
                  return (
                    <tr key={r.entryId} className="align-top">
                      <td className="whitespace-nowrap py-1.5 pr-2 text-white/70">
                        {utcText(r.enteredAt)}
                        <span className="ml-1.5 text-xs text-white/35">{r.freeKit ? "базовый набор" : "своё снаряжение"}</span>
                      </td>
                      <td className="py-1.5 pr-2">
                        {r.exit ? (
                          <span className={e?.cls}>{e?.text ?? r.exit}</span>
                        ) : (
                          <span className="text-white/45">{r.status === "active" ? "на карте" : r.status === "voided" ? "отменён" : r.status}</span>
                        )}
                        {r.exit === "dead" && (r.killedBy || r.killedByRole) ? (
                          <span className="ml-1.5 text-xs text-white/45">
                            {KILLER_GROUP_LABEL[killerGroup(r.killedByRole, r.killedBy)]}
                            {r.killedBy ? `: ${r.killedBy}` : ""}
                          </span>
                        ) : null}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{minutes(r.onMapMs)}</td>
                      <td className="py-1.5 text-right tabular-nums">{n(r.kills)}</td>
                      <td className="py-1.5 text-right tabular-nums">
                        {n(r.npcKills)}
                        {r.bossKills ? <span className="ml-1 text-xs text-red-300">+{r.bossKills} босс</span> : null}
                      </td>
                      <td className="py-1.5 text-right tabular-nums">{n(r.credits)}</td>
                      <td className="py-1.5 text-right tabular-nums">{n(r.xp)}</td>
                      <td className="py-1.5 pl-3">
                        {r.hasReplay ? (
                          <Link href={`/admin/replays/${r.matchId}`} className="text-sky-300 underline decoration-sky-300/30 underline-offset-2 hover:decoration-sky-300">
                            открыть
                          </Link>
                        ) : (
                          <span className="text-white/30">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="CR: последние движения" aside="credit_ledger">
          {c.credits.length === 0 ? (
            <p className="text-sm text-white/50">Движений CR нет.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[22rem] text-sm">
                <tbody className="divide-y divide-white/10">
                  {c.credits.map((x, i) => (
                    <tr key={`${x.reason}:${x.refId}:${i}`}>
                      <td className="whitespace-nowrap py-1.5 pr-2 text-xs text-white/50">{utcText(x.at)}</td>
                      <td className="py-1.5 pr-2">{x.reason}</td>
                      <td className={`py-1.5 text-right tabular-nums ${x.delta >= 0 ? "text-emerald-300" : "text-pink-300"}`}>
                        {x.delta >= 0 ? "+" : "−"}
                        {n(Math.abs(x.delta))}
                      </td>
                      <td className="py-1.5 text-right tabular-nums text-white/50">{n(x.balanceAfter)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Panel>

        <Panel title="Вещи" aside={`стаки на складе: ${n(c.stash)} шт.`}>
          {c.items.length ? (
            <HBars rows={c.items.map((s) => ({ label: ITEM_STATE[s.state] ?? s.state, value: s.n, note: s.state }))} />
          ) : (
            <p className="text-sm text-white/50">Вещей нет.</p>
          )}
        </Panel>

        <Panel title="SPOILS-награды" aside="spoils_grants">
          {c.spoils.recent.length === 0 ? (
            <p className="text-sm text-white/50">Наград SPOILS нет.</p>
          ) : (
            <>
              <p className="mb-2 text-xs text-white/55">{c.spoils.byStatus.map((s) => `${s.status} ${n(s.n)}`).join(" · ")}</p>
              <ul className="divide-y divide-white/10 text-sm">
                {c.spoils.recent.map((g) => (
                  <li key={g.grantId} className="flex flex-wrap justify-between gap-2 py-1.5">
                    <span>
                      {g.day} · {g.questSlot ? `задание дня №${g.questSlot}` : g.grantId.split(":")[1] ?? "соцзадание"}
                    </span>
                    <span className="text-white/60">
                      {g.status}
                      {g.amountHint !== null ? ` · ${n(g.amountHint)}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </>
          )}
        </Panel>

        <Panel title="Задания и Alpha Pass">
          <p className="text-sm text-white/75">
            Дневных заданий выполнено: <b className="tabular-nums">{n(c.quests.done)}</b> (за 7 дней {n(c.quests.done7d)}) · Alpha Pass:{" "}
            <b className="tabular-nums">{n(c.pass.ap)} AP</b>, уровень {c.pass.tier}
          </p>
          {c.quests.slots.length ? (
            <ul className="mt-3 space-y-1 text-sm">
              {c.quests.slots.map((s) => (
                <li key={s.slot} className="flex justify-between gap-2">
                  <span className={s.done ? "text-white/45 line-through" : "text-white/80"}>{s.label}</span>
                  <span className="tabular-nums text-white/55">
                    {s.progress}/{s.need}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {c.pass.bySource.length ? (
            <p className="mt-3 text-xs text-white/55">{c.pass.bySource.map((s) => `${s.source}: ${n(s.awards)} · ${n(s.ap)} AP`).join(" · ")}</p>
          ) : null}
          {c.pass.unlocks.length ? (
            <p className="mt-2 text-xs text-white/55">Награды: {c.pass.unlocks.map((u) => `${u.rewardId} (${u.source})`).join(", ")}</p>
          ) : null}
        </Panel>

        <Panel title="Баг-репорты" aside={`${c.bugs.length}`}>
          {c.bugs.length === 0 ? (
            <p className="text-sm text-white/50">Отчётов нет.</p>
          ) : (
            <ul className="divide-y divide-white/10">
              {c.bugs.map((b) => (
                <li key={b.id} className="py-2 text-sm">
                  <p className="text-xs text-white/45">
                    #{b.id} · {utcText(b.createdAt)} · {b.status}
                  </p>
                  <p className="mt-1 whitespace-pre-wrap break-words text-white/85">{b.text}</p>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Опрос альфы" aside={c.survey ? utcText(c.survey.at) : undefined}>
          {c.survey ? (
            <dl className="space-y-2 text-sm">
              {c.survey.answers.map((a) => (
                <div key={a.q}>
                  <dt className="text-xs text-white/45">{a.q}</dt>
                  <dd className="break-words text-white/85">{a.a}</dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="text-sm text-white/50">Не отвечал.</p>
          )}
        </Panel>
      </div>
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <>
      <dt className="text-white/45">{k}</dt>
      <dd className="min-w-0 text-white/85">{children}</dd>
    </>
  );
}

function PlayerLink({ id, label }: { id: string; label: string }) {
  return (
    <Link href={`/admin/players/${id}`} className="underline decoration-white/30 underline-offset-2 hover:decoration-white">
      {label}
    </Link>
  );
}

function Badge({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={`rounded px-1.5 py-0.5 text-[0.65rem] font-semibold ${cls}`}>{children}</span>;
}
