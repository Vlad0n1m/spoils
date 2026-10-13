import Link from "next/link";
import { ALPHA_SURVEY } from "@extract/shared";
import { db } from "@/db/client";
import { adminFeedback, BUG_LIMIT, type AdminFeedback } from "@/lib/admin/feedback";
import { parsePeriod } from "@/lib/admin/period";
import { requireAdminPage } from "@/lib/admin/server";
import { HBars, Panel, PeriodBar, Tile, utcText } from "../ui";

export const dynamic = "force-dynamic";

const BUG_STATUS: Record<string, { text: string; cls: string }> = {
  open: { text: "открыт", cls: "bg-sky-400/15 text-sky-300" },
  accepted: { text: "принят", cls: "bg-emerald-400/15 text-emerald-300" },
  rejected: { text: "отклонён", cls: "bg-white/[0.06] text-white/50" },
};

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");

/** /admin/feedback: every bug report (read-only; reviewing stays on /admin/testers) and the alpha survey. */
export default async function AdminFeedbackPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const { internal } = parsePeriod(await searchParams);
  let f: AdminFeedback | null = null;
  try {
    f = await adminFeedback(db, internal);
  } catch (e) {
    console.error("[admin] feedback failed", e);
  }
  const count = (s: string) => f?.bugCounts.find((c) => c.status === s)?.n ?? 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold md:text-3xl">Обратная связь</h1>
          <p className="mt-1 max-w-[70ch] text-sm leading-relaxed text-white/60">
            Баг-репорты из Alpha Pass (все статусы, новые сверху) и ответы на опрос альфы. Только просмотр: принять или отклонить
            отчёт —{" "}
            <Link href="/admin/testers" className="underline decoration-white/30 underline-offset-2 hover:text-white">
              на странице «Тестеры»
            </Link>
            . JSON: <code>/api/admin/feedback</code>
          </p>
        </div>
        <PeriodBar base="/admin/feedback" internal={internal} />
      </div>

      {!f ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Данные не загрузились, см. логи сервера.</p>
      ) : (
        <>
          <section className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Tile label="Открытые баги" value={n(count("open"))} tone="text-sky-300" />
            <Tile label="Принятые" value={n(count("accepted"))} tone="text-emerald-300" />
            <Tile label="Отклонённые" value={n(count("rejected"))} />
            <Tile label="Ответов на опрос" value={n(f.survey.total)} sub={internal ? "наш трафик учтён" : "без админов и analytics_exclude"} />
          </section>

          <Panel title="Опрос альфы" aside="alpha_survey">
            {f.survey.total === 0 ? (
              <p className="text-sm text-white/50">Ответов пока нет.</p>
            ) : (
              <div className="grid grid-cols-1 gap-5 md:grid-cols-3">
                {f.survey.tallies
                  .filter((t) => t.choices.length)
                  .map((t) => (
                    <div key={t.id}>
                      <p className="text-sm font-semibold text-white/80">{t.text}</p>
                      <p className="mb-2 text-xs text-white/40">ответили {n(t.answered)}</p>
                      <HBars color="#CCFF00" rows={t.choices.map((c) => ({ label: c.choice, value: c.n }))} />
                    </div>
                  ))}
              </div>
            )}
          </Panel>

          {f.survey.answers.length ? (
            <Panel title="Ответы по игрокам" aside={`${n(f.survey.answers.length)}`}>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[40rem] text-sm">
                  <thead>
                    <tr className="text-left text-xs text-white/45">
                      <th className="py-1.5 font-normal">Игрок</th>
                      {ALPHA_SURVEY.map((q) => (
                        <th key={q.id} className="py-1.5 pr-2 font-normal">
                          {q.id}
                        </th>
                      ))}
                      <th className="py-1.5 font-normal">Когда</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-white/10 align-top">
                    {f.survey.answers.map((a) => (
                      <tr key={a.userId}>
                        <td className="py-1.5 pr-2">
                          <PlayerLink id={a.userId} nickname={a.nickname} ours={a.ours} />
                        </td>
                        {ALPHA_SURVEY.map((q) => (
                          <td key={q.id} className="max-w-[24rem] py-1.5 pr-2 text-white/80">
                            {a.answers[q.id] ?? <span className="text-white/30">—</span>}
                          </td>
                        ))}
                        <td className="whitespace-nowrap py-1.5 text-xs text-white/45">{utcText(a.at)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Panel>
          ) : null}

          <Panel title="Баг-репорты" aside={f.bugs.length >= BUG_LIMIT ? `последние ${BUG_LIMIT}` : `${n(f.bugs.length)}`}>
            {f.bugs.length === 0 ? (
              <p className="text-sm text-white/50">Отчётов пока нет.</p>
            ) : (
              <ul className="divide-y divide-white/10">
                {f.bugs.map((b) => {
                  const s = BUG_STATUS[b.status] ?? { text: b.status, cls: "bg-white/[0.06] text-white/50" };
                  return (
                    <li key={b.id} className="py-3">
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/50">
                        <span className="font-mono">#{b.id}</span>
                        <PlayerLink id={b.userId} nickname={b.nickname} ours={b.ours} />
                        <span>{utcText(b.createdAt)}</span>
                        <span className={`rounded-full px-2 py-0.5 font-semibold ${s.cls}`}>{s.text}</span>
                        {b.reviewedAt ? <span>разобран {utcText(b.reviewedAt)}</span> : null}
                      </div>
                      <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-relaxed text-white/85">{b.text}</p>
                      {b.context ? <p className="mt-1 break-words font-mono text-[0.7rem] text-white/40">{b.context}</p> : null}
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </>
      )}
    </div>
  );
}

function PlayerLink({ id, nickname, ours }: { id: string; nickname: string; ours: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Link href={`/admin/players/${id}`} className="font-semibold text-white underline decoration-white/30 underline-offset-2 hover:decoration-white">
        {nickname}
      </Link>
      {ours ? <span className="rounded bg-amber-400/15 px-1.5 text-[0.65rem] font-semibold text-amber-300">наш</span> : null}
    </span>
  );
}
