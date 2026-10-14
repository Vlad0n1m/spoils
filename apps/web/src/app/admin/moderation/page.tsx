import { db } from "@/db/client";
import { requireAdminPage } from "@/lib/admin/server";
import { isIntegrityWriter } from "@/lib/integrity/audit";
import { listSanctions } from "@/lib/integrity/sanctions";
import { chatAppeals } from "@/lib/chat/appeals";
import { channelList, chatStats, flaggedNames, moderationLimits, reportQueue, searchLines } from "@/lib/chat/moderation";
import { ADMIN_CHAT_KINDS } from "@/lib/chat/sanctions";
import {
  AppealDecision,
  ChannelControls,
  ChatSanctionForm,
  LineActions,
  NameReset,
  ReportActions,
  RevokeButton,
  SearchBox,
} from "@/components/admin/moderation-actions";
import { Panel, Segmented, Tile, utcText } from "../ui";

export const dynamic = "force-dynamic";

const TABS = [
  ["reports", "Жалобы"],
  ["appeals", "Апелляции"],
  ["sanctions", "Санкции"],
  ["search", "Поиск"],
  ["channels", "Каналы"],
  ["names", "Ники"],
  ["stats", "Статистика"],
] as const;
type Tab = (typeof TABS)[number][0];

const STATE_CLS: Record<string, string> = {
  ok: "bg-white/10 text-white/60",
  hidden: "bg-amber-400/15 text-amber-200",
  shadow: "bg-purple-500/20 text-purple-200",
  deleted: "bg-red-500/20 text-red-200",
};

const when = (ms: number) => utcText(ms);

/**
 * /admin/moderation (WP-14, HW §11.5): the chat's report queue (authors with an auto action first), chat
 * appeals, live chat sanctions, a player's last lines (each opening journaled), channel slow mode and lock,
 * nicknames the filter refuses, stats. Every admin reads; INTEGRITY_WRITERS write (GS §8.6), each write an
 * admin_audit row. The `mod` role comes in the second phase (Vlad).
 */
export default async function AdminModerationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const admin = await requireAdminPage();
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const tab: Tab = (TABS.find(([k]) => k === one("tab"))?.[0] ?? "reports") as Tab;
  const writer = isIntegrityWriter(admin);
  const stats = await chatStats(db);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold md:text-3xl">Модерация чата</h1>
        <p className="mt-2 max-w-[75ch] text-sm leading-relaxed text-white/60">
          Жалобы, авто-действия, санкции и апелляции чата. Авто-реакция на жалобы — скрытие строк до проверки (mute — только при
          доверенных жалобщиках); дальше решает админ. Каждое действие и каждое открытие поиска — в admin_audit.{" "}
          {writer ? "У вас есть право записи." : "Только просмотр: запись — у INTEGRITY_WRITERS."}
        </p>
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Tile label="Жалоб ждут" value={String(stats.reports7d.open)} tone={stats.reports7d.open > 0 ? "text-amber-200" : "text-white"} />
        <Tile label="Апелляций ждут" value={String(stats.openChatAppeals)} tone={stats.openChatAppeals > 0 ? "text-amber-200" : "text-white"} />
        <Tile label="Санкций чата в силе" value={String(stats.liveChatSanctions)} />
        <Tile label="Авто-скрытий за неделю" value={String(stats.autoActions7d.hide)} sub={`mute: ${stats.autoActions7d.mute} · за страйки: ${stats.autoActions7d.strikeMutes}`} />
        <Tile label="Волн спама за сутки" value={String(stats.waveShadow24h)} />
      </div>

      <Segmented label="Раздел" items={TABS.map(([k, t]) => ({ href: `/admin/moderation?tab=${k}`, text: t, active: k === tab }))} />

      {tab === "reports" ? <ReportsTab writer={writer} /> : null}
      {tab === "appeals" ? <AppealsTab writer={writer} status={one("status")} /> : null}
      {tab === "sanctions" ? <SanctionsTab writer={writer} user={one("user")} /> : null}
      {tab === "search" ? <SearchTab q={one("q")} writer={writer} adminId={admin.id} adminNick={admin.nickname} /> : null}
      {tab === "channels" ? <ChannelsTab writer={writer} /> : null}
      {tab === "names" ? <NamesTab writer={writer} /> : null}
      {tab === "stats" ? <StatsTab stats={stats} /> : null}
    </div>
  );
}

async function ReportsTab({ writer }: { writer: boolean }) {
  const groups = await reportQueue(db, { status: "open" });
  return (
    <Panel title={`Очередь жалоб (${groups.length})`} aside="авторы с авто-действием — сверху">
      {groups.length === 0 ? (
        <p className="text-sm text-white/55">Жалоб нет.</p>
      ) : (
        <ul className="space-y-4">
          {groups.map((g) => (
            <li key={g.authorId ?? g.author} className="space-y-2 rounded-lg border border-white/10 p-3">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="font-bold">{g.author || "—"}</span>
                {g.priority > 0 ? <span className="rounded bg-amber-400/15 px-1.5 text-xs text-amber-200">авто-действие</span> : null}
                {g.authorId ? (
                  <a className="text-xs underline decoration-white/30" href={`/admin/moderation?tab=search&q=${g.authorId}`}>
                    последние строки
                  </a>
                ) : null}
                <span className="ml-auto text-xs text-white/45">жалоб: {g.reports.length}</span>
              </div>
              <ul className="space-y-2">
                {g.reports.map((r) => (
                  <li key={r.id} className="rounded bg-black/20 p-2 text-xs">
                    <p className="flex flex-wrap items-center gap-2">
                      <span className="rounded bg-white/10 px-1.5">{r.reason}</span>
                      <code className="text-white/55">{r.channel}</code>
                      <span className={`rounded px-1.5 ${STATE_CLS[r.lineState ?? ""] ?? "bg-white/5 text-white/45"}`}>{r.lineState ?? "строки нет"}</span>
                      <span className="text-white/55">
                        {r.auto ? "авто (волна)" : `от ${r.reporter ?? "—"} · группа ${r.reporterGroup ?? "—"} · ${r.counts ? "в счёт" : "не в счёт"}`}
                      </span>
                      <span className="ml-auto text-white/45">{when(r.at)}</span>
                    </p>
                    <p className="mt-1 whitespace-pre-wrap break-words text-sm text-white/90">{r.body}</p>
                    {r.context.length ? (
                      <details className="mt-1">
                        <summary className="cursor-pointer text-white/50">контекст ({r.context.length})</summary>
                        <ul className="mt-1 space-y-0.5 text-white/60">
                          {r.context.map((c) => (
                            <li key={c.id} className={c.id === r.messageId ? "text-white" : undefined}>
                              <span className="text-white/40">{when(c.at)}</span> <b>{c.nick || "система"}</b>: {c.text}
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                    {writer ? (
                      <div className="mt-1">
                        <LineActions id={r.messageId} state={r.lineState} />
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              {writer ? <ReportActions ids={g.reports.map((r) => r.id)} /> : null}
              {writer && g.authorId ? <ChatSanctionForm userId={g.authorId} kinds={ADMIN_CHAT_KINDS} /> : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

async function AppealsTab({ writer, status }: { writer: boolean; status: string }) {
  const all = status === "all";
  const appeals = await chatAppeals(db, { status: all ? "all" : "open" });
  return (
    <div className="space-y-4">
      <Segmented
        label="Статус"
        items={[
          { href: "/admin/moderation?tab=appeals", text: "ждут", active: !all },
          { href: "/admin/moderation?tab=appeals&status=all", text: "все", active: all },
        ]}
      />
      <Panel title={`Апелляции чата (${appeals.length})`} aside="решение приходит игроку системной строкой">
        {appeals.length === 0 ? (
          <p className="text-sm text-white/55">Апелляций нет.</p>
        ) : (
          <ul className="space-y-3">
            {appeals.map((a) => (
              <li key={a.id} className="space-y-1 rounded-lg border border-white/10 p-3 text-sm">
                <p className="flex flex-wrap items-center gap-2">
                  <b>{a.nickname}</b>
                  <span className="rounded bg-white/10 px-1.5 text-xs">{a.kind}</span>
                  <span className="text-xs text-white/55">причина: {a.reason}</span>
                  <span className="text-xs text-white/55">до: {a.until ? when(a.until) : "отзыва"}</span>
                  <span className="ml-auto text-xs text-white/45">
                    {a.status} · {when(a.at)}
                  </span>
                </p>
                <p className="whitespace-pre-wrap break-words text-white/85">{a.text}</p>
                {writer && a.status === "open" ? <AppealDecision appealId={a.id} /> : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

async function SanctionsTab({ writer, user }: { writer: boolean; user: string }) {
  const live = (await listSanctions(db, { filter: "live", limit: 500 })).filter((s) => s.scope === "chat" || s.kind === "strike" || s.kind === "name_reset");
  return (
    <div className="space-y-4">
      {writer ? (
        <Panel title="Выдать санкцию чата" aside="минуты пусто — до отзыва">
          <ChatSanctionForm userId={user} kinds={ADMIN_CHAT_KINDS} />
        </Panel>
      ) : null}
      <Panel title={`Санкции чата в силе (${live.length})`}>
        {live.length === 0 ? (
          <p className="text-sm text-white/55">Нет.</p>
        ) : (
          <ul className="space-y-2 text-xs">
            {live.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-2 rounded border border-white/10 p-2">
                <span className="rounded bg-white/10 px-1.5">{s.kind}</span>
                <a className="underline decoration-white/30" href={`/admin/moderation?tab=search&q=${s.userId}`}>
                  {s.userId.slice(0, 8)}…
                </a>
                <span className="text-white/60">{s.reason}</span>
                <span className="text-white/45">{s.source}</span>
                <span className="text-white/45">до {s.until ? s.until.slice(0, 16).replace("T", " ") : "отзыва"}</span>
                {s.appeal ? <span className="rounded bg-amber-400/15 px-1.5 text-amber-200">апелляция: {s.appeal.status}</span> : null}
                {writer ? (
                  <span className="ml-auto">
                    <RevokeButton id={s.id} />
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

async function SearchTab({ q, writer, adminId, adminNick }: { q: string; writer: boolean; adminId: string; adminNick: string }) {
  const res = q ? await searchLines(db, { id: adminId, nickname: adminNick }, q) : null;
  return (
    <div className="space-y-4">
      <SearchBox value={q} />
      {q && !res ? <p className="text-sm text-white/55">Игрок не найден.</p> : null}
      {res ? (
        <Panel title={`${res.nickname}: последние строки (${res.lines.length})`} aside="открытие записано в admin_audit">
          {writer ? <ChatSanctionForm userId={res.userId} kinds={ADMIN_CHAT_KINDS} /> : null}
          <ul className="mt-3 space-y-1 text-xs">
            {res.lines.map((l) => (
              <li key={l.id} className="flex flex-wrap items-start gap-2 rounded bg-black/20 p-1.5">
                <span className="text-white/40">{when(l.at)}</span>
                <code className="text-white/45">{l.channel}</code>
                <span className={`rounded px-1.5 ${STATE_CLS[l.state] ?? ""}`}>{l.state}</span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words text-white/90">{l.text}</span>
                {writer ? <LineActions id={l.id} state={l.state} /> : null}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}

async function ChannelsTab({ writer }: { writer: boolean }) {
  const rows = await channelList(db);
  const lim = moderationLimits();
  return (
    <Panel title="Каналы" aside="Global и лента серверов; гильдии и отряды — по запросу">
      {rows.length === 0 ? (
        <p className="text-sm text-white/55">Нет активных каналов.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {rows.map((c) => (
            <li key={c.channel} className="flex flex-wrap items-center gap-3 rounded border border-white/10 p-2">
              <code>{c.channel}</code>
              <span className="text-xs text-white/55">строк за сутки: {c.lines24h}</span>
              <span className="text-xs text-white/55">пауза вручную: {Math.round(c.slowMs / 1000)} с</span>
              <span className="text-xs text-white/55">авто: {Math.round(c.autoSlowMs / 1000)} с</span>
              {c.locked ? <span className="rounded bg-red-500/20 px-1.5 text-xs text-red-200">закрыт</span> : null}
              {writer && !c.channel.startsWith("sys:") ? (
                <span className="ml-auto">
                  <ChannelControls channel={c.channel} slowMs={c.slowMs} locked={c.locked} maxSec={lim.manualSlowMaxSec} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

async function NamesTab({ writer }: { writer: boolean }) {
  const names = await flaggedNames(db);
  return (
    <Panel title={`Ники, которые фильтр не пропустил бы (${names.length})`} aside="среди новейших аккаунтов">
      {names.length === 0 ? (
        <p className="text-sm text-white/55">Таких нет.</p>
      ) : (
        <ul className="space-y-2 text-sm">
          {names.map((n) => (
            <li key={n.userId} className="flex flex-wrap items-center gap-3 rounded border border-white/10 p-2">
              <b>{n.nickname}</b>
              <span className="text-xs text-white/45">{when(n.createdAt)}</span>
              {writer ? (
                <span className="ml-auto">
                  <NameReset userId={n.userId} />
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function StatsTab({ stats }: { stats: Awaited<ReturnType<typeof chatStats>> }) {
  const kinds: Array<[string, string]> = [
    ["g", "Global"],
    ["guild", "Гильдии"],
    ["party", "Отряды"],
    ["sys", "Лента"],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
      {kinds.map(([k, label]) => (
        <Tile key={k} label={`Строк за сутки: ${label}`} value={String(stats.lines24h[k] ?? 0)} />
      ))}
      <Tile label="Жалоб подтверждено (неделя)" value={String(stats.reports7d.confirmed)} />
      <Tile label="Жалоб отклонено (неделя)" value={String(stats.reports7d.rejected)} />
      <Tile label="Авто-жалоб (неделя)" value={String(stats.reports7d.auto)} />
      <Tile label="Авто-mute по жалобам (неделя)" value={String(stats.autoActions7d.mute)} />
    </div>
  );
}
