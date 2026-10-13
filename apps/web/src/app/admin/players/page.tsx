import Link from "next/link";
import { db } from "@/db/client";
import { PLAYERS_PAGE, listPlayers, parsePlayerQuery, type PlayerKind, type PlayerList, type PlayerListQuery, type PlayerSort } from "@/lib/admin/players";
import { requireAdminPage } from "@/lib/admin/server";
import { PeriodBar, utcText } from "../ui";

export const dynamic = "force-dynamic";

const KINDS: Array<{ id: PlayerKind; label: string }> = [
  { id: "all", label: "Все" },
  { id: "registered", label: "Зарегистрированные" },
  { id: "guests", label: "Гости" },
];

const SORTS: Array<{ id: PlayerSort; label: string }> = [
  { id: "last", label: "Последний рейд" },
  { id: "level", label: "Уровень / XP" },
  { id: "raids", label: "Рейды" },
  { id: "created", label: "Новые" },
];

const n = (v: number) => Math.round(v).toLocaleString("ru-RU");

function href(q: PlayerListQuery, patch: Partial<PlayerListQuery>): string {
  const x = { ...q, ...patch };
  const s = new URLSearchParams();
  if (x.q) s.set("q", x.q);
  if (x.kind !== "all") s.set("kind", x.kind);
  if (x.sort !== "last") s.set("sort", x.sort);
  if (x.page > 1) s.set("page", String(x.page));
  if (x.internal) s.set("internal", "1");
  const t = s.toString();
  return t ? `/admin/players?${t}` : "/admin/players";
}

/** "3 ч назад" style age from now (server time; the page is rendered per request). */
function ago(ms: number | null, now: number): string {
  if (!ms) return "—";
  const m = Math.max(0, Math.round((now - ms) / 60_000));
  if (m < 60) return `${m} мин назад`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h} ч назад`;
  return `${Math.round(h / 24)} дн. назад`;
}

/** /admin/players: every account and guest id, searchable and sortable (read-only, lib/admin/players.ts). */
export default async function AdminPlayersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  await requireAdminPage();
  const q = parsePlayerQuery(await searchParams);
  let list: PlayerList | null = null;
  try {
    list = await listPlayers(db, q);
  } catch (e) {
    console.error("[admin] players failed", e);
  }
  const now = Date.now();
  const pages = list ? Math.max(1, Math.ceil(list.total / PLAYERS_PAGE)) : 1;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold md:text-3xl">Игроки</h1>
          <p className="mt-1 max-w-[70ch] text-sm leading-relaxed text-white/60">
            Аккаунты и гостевые id. Только просмотр: ни банов, ни выдач, ни сбросов. У гостя нет ника в базе (он живёт в cookie),
            поэтому гость показан по id. JSON: <code>/api/admin/players</code>
          </p>
        </div>
        <PeriodBar base="/admin/players" internal={q.internal} extra={{ q: q.q || undefined, kind: q.kind !== "all" ? q.kind : undefined, sort: q.sort !== "last" ? q.sort : undefined }} />
      </div>

      <form action="/admin/players" method="get" className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          name="q"
          defaultValue={q.q}
          placeholder="Ник или id"
          aria-label="Поиск по нику или id"
          className="min-h-[44px] w-full min-w-0 flex-1 rounded-xl border border-white/15 bg-[#141925] px-3 text-sm text-white placeholder:text-white/35 focus:border-white/40 focus:outline-none sm:w-auto sm:max-w-sm"
        />
        {q.kind !== "all" ? <input type="hidden" name="kind" value={q.kind} /> : null}
        {q.sort !== "last" ? <input type="hidden" name="sort" value={q.sort} /> : null}
        {q.internal ? <input type="hidden" name="internal" value="1" /> : null}
        <button type="submit" className="min-h-[44px] rounded-xl bg-white/10 px-4 text-sm font-semibold hover:bg-white/15">
          Найти
        </button>
        {q.q ? (
          <a href={href(q, { q: "", page: 1 })} className="min-h-[44px] content-center px-2 text-sm text-white/55 underline decoration-white/30 underline-offset-2">
            сбросить
          </a>
        ) : null}
      </form>

      <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-1 text-xs text-white/45">Кто:</span>
          {KINDS.map((k) => (
            <a key={k.id} href={href(q, { kind: k.id, page: 1 })} className={`rounded-lg px-2.5 py-1.5 ${q.kind === k.id ? "bg-white/15 text-white" : "text-white/60 hover:text-white"}`}>
              {k.label}
            </a>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span className="mr-1 text-xs text-white/45">Сортировка:</span>
          {SORTS.map((s) => (
            <a key={s.id} href={href(q, { sort: s.id, page: 1 })} className={`rounded-lg px-2.5 py-1.5 ${q.sort === s.id ? "bg-white/15 text-white" : "text-white/60 hover:text-white"}`}>
              {s.label}
            </a>
          ))}
        </div>
      </div>

      {!list ? (
        <p className="rounded-xl border border-red-400/30 bg-red-500/10 p-4 text-sm text-red-200">Список не загрузился, см. логи сервера.</p>
      ) : list.rows.length === 0 ? (
        <p className="rounded-xl border border-white/10 bg-[#141925] p-4 text-sm text-white/60">Никого не нашлось.</p>
      ) : (
        <>
          <p className="text-xs text-white/45">
            Найдено {n(list.total)} · страница {q.page} из {pages}
          </p>
          <div className="overflow-x-auto rounded-xl border border-white/10 bg-[#141925]">
            <table className="w-full min-w-[40rem] text-sm">
              <thead>
                <tr className="text-left text-xs text-white/45">
                  <th className="px-3 py-2 font-normal">Игрок</th>
                  <th className="px-3 py-2 text-right font-normal">Уровень</th>
                  <th className="px-3 py-2 text-right font-normal">XP</th>
                  <th className="px-3 py-2 text-right font-normal">Рейды</th>
                  <th className="px-3 py-2 font-normal">Последний рейд</th>
                  <th className="px-3 py-2 font-normal">С нами с</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                {list.rows.map((r) => (
                  <tr key={r.id} className="hover:bg-white/[0.03]">
                    <td className="px-3 py-2">
                      <Link href={`/admin/players/${r.id}`} className="font-semibold text-white underline decoration-white/25 underline-offset-2 hover:decoration-white">
                        {r.nickname ?? `гость ${r.id.slice(0, 8)}`}
                      </Link>
                      <span className="ml-2 inline-flex gap-1 align-middle">
                        {r.guest ? <Badge cls="bg-white/[0.08] text-white/60">гость</Badge> : null}
                        {r.admin ? <Badge cls="bg-amber-400/15 text-amber-300">админ</Badge> : null}
                        {r.mergedInto ? <Badge cls="bg-sky-400/15 text-sky-300">объединён</Badge> : null}
                      </span>
                    </td>
                    <td className="px-3 py-2 text-right tabular-nums">{r.guest ? "—" : r.level}</td>
                    <td className="px-3 py-2 text-right tabular-nums text-white/70">{r.guest ? "—" : n(r.xp)}</td>
                    <td className="px-3 py-2 text-right tabular-nums">{n(r.raids)}</td>
                    <td className="whitespace-nowrap px-3 py-2 text-white/70" title={utcText(r.lastRaidAt)}>
                      {ago(r.lastRaidAt, now)}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-white/50">{utcText(r.createdAt).slice(0, 10)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 ? (
            <nav aria-label="Страницы" className="flex items-center justify-between gap-3 text-sm">
              {q.page > 1 ? (
                <a href={href(q, { page: q.page - 1 })} className="min-h-[44px] content-center rounded-xl bg-white/10 px-4 font-semibold hover:bg-white/15">
                  ← Назад
                </a>
              ) : (
                <span />
              )}
              {q.page < pages ? (
                <a href={href(q, { page: q.page + 1 })} className="min-h-[44px] content-center rounded-xl bg-white/10 px-4 font-semibold hover:bg-white/15">
                  Дальше →
                </a>
              ) : null}
            </nav>
          ) : null}
        </>
      )}
    </div>
  );
}

function Badge({ cls, children }: { cls: string; children: React.ReactNode }) {
  return <span className={`rounded px-1.5 py-0.5 text-[0.65rem] font-semibold ${cls}`}>{children}</span>;
}
