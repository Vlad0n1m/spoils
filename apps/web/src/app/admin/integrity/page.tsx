import { INTEGRITY } from "@extract/shared";
import { db } from "@/db/client";
import { requireAdminPage } from "@/lib/admin/server";
import { crowdedFunders, findGuild, guildDossier, integrityOverview, listLinks, payoutsView } from "@/lib/integrity/admin";
import { auditSeasonRead, isIntegrityWriter } from "@/lib/integrity/audit";
import { listFlags, type FlagDto } from "@/lib/integrity/flags";
import { listSanctions } from "@/lib/integrity/sanctions";
import { seasonLocks } from "@/lib/integrity/season-clock";
import { seasonNow } from "@/lib/season/config";
import { Panel, Segmented, Tile, pctText } from "../ui";
import { AccountLookup, DecideAppeal, FlagActions, GuildLookup, IssueSanction, RevokeSanction, RunNow, SessionReset } from "./actions";
import { SeasonMarks, SeasonPause } from "./season-marks";

export const dynamic = "force-dynamic";

const TABS = [
  ["flags", "Флаги"],
  ["links", "Связи"],
  ["dossier", "Досье гильдии"],
  ["sanctions", "Санкции и апелляции"],
  ["payouts", "Выплаты"],
] as const;
type Tab = (typeof TABS)[number][0];

const STATUS_CLS: Record<string, string> = {
  open: "bg-amber-400/15 text-amber-200",
  confirmed: "bg-red-500/20 text-red-200",
  dismissed: "bg-white/10 text-white/60",
};

const short = (id: string) => (id.length > 12 ? `${id.slice(0, 8)}…` : id);
const base = (s: string) => {
  const n = BigInt(s || "0");
  return (n / 1_000_000n).toLocaleString("en-US");
};

/**
 * /admin/integrity (GS §8.6, WP-13): flags of the nightly detectors, the account graph, guild dossiers,
 * sanctions and appeals, payout holds and the quest-SPOILS share of the pool. Every admin reads; only the
 * accounts in INTEGRITY_WRITERS write (resolve, sanction, appeal, session reset, run), each write an
 * admin_audit row. A dossier opened while a season runs is journaled too.
 */
export default async function AdminIntegrityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const admin = await requireAdminPage();
  const sp = await searchParams;
  const one = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string) : "");
  const tab: Tab = (TABS.find(([k]) => k === one("tab"))?.[0] ?? "flags") as Tab;
  const writer = isIntegrityWriter(admin);
  const ov = await integrityOverview(db);
  const openTotal = ov.openFlags.reduce((n, r) => n + r.n, 0);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold md:text-3xl">Целостность</h1>
          <p className="mt-2 max-w-[75ch] text-sm leading-relaxed text-white/60">
            Каждую ночь (03:00 UTC) детекторы A-1…A-15 пишут флаги для проверки человеком — автобанов нет. Связь аккаунтов —
            только по прямым сильным сигналам (вес ≥ {INTEGRITY.LINK_MIN_WEIGHT}), без транзитивности. Хэши сети и
            устройства не показываются — только номер совпадения и дни. {writer ? "У вас есть право записи." : "Только просмотр: запись — у INTEGRITY_WRITERS."}
          </p>
        </div>
        {writer ? <RunNow /> : null}
        {writer ? <SeasonPause /> : null}
      </div>

      <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
        <Tile label="Открытых флагов" value={String(openTotal)} tone={openTotal > 0 ? "text-amber-200" : "text-white"} />
        <Tile label="Связанных пар" value={String(ov.linkedPairs)} />
        <Tile label="Санкций в силе" value={String(ov.liveSanctions)} />
        <Tile label="Апелляций ждут" value={String(ov.openAppeals)} tone={ov.openAppeals > 0 ? "text-amber-200" : "text-white"} />
        <Tile
          label="Диск реплеев"
          value={pctText(ov.disk.share)}
          sub={ov.disk.source === "none" ? "бюджет не задан" : ov.disk.source === "budget" ? "от REPLAY_DISK_BUDGET_GB" : "том REPLAY_DIR: только тревога, без удаления"}
          tone={ov.disk.share !== null && ov.disk.share >= INTEGRITY.REPLAYS.DISK_ALERT ? "text-red-300" : "text-white"}
        />
      </div>

      <Segmented label="Раздел" items={TABS.map(([k, t]) => ({ href: `/admin/integrity?tab=${k}`, text: t, active: k === tab }))} />

      {tab === "flags" ? <FlagsTab status={one("status") || "open"} rule={one("rule")} writer={writer} overview={ov.openFlags} /> : null}
      {tab === "links" ? <LinksTab user={one("user")} writer={writer} /> : null}
      {tab === "dossier" ? <DossierTab guild={one("guild")} adminId={admin.id} adminNick={admin.nickname} /> : null}
      {tab === "sanctions" ? <SanctionsTab filter={one("filter") || "live"} writer={writer} /> : null}
      {tab === "payouts" ? <PayoutsTab /> : null}
    </div>
  );
}

function Evidence({ value }: { value: Record<string, unknown> }) {
  return <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-black/30 p-2 text-[0.7rem] leading-snug text-white/70">{JSON.stringify(value, null, 1)}</pre>;
}

/** Accounts listed in a flag row (a crowd flag lists up to a thousand; the evidence has the count). */
const FLAG_USERS_SHOWN = 24;

function FlagRow({ f, writer }: { f: FlagDto; writer: boolean }) {
  return (
    <li className="space-y-2 rounded-lg border border-white/10 p-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-bold">#{f.id}</span>
        <span className="rounded bg-white/10 px-1.5 text-xs">{f.rule}</span>
        <span className="text-white/80">{f.detector}</span>
        <span className={`rounded px-1.5 text-xs ${STATUS_CLS[f.status] ?? ""}`}>{f.status}</span>
        <span className="text-xs text-white/45">сторона {f.side} · окно {f.windowKey}</span>
        <span className="ml-auto text-xs text-white/45">{f.createdAt.slice(0, 16).replace("T", " ")}</span>
      </div>
      <p className="text-xs text-white/55">
        {f.subjectKind}: <code>{f.subjectId}</code>
        {f.userIds.length ? (
          <>
            {" "}· аккаунты:{" "}
            {f.userIds.slice(0, FLAG_USERS_SHOWN).map((u) => (
              <a key={u} className="mr-1 underline decoration-white/30" href={`/admin/players/${u}`}>
                {short(u)}
              </a>
            ))}
            {f.userIds.length > FLAG_USERS_SHOWN ? <span className="text-white/45">и ещё {f.userIds.length - FLAG_USERS_SHOWN}</span> : null}
          </>
        ) : null}
        {f.guildId ? (
          <>
            {" "}· <a className="underline decoration-white/30" href={`/admin/integrity?tab=dossier&guild=${f.guildId}`}>досье</a>
          </>
        ) : null}
      </p>
      <Evidence value={f.evidence} />
      {f.resolution ? <p className="text-xs text-white/60">Заметка: {f.resolution}</p> : null}
      {writer ? <FlagActions id={f.id} status={f.status} /> : null}
      {writer && (f.guildId || f.userIds.length > 0) ? <SeasonMarks flagId={f.id} guildId={f.guildId} userIds={f.userIds.slice(0, FLAG_USERS_SHOWN)} /> : null}
    </li>
  );
}

async function FlagsTab({ status, rule, writer, overview }: { status: string; rule: string; writer: boolean; overview: Array<{ rule: string; detector: string; n: number }> }) {
  const st = status === "all" || status === "confirmed" || status === "dismissed" ? status : "open";
  const flags = await listFlags(db, { status: st as "open", rule: rule || null, limit: 200 });
  return (
    <div className="space-y-4">
      <Segmented
        label="Статус"
        items={["open", "confirmed", "dismissed", "all"].map((s) => ({ href: `/admin/integrity?tab=flags&status=${s}${rule ? `&rule=${rule}` : ""}`, text: s, active: s === st }))}
      />
      {overview.length ? (
        <p className="text-xs text-white/55">
          Открытые по правилам:{" "}
          {overview.map((o) => (
            <a key={`${o.rule}${o.detector}`} className="mr-2 underline decoration-white/30" href={`/admin/integrity?tab=flags&rule=${o.rule}`}>
              {o.rule} {o.detector} — {o.n}
            </a>
          ))}
        </p>
      ) : null}
      <Panel title={`Флаги (${flags.length})`}>
        {flags.length === 0 ? <p className="text-sm text-white/55">Нет флагов.</p> : <ul className="space-y-3">{flags.map((f) => <FlagRow key={f.id} f={f} writer={writer} />)}</ul>}
      </Panel>
    </div>
  );
}

async function LinksTab({ user, writer }: { user: string; writer: boolean }) {
  const [links, crowded] = await Promise.all([listLinks(db, { userId: user || null, linkedOnly: !user }), crowdedFunders(db)]);
  return (
    <div className="space-y-4">
      <AccountLookup value={user} />
      {user && writer ? <SessionReset userId={user} /> : null}
      <Panel title={user ? "Пары аккаунта" : "Сильнейшие связанные пары"} aside="только прямые рёбра">
        {links.length === 0 ? (
          <p className="text-sm text-white/55">Пар нет.</p>
        ) : (
          <ul className="space-y-2">
            {links.map((l) => (
              <li key={`${l.a.id}${l.b.id}`} className="rounded-lg border border-white/10 p-2 text-xs">
                <p className="text-sm">
                  <a className="underline decoration-white/30" href={`/admin/integrity?tab=links&user=${l.a.id}`}>{l.a.nickname ?? short(l.a.id)}</a> —{" "}
                  <a className="underline decoration-white/30" href={`/admin/integrity?tab=links&user=${l.b.id}`}>{l.b.nickname ?? short(l.b.id)}</a>
                  <span className={`ml-2 rounded px-1.5 ${l.linked ? "bg-red-500/20 text-red-200" : "bg-white/10 text-white/60"}`}>
                    вес {l.weight} {l.linked ? "· связаны" : ""}
                  </span>
                </p>
                <p className="mt-1 text-white/55">{l.evidence.map((e) => `${e.signal} (${e.detail}, ${e.source})`).join(" · ")}</p>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      {crowded.length ? (
        <Panel title="Кошельки-источники у многих аккаунтов" aside={`кандидаты в INTEGRITY_ROOT_WHITELIST; с ${INTEGRITY.CROWD.REVIEW_FROM} — флаг link_crowd`}>
          <ul className="space-y-1 text-xs text-white/70">
            {crowded.map((c) => (
              <li key={c.addr}>
                <code>{c.addr}</code> — {c.accounts}
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}

async function DossierTab({ guild, adminId, adminNick }: { guild: string; adminId: string; adminNick: string }) {
  const g = guild ? await findGuild(db, guild) : null;
  const season = await seasonNow(db);
  const d = g ? await guildDossier(db, g.id, new Date(), seasonLocks(season)?.rosterLockAt ?? null) : null;
  if (d) await auditSeasonRead(db, { id: adminId, nickname: adminNick }, `guild:${d.guild.id}`, season);
  return (
    <div className="space-y-4">
      <GuildLookup value={guild} />
      {guild && !d ? <p className="text-sm text-red-200">Гильдия не найдена.</p> : null}
      {d ? (
        <>
          <Panel title={`[${d.guild.tag}] ${d.guild.name}`} aside={`основана ${d.guild.createdAt.slice(0, 10)}${d.guild.disbandedAt ? ` · распущена ${d.guild.disbandedAt.slice(0, 10)}` : ""}`}>
            <ul className="space-y-2 text-xs">
              {d.members.map((m) => (
                <li key={m.userId} className="rounded-lg border border-white/10 p-2">
                  <p className="text-sm">
                    <a className="underline decoration-white/30" href={`/admin/players/${m.userId}`}>{m.nickname}</a>{" "}
                    <span className="text-white/45">
                      {m.role} · ур. {m.level} · с {m.joinedAt.slice(0, 10)} · кошелёк {m.wallet ? "да" : "нет"} · выплата {m.payoutDest ?? "нет"}
                    </span>
                    {m.openFlags ? <span className="ml-2 rounded bg-amber-400/15 px-1.5 text-amber-200">флагов {m.openFlags}</span> : null}
                    {m.sanctions.length ? <span className="ml-2 rounded bg-red-500/20 px-1.5 text-red-200">{m.sanctions.join(", ")}</span> : null}
                  </p>
                  {m.links.length ? (
                    <p className="mt-1 text-white/55">
                      связи:{" "}
                      {m.links.map((l) => `${l.nickname ?? short(l.userId)}${l.guildTag ? ` [${l.guildTag}]` : ""}${l.sameGuild ? " (та же гильдия)" : ""} — ${l.signals.join("+")}`).join(" · ")}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          </Panel>
          <Panel
            title="Кандидаты в сестринские (Z-9)"
            aside={`состав: ${d.sisterRoster === "t21" ? "снимок T−21" : d.sisterRoster === "holders" ? "держатели счёта сейчас" : "текущие участники (нет истории WP-12)"}`}
          >
            {d.sisters.length === 0 ? (
              <p className="text-sm text-white/55">Прямых связей с другими гильдиями нет.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {d.sisters.map((s) => (
                  <li key={s.guildId}>
                    <a className="underline decoration-white/30" href={`/admin/integrity?tab=dossier&guild=${s.guildId}`}>[{s.tag}]</a> — связанных пар {s.linkedPairs}, handoff {s.handoffPairs},
                    общих корней {s.sharedWalletRoots}, смешанные отряды {s.mixedSquadShare === null ? "— (WP-8)" : pctText(s.mixedSquadShare)}{" "}
                    {s.sister ? <span className="ml-1 rounded bg-red-500/20 px-1.5 text-red-200">Z-9</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title="Санкция против гильдии (A-14)" aside={d.guildSanction.ok ? "основания есть" : "оснований нет"}>
            <ul className="space-y-1 text-xs text-white/70">
              <li>
                Участие стороны гильдии: лидер или офицер с подтверждённым флагом — {d.guildSanction.leaderOrOfficer ? "да" : "нет"}; участников с
                подтверждённым флагом — {d.guildSanction.confirmedMembers} (нужно ≥ {INTEGRITY.A14.MIN_MEMBERS})
              </li>
              <li>
                Доказательства с её стороны: связь участника с жертвой — {d.guildSanction.evidence.includes("victim_link") ? "есть" : "нет"}; взаимность
                (pvp_matrix) — {d.guildSanction.evidence.includes("reciprocity") ? "есть" : "нет"}; договорённые маршруты в реплее — решает проверяющий
              </li>
              <li className="text-white/45">
                Без обоих пунктов гильдию не наказывают целиком (место, очки) — только строки PvP от конкретных жертв (A-2). Решение — на проверке
                сезона (WP-16).
              </li>
            </ul>
          </Panel>
          <Panel title="PvP за неделю" aside={`пассивных жертв: ${d.pvp.passiveVictimKills}`}>
            <p className="text-xs text-white/70">
              Убийств {d.pvp.kills}: {d.pvp.byVictimGuild.map((v) => `${v.tag ? `[${v.tag}]` : "без гильдии"} ${v.kills}`).join(" · ") || "—"}
            </p>
          </Panel>
          <Panel title="Слабые подсказки" aside="не правило, только для проверяющего">
            <p className="mb-1 text-xs text-white/45">Общая сеть ≥ {INTEGRITY.WEAK.IP_H_MIN_DAYS} дней</p>
            {d.weakIp.length === 0 ? (
              <p className="text-xs text-white/55">Нет.</p>
            ) : (
              <ul className="text-xs text-white/70">
                {d.weakIp.map((w, i) => (
                  <li key={`${w.a}${w.b}`}>
                    совпадение №{i + 1}: {short(w.a)} — {short(w.b)}, дней {w.days}
                  </li>
                ))}
              </ul>
            )}
            <p className="mb-1 mt-3 text-xs text-white/45">
              P2P-сделки дешевле {Math.round(INTEGRITY.WEAK.P2P_PRICE_LOW * 100)} % или дороже {Math.round(INTEGRITY.WEAK.P2P_PRICE_HIGH * 100)} % медианы
              ({INTEGRITY.WEAK.WINDOW_DAYS} дней)
            </p>
            {d.weakTrades.length === 0 ? (
              <p className="text-xs text-white/55">Нет.</p>
            ) : (
              <ul className="text-xs text-white/70">
                {d.weakTrades.map((t) => (
                  <li key={`${t.at}${t.buyer}${t.template}`}>
                    {t.at.slice(0, 10)} {t.template}: {t.seller ? short(t.seller) : "—"} → {short(t.buyer)}, цена {t.priceMinor} при медиане {t.medianMinor} (×{t.ratio})
                  </li>
                ))}
              </ul>
            )}
            <p className="mb-1 mt-3 text-xs text-white/45">
              Входы в один тайл с разницей ≤ {INTEGRITY.WEAK.TILE_ENTRY_GAP_MS / 1000} с, ≥ {INTEGRITY.WEAK.TILE_ENTRIES} раз ({INTEGRITY.WEAK.WINDOW_DAYS} дней)
            </p>
            {d.weakTiles.length === 0 ? (
              <p className="text-xs text-white/55">Нет.</p>
            ) : (
              <ul className="text-xs text-white/70">
                {d.weakTiles.map((w) => (
                  <li key={`${w.a}${w.b}`}>
                    {short(w.a)} — {short(w.b)}: тайлов {w.tiles}
                  </li>
                ))}
              </ul>
            )}
            <p className="mb-1 mt-3 text-xs text-white/45">Общий источник первого SOL, пришедшего после привязки кошелька (по §8.2 не связь: пыль на известный адрес может прислать кто угодно)</p>
            {d.weakLateFunding.length === 0 ? (
              <p className="text-xs text-white/55">Нет.</p>
            ) : (
              <ul className="text-xs text-white/70">
                {d.weakLateFunding.map((w) => (
                  <li key={`${w.a}${w.b}`}>
                    {short(w.a)} — {short(w.b)}: через {short(w.detail)}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          <Panel title={`Флаги (${d.flags.length})`}>
            {d.flags.length === 0 ? <p className="text-sm text-white/55">Нет.</p> : <ul className="space-y-3">{d.flags.map((f) => <FlagRow key={f.id} f={f} writer={false} />)}</ul>}
            {isIntegrityWriter({ id: adminId }) && d.flags.length > 0 ? <SeasonMarks guildId={d.guild.id} flagIds={d.flags.filter((f) => f.guildId === d.guild.id).map((f) => f.id)} /> : null}
          </Panel>
        </>
      ) : null}
    </div>
  );
}

async function SanctionsTab({ filter, writer }: { filter: string; writer: boolean }) {
  const f = filter === "all" || filter === "appeals" ? filter : "live";
  const rows = await listSanctions(db, { filter: f, limit: 200 });
  return (
    <div className="space-y-4">
      {writer ? (
        <Panel title="Выдать санкцию" aside="сезонные — только с флагом и после реплея">
          <IssueSanction />
        </Panel>
      ) : null}
      <Segmented
        label="Показать"
        items={[
          ["live", "в силе"],
          ["appeals", "апелляции"],
          ["all", "все"],
        ].map(([k, t]) => ({ href: `/admin/integrity?tab=sanctions&filter=${k}`, text: t!, active: k === f }))}
      />
      <Panel title={`Санкции (${rows.length})`}>
        {rows.length === 0 ? (
          <p className="text-sm text-white/55">Нет.</p>
        ) : (
          <ul className="space-y-2 text-xs">
            {rows.map((s) => (
              <li key={s.id} className="space-y-1 rounded-lg border border-white/10 p-2">
                <p className="text-sm">
                  #{s.id} <span className="rounded bg-white/10 px-1.5">{s.kind}</span>{" "}
                  <a className="underline decoration-white/30" href={`/admin/players/${s.userId}`}>{short(s.userId)}</a>{" "}
                  <span className="text-white/45">
                    {s.at.slice(0, 16).replace("T", " ")} → {s.until ? s.until.slice(0, 16).replace("T", " ") : "бессрочно"} · {s.source}
                    {s.flagId ? ` · флаг #${s.flagId}` : ""} {s.live ? "· в силе" : s.revokedAt ? "· отменена" : "· истекла"}
                  </span>
                </p>
                <p className="text-white/65">{s.reason}</p>
                {s.appeal ? (
                  <p className="text-white/65">
                    Апелляция ({s.appeal.status}): {s.appeal.text}
                    {s.appeal.decision ? ` — ответ: ${s.appeal.decision}` : ""}
                  </p>
                ) : null}
                {writer && s.appeal?.status === "open" ? <DecideAppeal appealId={s.appeal.id} /> : null}
                {writer && s.live ? <RevokeSanction id={s.id} /> : null}
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

async function PayoutsTab() {
  const season = await seasonNow(db);
  const p = await payoutsView(db, season);
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Tile label="Фонд через iDos" value={base(p.faucet.poolFromIdos)} sub={`сезон ${season.id}, SPOILS`} />
        <Tile label="Не попало в фонд" value={base(p.faucet.poolSkipped)} sub="доля трат квестовыми SPOILS" />
        <Tile label="Квестовых SPOILS получено" value={base(p.faucet.received)} sub={`у ${p.faucet.accounts} аккаунтов с тратами`} />
        <Tile label="Адрес выплаты" value={`${p.destinations.sol + p.destinations.idos}`} sub={`кошелёк ${p.destinations.sol} · iDos ${p.destinations.idos}`} />
      </div>
      <Panel title={`Удержано до проверки (Z-6): ${p.held.length}`} aside="адрес выплаты задан или сменён после T−14">
        {p.held.length === 0 ? <p className="text-sm text-white/55">Нет.</p> : <ul className="space-y-3">{p.held.map((f) => <FlagRow key={f.id} f={f} writer={false} />)}</ul>}
      </Panel>
      <p className="text-xs text-white/45">Манифест и сами выплаты — в WP-16.</p>
    </div>
  );
}
