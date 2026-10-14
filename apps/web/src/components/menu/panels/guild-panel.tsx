"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import clsx from "clsx";
import {
  BASE,
  GUILD,
  createHoldLabel,
  disbandNoteLabel,
  disbandScheduledLabel,
  inviteTtlLabel,
  leaveCooldownLabel,
  parseGuildTag,
  seasonTagHoldLabel,
  type GuildJoinMode,
} from "@extract/shared";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { panelHref } from "@/lib/lobby/panels";
import { fmtClockS } from "@/lib/lobby/world-clock";
import { PRESENCE_LABEL, secondsLeft, socialErrorText } from "@/lib/social/menu";
import type { PartyDto } from "@/lib/social/types";
import type {
  GuildChatDto,
  GuildChatLineDto,
  GuildDto,
  GuildListItemDto,
  GuildLookDto,
  GuildMemberDto,
  GuildPublicDto,
  GuildSearchDto,
  GuildStateDto,
} from "@/lib/guild/types";
import type { FriendsDto } from "@/lib/social/types";
import { partyActionFor } from "@/lib/guild/menu";
import { playUi } from "@/game/audio/ui-sounds";
import { onEnterKey } from "@/lib/enter-key";
import { Paged } from "@/components/paged";
import { LevelBadge } from "../level-badge";
import { useParty, type ActResult } from "../party-context";
import { CHIP_TONE, PresenceDot } from "./friends-panel";
import { VerifiedBadge } from "../verified-badge";
import { SeasonTab } from "./season-tab";
import { GuildBaseTab } from "./guild-base-tab";
import { GuildEmblem, GuildTag } from "../guild-look";
import { GuildContributionTab } from "./guild-contribution-tab";
import { OfficialRulesLink } from "@/components/season/official-rules-link";
import { poolSpendPct, spendShareWord } from "@/lib/season/format";
import { PayBox, useIntent } from "@/components/spoils-pay/pay-box";
import { ApiCallError, api } from "@/components/lobby/use-lobby";
import type { GuildCreateOkBody } from "@/lib/guild/types";
import type { IntentDto } from "@/lib/spoils-pay/ledger";

const REFRESH_MS = 15_000;
const MUTED_KEY = "spoils.guild.muted";

const BTN =
  "font-body inline-flex min-h-11 shrink-0 items-center justify-center rounded-xl border-[3px] border-black px-3 text-sm font-bold shadow-[0_3px_0_#000] transition-[transform,box-shadow] active:translate-y-[2px] active:shadow-[0_1px_0_#000] focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 disabled:cursor-not-allowed disabled:opacity-60";
const BTN_LIME = `${BTN} bg-zooa-lime text-black`;
const BTN_WHITE = `${BTN} bg-white text-black`;
const BTN_DARK = `${BTN} bg-[#1d2333] text-white`;
const BTN_RED = `${BTN} bg-rose-400 text-black`;
const INPUT =
  "font-body min-h-12 min-w-0 rounded-xl border-[3px] border-black bg-white px-3 text-base text-black placeholder:text-black/45 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/70 short:min-h-10";

const ROLE_LABEL: Record<GuildMemberDto["role"], string> = { leader: "LEADER", officer: "OFFICER", member: "MEMBER" };
const MODE_LABEL: Record<GuildJoinMode, string> = { open: "Open", request: "By request", invite: "Invite only" };
const MODE_HINT: Record<GuildJoinMode, string> = {
  open: "Anyone can join right away.",
  request: "Raiders send a request; an officer lets them in.",
  invite: "Only raiders an officer invites can join.",
};

type Run = (action: string, body?: Record<string, unknown>) => Promise<ActResult>;
type RunParty = (action: string, body?: Record<string, unknown>) => Promise<ActResult>;

/** Mute is the viewer's own (docs/GUILDS.md): nicknames hidden in this browser's guild chat. */
function readMuted(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(MUTED_KEY) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
  } catch {
    return [];
  }
}
function writeMuted(list: string[]) {
  try {
    window.localStorage.setItem(MUTED_KEY, JSON.stringify(list));
  } catch {
    // Private mode: the mute lasts until the page reloads.
  }
}

/**
 * Guild (menu panel, drawer from the right; docs/GUILDS.md layer 1). Guild tab: without a guild —
 * invites, Create ($10 in SPOILS: an order holds the name and tag, the payment founds the guild), search
 * and the open guilds list; with one — the header, members with
 * presence and one-tap party actions (Invite to party / Ask to join), member tools by role, the invite
 * link and Leave. Chat tab: the guild chat (polled every few seconds, Mute / Report / Delete). Manage
 * tab: requests and invites (officers), settings and Disband (leader). Season tab (season-tab.tsx): the
 * season pass and the guild's season points. «Verified» checks (the season pass) next to nicknames.
 * Registered users only; no
 * <form> anywhere (the iDos frame drops form submits): buttons and Enter.
 */
export function GuildPanel({ tab, onTab }: { tab: string; onTab: (t: string) => void }) {
  const { registered, sessionLoading, sessionKind, visible } = useLobby();
  const { state: social, act } = useParty();
  const [data, setData] = useState<GuildStateDto | null>(null);
  const [error, setError] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const res = await fetch("/api/guild", { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as GuildStateDto | null;
      if (my !== seq.current) return;
      if (!res.ok || !body || !Array.isArray(body.invites)) throw new Error("bad");
      setData(body);
      setError(false);
    } catch {
      if (my === seq.current) setError(true);
    }
  }, []);

  useEffect(() => {
    if (!registered || !visible) return;
    void load();
    const id = window.setInterval(() => void load(), REFRESH_MS);
    return () => window.clearInterval(id);
  }, [registered, visible, load]);

  const say = useCallback((r: ActResult) => {
    setNote({ ok: r.ok, text: r.message });
    playUi(r.ok ? "click" : "error");
  }, []);
  const run: Run = useCallback(
    async (action, body) => {
      const r = await act("guild", action, body);
      say(r);
      await load();
      return r;
    },
    [act, load, say],
  );
  const runParty: RunParty = useCallback(
    async (action, body) => {
      const r = await act("party", action, body);
      say(r);
      void load();
      return r;
    },
    [act, load, say],
  );

  if (!registered) return <GuildGate loading={sessionLoading} guest={sessionKind === "guest"} tab={tab} />;

  const guild = data?.guild ?? null;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 short:gap-2">
      <p className="font-body min-h-5 shrink-0 text-sm" role="status" aria-live="polite">
        {note && <span className={note.ok ? "text-zooa-lime" : "text-rose-300"}>{note.text}</span>}
      </p>
      {!data ? (
        <LoadState error={error} onRetry={() => void load()} />
      ) : tab === "season" ? (
        <SeasonTab inGuild={guild !== null} onGuild={() => onTab("guild")} onContribution={() => onTab("contribution")} />
      ) : tab === "contribution" ? (
        <GuildContributionTab onSeason={() => onTab("season")} />
      ) : tab === "base" ? (
        guild ? (
          <GuildBaseTab run={run} say={say} />
        ) : (
          <NoGuildHint text="Join or create a guild to build its base." onGuild={() => onTab("guild")} />
        )
      ) : tab === "chat" ? (
        guild ? (
          <ChatTab guild={guild} onError={(t) => say({ ok: false, message: t })} />
        ) : (
          <NoGuildHint text="Join or create a guild to chat with it." onGuild={() => onTab("guild")} />
        )
      ) : tab === "manage" ? (
        guild ? (
          <ManageTab guild={guild} run={run} />
        ) : (
          <MyRequests data={data} run={run} onGuild={() => onTab("guild")} />
        )
      ) : guild ? (
        <GuildTab
          guild={guild}
          party={social?.party ?? null}
          run={run}
          runParty={runParty}
          onChat={() => onTab("chat")}
          onManage={() => onTab("manage")}
          onSeason={() => onTab("season")}
          onBase={() => onTab("base")}
        />
      ) : (
        <NoGuildTab data={data} run={run} reload={load} say={say} />
      )}
    </div>
  );
}

function GuildGate({ loading, guest, tab }: { loading: boolean; guest: boolean; tab: string }) {
  const sp = useSearchParams();
  if (loading) return <div className="py-6" aria-busy="true" />;
  // From the /g/<TAG> invite page: come back to that guild after signing up.
  const linked = parseGuildTag(sp?.get("guild") ?? "");
  const back = encodeURIComponent(linked ? `/play?guild=${linked}` : panelHref({ panel: "guild", tab }));
  return (
    <div className="my-auto py-6 short:py-0">
      <div className="toon-panel mx-auto max-w-xl bg-[#161b28]/95 p-8 text-center short:p-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/lobby/menu_guilds.png" alt="" className="mx-auto h-20 w-20 object-contain short:h-12 short:w-12" draggable={false} />
        <h2 className="toon-text mt-4 text-3xl tracking-wide text-zooa-lime short:mt-2 short:text-2xl">Register to join a guild</h2>
        <p className="font-body mx-auto mt-3 max-w-[44ch] text-base text-white/75">
          Guilds are for registered raiders: a crew for your parties, a guild chat and your tag over your head on the map.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-3 short:mt-3">
          <Link href={`/auth/register?next=${back}`} className="toon-btn min-h-12 px-6 text-lg">
            <span className="optical-center">Register</span>
          </Link>
          {!guest && (
            <Link href={`/auth/login?next=${back}`} className="toon-btn-ghost min-h-12 px-6 text-base">
              <span className="optical-center">Sign in</span>
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

function LoadState({ error, onRetry }: { error: boolean; onRetry: () => void }) {
  if (error) {
    return (
      <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
        <p className="font-body text-white/75">Couldn&apos;t load your guild.</p>
        <button type="button" onClick={onRetry} className="toon-btn-ghost mt-4 min-h-11 px-5 text-sm">
          <span className="optical-center">Retry</span>
        </button>
      </div>
    );
  }
  return (
    <ul className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-hidden" aria-busy="true" aria-label="Loading">
      {Array.from({ length: 5 }, (_, i) => (
        <li key={i} className="h-14 animate-pulse rounded-xl bg-white/[0.06] motion-reduce:animate-none" />
      ))}
    </ul>
  );
}

function NoGuildHint({ text, onGuild }: { text: string; onGuild: () => void }) {
  return (
    <div className="toon-panel bg-[#161b28]/95 p-6 text-center">
      <p className="font-body text-white/80">{text}</p>
      <button type="button" onClick={onGuild} className="toon-btn mt-4 min-h-12 px-6 text-base">
        <span className="optical-center">Find a guild</span>
      </button>
    </div>
  );
}

function Row({ children, className }: { children: React.ReactNode; className?: string }) {
  return <li className={clsx("flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 rounded-xl bg-white/[0.04] px-2 py-1.5 short:min-h-12 short:py-1", className)}>{children}</li>;
}

/** The guild tag in the guild's tag colour and frame (B-7; lime without a design). */
function TagChip({ tag, look, className }: { tag: string; look?: GuildLookDto | null; className?: string }) {
  return <GuildTag tag={tag} look={look} className={clsx("text-sm", className)} />;
}

function GuildLine({ g, sub }: { g: GuildListItemDto; sub?: string }) {
  return (
    <span className="flex min-w-0 flex-1 items-center gap-2.5">
      <TagChip tag={g.tag} look={g.look} />
      <span className="min-w-0">
        <span className="block truncate text-base tracking-wide text-white">{g.name}</span>
        <span className="font-body block truncate text-xs text-white/70 lg:text-[0.8125rem]">
          {g.membersLabel} · {MODE_LABEL[g.joinMode]}
          {g.asRecruit ? " · Recruit seat" : ""}
          {sub ? ` · ${sub}` : g.description ? ` · ${g.description}` : ""}
        </span>
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------- no guild

/**
 * A seat for the viewer (the search says so per level, M-2: recruits below level 10); a guild from a link
 * (the public DTO) has one unless both kinds of seats are taken (the join itself checks the level).
 */
const hasSeat = (g: GuildListItemDto | GuildPublicDto) => g.seat ?? ("seats" in g ? !g.seats.full : g.members < g.maxMembers);

function NoGuildTab({ data, run, reload, say }: { data: GuildStateDto; run: Run; reload: () => Promise<void>; say: (r: ActResult) => void }) {
  const now = useNow();
  const sp = useSearchParams();
  const linked = parseGuildTag(sp?.get("guild") ?? "");
  const [query, setQuery] = useState("");
  const [list, setList] = useState<GuildListItemDto[] | null>(null);
  const [featured, setFeatured] = useState<GuildPublicDto | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // While a founding is being paid, only the Create box shows (it would sit on a later page otherwise).
  const [paying, setPaying] = useState(false);
  const searchId = useId();

  const search = useCallback(async (q: string) => {
    try {
      const res = await fetch(`/api/guild/search?q=${encodeURIComponent(q.trim())}`, { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as GuildSearchDto | null;
      setList(res.ok && body && Array.isArray(body.guilds) ? body.guilds : []);
    } catch {
      setList([]);
    }
  }, []);
  useEffect(() => {
    void search("");
  }, [search]);
  // /g/<TAG> → /play?guild=<TAG>: that guild on top.
  useEffect(() => {
    if (!linked) return;
    void fetch(`/api/guild/by-tag/${encodeURIComponent(linked)}`, { cache: "no-store" })
      .then(async (r) => (r.ok ? ((await r.json()) as GuildPublicDto) : null))
      .then(setFeatured)
      .catch(() => setFeatured(null));
  }, [linked]);

  const go = async (action: string, tag: string) => {
    setBusy(`${action}:${tag}`);
    await run(action, { tag });
    setBusy(null);
  };
  const requested = new Set(data.requests.map((r) => r.tag));
  const cooldown = data.cooldownUntil && data.cooldownUntil > now ? data.cooldownUntil : null;

  const joinButtons = (g: GuildListItemDto | GuildPublicDto) =>
    requested.has(g.tag) ? (
      <button type="button" disabled={busy !== null} onClick={() => void go("cancel-request", g.tag)} className={BTN_WHITE}>
        Cancel request
      </button>
    ) : g.joinMode === "open" ? (
      <button type="button" disabled={busy !== null || cooldown !== null || !hasSeat(g)} onClick={() => void go("join", g.tag)} className={BTN_LIME}>
        Join
      </button>
    ) : g.joinMode === "request" ? (
      <button type="button" disabled={busy !== null || cooldown !== null || !hasSeat(g)} onClick={() => void go("request", g.tag)} className={BTN_LIME}>
        Request
      </button>
    ) : (
      <span className="font-body text-xs font-bold uppercase tracking-wider text-white/60">Invite only</span>
    );

  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Guild pages">
      {cooldown && (
        <p className="paged-group font-body rounded-xl border-[3px] border-black bg-amber-300 p-3 text-sm font-bold text-black">
          You left a guild recently. You can join another one in {fmtClockS(secondsLeft(cooldown, now))}.
        </p>
      )}
      {featured && !paying && (
        <section aria-label="Guild from your link" className="paged-group">
          <ul className="paged-group">
            <Row className="bg-zooa-lime/10 ring-2 ring-zooa-lime/50">
              <GuildLine g={featured} sub={featured.leader ? `led by ${featured.leader}` : undefined} />
              {joinButtons(featured)}
            </Row>
          </ul>
        </section>
      )}
      {data.invites.length > 0 && !paying && (
        <section aria-labelledby="g-inv" className="paged-group">
          <h3 id="g-inv" className="text-lg tracking-wide text-white">
            Invites
          </h3>
          <ul className="paged-group">
            {data.invites.map((i) => (
              <Row key={i.tag} className="bg-zooa-lime/10">
                <span className="font-body flex min-w-0 flex-1 items-center gap-2 text-sm text-white">
                  <TagChip tag={i.tag} />
                  <span className="min-w-0">
                    <b className="font-display block truncate text-base tracking-wide">{i.name}</b>
                    <span className="block text-xs text-white/75">
                      from {i.from} · {i.members}/{GUILD.MAX_MEMBERS} · {fmtClockS(secondsLeft(i.expiresAt, now))}
                    </span>
                  </span>
                </span>
                <span className="flex gap-1.5">
                  <button type="button" disabled={busy !== null || cooldown !== null} onClick={() => void go("accept-invite", i.tag)} className={BTN_LIME}>
                    Join
                  </button>
                  <button type="button" disabled={busy !== null} onClick={() => void go("decline-invite", i.tag)} className={BTN_WHITE}>
                    Decline
                  </button>
                </span>
              </Row>
            ))}
          </ul>
        </section>
      )}

      {!paying && (
      <section aria-labelledby="g-find" className="paged-group">
        <h3 id="g-find" className="text-lg tracking-wide text-white">
          Find a guild
        </h3>
        <div className="flex gap-2">
          <label htmlFor={searchId} className="sr-only">
            Guild tag or name
          </label>
          <input
            id={searchId}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onEnterKey(() => void search(query))}
            placeholder="Tag or name"
            autoComplete="off"
            spellCheck={false}
            maxLength={24}
            enterKeyHint="search"
            className={clsx(INPUT, "flex-1")}
          />
          <button type="button" onClick={() => void search(query)} className={clsx(BTN_LIME, "min-h-12 px-4 text-base short:min-h-10")}>
            Search
          </button>
        </div>
        {list === null ? (
          <p className="font-body text-sm text-white/60">Loading…</p>
        ) : list.length === 0 ? (
          <p className="font-body text-sm text-white/75">{query.trim() ? "No guild matches." : "No open guilds yet — found the first one!"}</p>
        ) : (
          <ul className="paged-group">
            {list.map((g) => (
              <Row key={g.tag}>
                <GuildLine g={g} />
                {joinButtons(g)}
              </Row>
            ))}
          </ul>
        )}
      </section>
      )}

      <CreateGuild data={data} reload={reload} say={say} disabled={cooldown !== null} onPaying={setPaying} />
    </Paged>
  );
}

const usdText = (cents: number) => `$${(cents / 100).toFixed(cents % 100 === 0 ? 0 : 2)}`;

/**
 * Found a guild for SPOILS: the name and tag are checked and held by an order (POST /api/guild/create
 * → a payment intent), then paid here (PayBox: the iDos balance in the iDos frame, else the linked
 * wallet). The guild is founded by the payment's grant; an unfinished order comes back from
 * GET /api/guild (pendingCreate).
 */
function CreateGuild({
  data,
  reload,
  say,
  disabled,
  onPaying,
}: {
  data: GuildStateDto;
  reload: () => Promise<void>;
  say: (r: ActResult) => void;
  disabled: boolean;
  onPaying: (paying: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [tag, setTag] = useState("");
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<{ intent: IntentDto; name: string; tag: string } | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const nameId = useId();
  const tagId = useId();
  const price = usdText(data.limits.createUsdCents);
  const pending = data.pendingCreate && data.pendingCreate.intentId !== dismissed ? data.pendingCreate : null;
  const { intent: pendingIntent } = useIntent(!started && pending?.status === "pending" ? pending.intentId : null);
  const ready = name.trim().length >= GUILD.NAME_MIN && /^[A-Za-z0-9]{2,4}$/.test(tag.trim()) && !disabled;
  const create = async () => {
    if (!ready || busy) return;
    setBusy(true);
    try {
      const r = await api<GuildCreateOkBody>("/api/guild/create", { body: { name: name.trim(), tag: tag.trim().toUpperCase() } });
      setStarted({ intent: r.intent, name: r.name, tag: r.tag });
      say({ ok: true, message: r.message });
    } catch (e) {
      say({ ok: false, message: e instanceof ApiCallError || e instanceof Error ? e.message : "Something went wrong. Try again." });
    } finally {
      setBusy(false);
    }
  };
  const paid = async () => {
    setStarted(null);
    setName("");
    setTag("");
    say({ ok: true, message: "Paid. Your guild is founded — invite your crew!" });
    await reload();
  };
  const box = started
    ? { intent: started.intent, name: started.name, tag: started.tag }
    : pending && pendingIntent
      ? { intent: pendingIntent, name: pending.name, tag: pending.tag }
      : null;
  const paying = box !== null;
  useEffect(() => onPaying(paying), [paying, onPaying]);
  return (
    <section aria-labelledby="g-create" className="paged-group rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
      <h3 id="g-create" className="text-lg tracking-wide text-white">
        Found a guild
      </h3>
      <p className="font-body text-sm text-white/75">
        Up to {GUILD.MAX_MEMBERS} raiders. Costs <b className="text-amber-300">{price} in SPOILS</b> once — {spendShareWord(poolSpendPct()).toLowerCase()} of it goes to the season prize pool. The tag
        shows before your name on the map.
      </p>
      <OfficialRulesLink />
      {pending?.status === "paid" && !started && (
        <p className="font-body rounded-xl border-2 border-black bg-amber-300 p-2 text-sm font-bold text-black">
          Payment for [{pending.tag}] {pending.name} received.{" "}
          {pending.grantError === "in_guild"
            ? "Leave your current guild and it is founded right away."
            : "Founding it… it is retried automatically; reopen this tab in a moment."}
        </p>
      )}
      {box ? (
        <PayBox
          intent={box.intent}
          label={`Found [${box.tag}] ${box.name}`}
          onDone={() => void paid()}
          onCancel={() => {
            if (!started && pending) setDismissed(pending.intentId);
            setStarted(null);
          }}
        />
      ) : (
        <div className="flex flex-wrap gap-2">
          <label htmlFor={nameId} className="sr-only">
            Guild name
          </label>
          <input
            id={nameId}
            value={name}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={onEnterKey(() => void create())}
            placeholder={`Name (${GUILD.NAME_MIN}–${GUILD.NAME_MAX})`}
            autoComplete="off"
            maxLength={GUILD.NAME_MAX}
            enterKeyHint="next"
            className={clsx(INPUT, "flex-[2_1_12rem]")}
          />
          <label htmlFor={tagId} className="sr-only">
            Guild tag
          </label>
          <input
            id={tagId}
            value={tag}
            onChange={(e) => setTag(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
            onKeyDown={onEnterKey(() => void create())}
            placeholder="TAG"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={GUILD.TAG_MAX}
            enterKeyHint="done"
            className={clsx(INPUT, "w-24 flex-[0_0_6rem] text-center font-bold uppercase tracking-widest")}
          />
          <button type="button" onClick={() => void create()} disabled={!ready || busy} className={clsx(BTN_LIME, "min-h-12 px-4 text-base short:min-h-10")}>
            {busy ? "Checking…" : `Create · ${price} in SPOILS`}
          </button>
        </div>
      )}
      {!box && <p className="font-body text-xs text-white/60">{createHoldLabel()}</p>}
    </section>
  );
}

function MyRequests({ data, run, onGuild }: { data: GuildStateDto; run: Run; onGuild: () => void }) {
  const [busy, setBusy] = useState(false);
  if (data.requests.length === 0) return <NoGuildHint text="No open requests. Find a guild and send one." onGuild={onGuild} />;
  return (
    <Paged gap={6} minCol={340} maxCols={2} label="Request pages">
      <h3 className="paged-group text-lg tracking-wide text-white">
        Your requests{" "}
        <span className="font-body text-sm font-normal text-white/70">
          {data.requests.length}/{data.limits.maxRequests}
        </span>
      </h3>
      <ul className="paged-group">
        {data.requests.map((r) => (
          <Row key={r.tag}>
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <TagChip tag={r.tag} />
              <span className="truncate text-base text-white">{r.name}</span>
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await run("cancel-request", { tag: r.tag });
                setBusy(false);
              }}
              className={BTN_WHITE}
            >
              Cancel
            </button>
          </Row>
        ))}
      </ul>
    </Paged>
  );
}

// ---------------------------------------------------------------------------- in a guild

function GuildTab({
  guild,
  party,
  run,
  runParty,
  onChat,
  onManage,
  onSeason,
  onBase,
}: {
  guild: GuildDto;
  party: PartyDto | null;
  run: Run;
  runParty: RunParty;
  onChat: () => void;
  onManage: () => void;
  onSeason: () => void;
  onBase: () => void;
}) {
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const online = guild.members.filter((m) => m.presence !== "offline").length;
  const officer = guild.myRole !== "member";
  const link = typeof window === "undefined" ? `/g/${guild.tag}` : `${window.location.origin}/g/${guild.tag}`;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3 short:p-2">
        <TagChip tag={guild.tag} look={guild.look} className="text-base" />
        <GuildEmblem emblem={guild.look.emblem} size={32} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate text-xl tracking-wide text-white short:text-lg">{guild.name}</h3>
          <p className="font-body truncate text-xs text-white/70 lg:text-[0.8125rem]">
            {guild.baseLabel} · {guild.seats.label} · {online} online · {guild.members.filter((m) => m.verified).length} verified · {MODE_LABEL[guild.joinMode]}
          </p>
          {guild.description && <p className="font-body mt-1 line-clamp-2 text-sm text-white/80">{guild.description}</p>}
        </div>
        <span className="flex flex-wrap gap-1.5">
          <button type="button" onClick={onBase} className={BTN_DARK}>
            Base
          </button>
          <button type="button" onClick={onChat} className={BTN_DARK}>
            Chat{guild.unread > 0 ? ` · ${guild.unread}` : ""}
          </button>
          <button type="button" onClick={onSeason} className={BTN_LIME}>
            Season
          </button>
          {officer && (
            <button type="button" onClick={onManage} className={BTN_DARK}>
              Requests{guild.requests.length > 0 ? ` · ${guild.requests.length}` : ""}
            </button>
          )}
        </span>
      </header>
      {guild.pending.length > 0 && <PendingList guild={guild} run={run} />}
      <Paged as="ul" gap={6} minCol={340} maxCols={2} label="Member pages">
        {guild.members.map((m) => (
          <MemberRow key={m.nickname} m={m} guild={guild} party={party} run={run} runParty={runParty} />
        ))}
      </Paged>
      <div className="flex shrink-0 flex-wrap gap-2">
        <button type="button" onClick={() => void copy()} className={BTN_LIME} aria-label={`Copy the guild link ${link}`}>
          {copied ? "Link copied" : "Copy invite link"}
        </button>
        {confirmLeave && guild.season.leaveBlocked ? (
          <>
            <p className="font-body w-full text-sm text-amber-200" role="alert">
              {guild.season.leaveBlocked}
            </p>
            <button type="button" onClick={() => setConfirmLeave(false)} className={BTN_WHITE}>
              OK
            </button>
          </>
        ) : confirmLeave ? (
          <>
            {!guild.season.final && (guild.season.myPoints > 0 || guild.season.rosterLocked) && (
              <p className="font-body w-full text-sm text-amber-200" role="alert">
                {guild.season.leaveLabel}
              </p>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                await run("leave");
                setBusy(false);
                setConfirmLeave(false);
              }}
              className={BTN_RED}
            >
              {guild.members.length === 1 ? "Yes, leave (disbands it)" : "Yes, leave"}
            </button>
            <button type="button" onClick={() => setConfirmLeave(false)} className={BTN_WHITE}>
              Stay
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setConfirmLeave(true)} className={BTN_WHITE} title={leaveCooldownLabel()}>
            Leave guild
          </button>
        )}
      </div>
    </>
  );
}

/** Delayed kicks, leader transfers and disbands (M-5, M-6, the top-10 delay): any officer cancels. */
function PendingList({ guild, run }: { guild: GuildDto; run: Run }) {
  const now = useNow();
  const [busy, setBusy] = useState(false);
  const officer = guild.myRole !== "member";
  const cancel = async (p: GuildDto["pending"][number]) => {
    setBusy(true);
    await run(p.kind === "disband" ? "disband-cancel" : `${p.kind}-cancel`, p.nickname ? { nickname: p.nickname } : {});
    setBusy(false);
  };
  return (
    <ul className="flex shrink-0 flex-col gap-1.5" aria-label="Pending guild actions">
      {guild.pending.map((p) => (
        <Row key={`${p.kind}-${p.nickname ?? ""}`} className="border-2 border-dashed border-amber-200/50 bg-transparent">
          <span className="font-body min-w-0 flex-1 text-sm text-amber-100">
            {p.label} · <span className="tabular-nums">{fmtClockS(secondsLeft(p.runAt, now))}</span>
          </span>
          {officer && (
            <button type="button" disabled={busy} onClick={() => void cancel(p)} className={BTN_WHITE}>
              Cancel it
            </button>
          )}
        </Row>
      ))}
    </ul>
  );
}

function MemberRow({
  m,
  guild,
  party,
  run,
  runParty,
}: {
  m: GuildMemberDto;
  guild: GuildDto;
  party: PartyDto | null;
  run: Run;
  runParty: RunParty;
}) {
  const myRole = guild.myRole;
  const [tools, setTools] = useState(false);
  const [confirm, setConfirm] = useState<"kick" | "transfer" | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const t = window.setTimeout(() => setConfirm(null), 5_000);
    return () => window.clearTimeout(t);
  }, [confirm]);
  const go = async (fn: Run, action: string) => {
    setBusy(true);
    await fn(action, { nickname: m.nickname });
    setBusy(false);
    setConfirm(null);
    setTools(false);
  };
  const pa = partyActionFor(m, party);
  const canKick = !m.you && (myRole === "leader" || (myRole === "officer" && m.role === "member"));
  const leader = myRole === "leader" && !m.you;
  const sub =
    m.party === "mine" ? `${PRESENCE_LABEL[m.presence]} · In your party` : m.party === "other" ? `${PRESENCE_LABEL[m.presence]} · In a party` : undefined;
  return (
    <Row className={m.you ? "ring-2 ring-zooa-lime/50" : undefined}>
      <span className="flex min-w-0 flex-1 items-center gap-2.5">
        <LevelBadge level={m.level} size="sm" />
        <span className="min-w-0">
          <span className="flex min-w-0 items-center gap-1.5 text-base tracking-wide text-white">
            <span className="truncate">{m.you ? `${m.nickname} (you)` : m.nickname}</span>
            {m.verified && <VerifiedBadge />}
          </span>
          <span className="font-body flex items-center gap-1.5 text-xs text-white/75 lg:text-[0.8125rem]">
            <PresenceDot presence={m.presence} className="h-2.5 w-2.5 border" />
            {sub ?? PRESENCE_LABEL[m.presence]}
          </span>
          {m.recruit && <span className="font-body block text-xs text-amber-200 lg:text-[0.8125rem]">{m.recruit}</span>}
        </span>
      </span>
      <span
        className={clsx(
          "font-body rounded-full border-2 border-black px-2 py-0.5 text-xs font-bold lg:text-[0.8125rem]",
          m.role === "leader" ? CHIP_TONE.lime : m.role === "officer" ? CHIP_TONE.sky : CHIP_TONE.grey,
        )}
      >
        {ROLE_LABEL[m.role]}
      </span>
      <span className="flex flex-wrap gap-1.5">
        {confirm ? (
          <>
            {confirm === "transfer" && !guild.officerRoom && m.role === "member" && (
              <span className="font-body w-full text-xs text-amber-200 lg:text-[0.8125rem]">You step down to Member: the base has no officer seat free.</span>
            )}
            <button type="button" disabled={busy} onClick={() => void go(run, confirm)} className={BTN_RED}>
              {confirm === "kick" ? "Yes, kick" : "Yes, make leader"}
            </button>
            <button type="button" onClick={() => setConfirm(null)} className={BTN_WHITE}>
              Cancel
            </button>
          </>
        ) : tools ? (
          <>
            {leader && m.role === "member" && !m.recruit && (
              <>
                <button
                  type="button"
                  disabled={busy || !guild.officerRoom}
                  onClick={() => void go(run, "promote")}
                  className={BTN_WHITE}
                  title={guild.officerRoom ? undefined : "Upgrade the base for more officer seats"}
                >
                  Make officer
                </button>
                <span className="font-body self-center text-xs text-white/70 lg:text-[0.8125rem]">{guild.officersLabel}</span>
              </>
            )}
            {leader && m.role === "officer" && (
              <button type="button" disabled={busy} onClick={() => void go(run, "demote")} className={BTN_WHITE}>
                Demote
              </button>
            )}
            {leader && !m.recruit && (
              <button type="button" disabled={busy} onClick={() => setConfirm("transfer")} className={BTN_WHITE}>
                Make leader
              </button>
            )}
            {canKick && (
              <button type="button" disabled={busy} onClick={() => setConfirm("kick")} className={BTN_DARK}>
                Kick
              </button>
            )}
            <button type="button" onClick={() => setTools(false)} className={BTN_DARK} aria-label="Close member tools">
              <span aria-hidden>✕</span>
            </button>
          </>
        ) : (
          <>
            {pa === "invite" && (
              <button type="button" disabled={busy} onClick={() => void go(runParty, "invite")} className={BTN_LIME} aria-label={`Invite ${m.nickname} to your party`}>
                Invite to party
              </button>
            )}
            {pa === "ask" && (
              <button type="button" disabled={busy} onClick={() => void go(runParty, "ask")} className={BTN_LIME} aria-label={`Ask to join ${m.nickname}'s party`}>
                Ask to join
              </button>
            )}
            {(canKick || leader) && (
              <button type="button" onClick={() => setTools(true)} className={BTN_DARK} aria-label={`Manage ${m.nickname}`}>
                <span aria-hidden>⋯</span>
              </button>
            )}
          </>
        )}
      </span>
    </Row>
  );
}

// ---------------------------------------------------------------------------- chat

function ChatTab({ guild, onError }: { guild: GuildDto; onError: (text: string) => void }) {
  const { visible } = useLobby();
  const { reload: reloadParty } = useParty();
  const [lines, setLines] = useState<GuildChatLineDto[]>([]);
  const [canModerate, setCanModerate] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [muted, setMuted] = useState<string[]>([]);
  const [open, setOpen] = useState<number | null>(null);
  const last = useRef(0);
  const box = useRef<HTMLOListElement>(null);
  const stick = useRef(true);
  const inputId = useId();

  useEffect(() => setMuted(readMuted()), []);
  // A new guild (left one, joined another): start over.
  useEffect(() => {
    last.current = 0;
    setLines([]);
    setLoaded(false);
  }, [guild.tag]);

  const poll = useCallback(async () => {
    try {
      const res = await fetch(`/api/guild/chat?after=${last.current}`, { credentials: "include", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as GuildChatDto | null;
      if (!res.ok || !body || !Array.isArray(body.messages)) return;
      setCanModerate(body.canModerate);
      setLoaded(true);
      if (body.messages.length === 0) return;
      const max = body.messages[body.messages.length - 1]!.id;
      if (max > last.current) {
        last.current = max;
        setLines((prev) => [...prev, ...body.messages.filter((m) => !prev.some((p) => p.id === m.id))].slice(-GUILD.CHAT_KEEP));
        void reloadParty();
      }
    } catch {
      // The next poll tries again.
    }
  }, [reloadParty]);

  useEffect(() => {
    if (!visible) return;
    void poll();
    const id = window.setInterval(() => void poll(), GUILD.CHAT_POLL_MS);
    return () => window.clearInterval(id);
  }, [visible, poll]);

  // Keep the newest line in view unless the reader scrolled up.
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    try {
      const res = await fetch("/api/guild/chat", {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: t }),
      });
      if (res.ok) {
        setText("");
        stick.current = true;
        await poll();
      } else {
        onError(socialErrorText(res.status, await res.json().catch(() => null)));
      }
    } catch {
      onError(socialErrorText(0, null));
    }
    setSending(false);
  };

  const lineAction = async (action: "chat-delete" | "chat-report", id: number) => {
    try {
      const res = await fetch(`/api/guild/${action}`, {
        method: "POST",
        credentials: "include",
        cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id }),
      });
      const body = (await res.json().catch(() => null)) as { message?: string } | null;
      if (!res.ok) onError(socialErrorText(res.status, body));
      else if (action === "chat-delete") setLines((prev) => prev.filter((l) => l.id !== id));
      else onError(body?.message ?? "Reported.");
    } catch {
      onError(socialErrorText(0, null));
    }
    setOpen(null);
  };
  const toggleMute = (nick: string) => {
    const next = muted.includes(nick) ? muted.filter((n) => n !== nick) : [...muted, nick];
    setMuted(next);
    writeMuted(next);
    setOpen(null);
  };

  const shown = useMemo(() => lines.filter((l) => l.kind === "system" || !muted.includes(l.nickname)), [lines, muted]);
  const hidden = lines.length - shown.length;

  return (
    <>
      <ol
        ref={box}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
        className="font-body flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto overscroll-contain rounded-2xl border-[3px] border-black bg-[#0f131c]/95 p-2 text-sm"
        aria-label="Guild chat"
        aria-live="polite"
        aria-busy={!loaded}
      >
        {loaded && shown.length === 0 && <li className="m-auto text-white/60">No messages yet. Say hi to your guild!</li>}
        {shown.map((l) =>
          l.kind === "system" ? (
            <li key={l.id} className="px-1 text-center text-xs italic text-white/55">
              {l.body}
            </li>
          ) : (
            <li key={l.id} className={clsx("group rounded-lg px-1.5 py-0.5", l.mine ? "bg-zooa-lime/10" : "hover:bg-white/[0.04]")}>
              <button
                type="button"
                onClick={() => setOpen(open === l.id ? null : l.id)}
                className="w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime/70"
                aria-expanded={open === l.id}
              >
                <b className={clsx("font-display tracking-wide", l.mine ? "text-zooa-lime" : "text-sky-200")}>{l.nickname}</b>
                <span className="ml-1.5 text-[0.7rem] tabular-nums text-white/40">
                  {new Date(l.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </span>
                <span className="block break-words text-white/90">{l.body}</span>
              </button>
              {open === l.id && (
                <span className="mt-1 flex flex-wrap gap-1.5">
                  {!l.mine && (
                    <button type="button" onClick={() => toggleMute(l.nickname)} className={clsx(BTN_WHITE, "min-h-9 text-xs")}>
                      Mute {l.nickname}
                    </button>
                  )}
                  {!l.mine && (
                    <button type="button" onClick={() => void lineAction("chat-report", l.id)} className={clsx(BTN_DARK, "min-h-9 text-xs")}>
                      Report
                    </button>
                  )}
                  {canModerate && (
                    <button type="button" onClick={() => void lineAction("chat-delete", l.id)} className={clsx(BTN_RED, "min-h-9 text-xs")}>
                      Delete
                    </button>
                  )}
                </span>
              )}
            </li>
          ),
        )}
      </ol>
      {hidden > 0 && (
        <p className="font-body shrink-0 text-xs text-white/60">
          {hidden} hidden from muted players ·{" "}
          <button
            type="button"
            className="underline underline-offset-2"
            onClick={() => {
              setMuted([]);
              writeMuted([]);
            }}
          >
            Unmute all
          </button>
        </p>
      )}
      {/* No <form>: the iDos frame drops form submits (lib/enter-key.ts). */}
      <div className="flex shrink-0 gap-2">
        <label htmlFor={inputId} className="sr-only">
          Message to your guild
        </label>
        <input
          id={inputId}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onEnterKey(() => void send())}
          placeholder="Message your guild"
          autoComplete="off"
          maxLength={GUILD.CHAT_MAX_CHARS}
          enterKeyHint="send"
          className={clsx(INPUT, "flex-1")}
        />
        <button type="button" onClick={() => void send()} disabled={sending || text.trim().length === 0} className={clsx(BTN_LIME, "min-h-12 px-4 text-base short:min-h-10")}>
          Send
        </button>
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------- manage

function ManageTab({ guild, run }: { guild: GuildDto; run: Run }) {
  const now = useNow();
  const officer = guild.myRole !== "member";
  const [busy, setBusy] = useState<string | null>(null);
  const [nick, setNick] = useState("");
  const [friends, setFriends] = useState<FriendsDto | null>(null);
  const inputId = useId();
  const memberNames = useMemo(() => new Set(guild.members.map((m) => m.nickname)), [guild.members]);
  const invitedNames = useMemo(() => new Set(guild.invited.map((i) => i.nickname)), [guild.invited]);

  useEffect(() => {
    if (!officer) return;
    void fetch("/api/friends", { credentials: "include", cache: "no-store" })
      .then(async (r) => (r.ok ? ((await r.json()) as FriendsDto) : null))
      .then(setFriends)
      .catch(() => setFriends(null));
  }, [officer]);

  const go = async (action: string, body: Record<string, unknown>, key: string) => {
    setBusy(key);
    const r = await run(action, body);
    setBusy(null);
    return r;
  };
  const invite = async () => {
    const n = nick.trim().replace(/^@/, "");
    if (n.length < 2 || busy) return;
    const r = await go("invite", { nickname: n }, "invite");
    if (r.ok) setNick("");
  };
  const friendPicks = (friends?.friends ?? []).filter((f) => !memberNames.has(f.nickname) && !invitedNames.has(f.nickname)).slice(0, 8);

  return (
    <Paged gap={8} minCol={340} maxCols={2} label="Manage pages">
      {!officer && (
        <p className="paged-group font-body rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-4 text-sm text-white/80">
          Officers and the leader handle requests and invites. Ask them to invite your friends — or share the guild link from the Guild tab.
        </p>
      )}
      {officer && (
        <section aria-labelledby="g-req" className="paged-group">
          <h3 id="g-req" className="text-lg tracking-wide text-white">
            Requests
          </h3>
          {guild.requests.length > 0 && (
            <p className="font-body flex items-center gap-1.5 text-xs text-white/65">
              <VerifiedBadge /> = has the season pass: only verified members can receive season prizes.
            </p>
          )}
          {guild.requests.length === 0 ? (
            <p className="font-body text-sm text-white/75">No requests waiting.</p>
          ) : (
            <ul className="paged-group">
              {guild.requests.map((r) => (
                <Row key={r.nickname}>
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    <LevelBadge level={r.level} size="sm" />
                    <span className="truncate text-base tracking-wide text-white">{r.nickname}</span>
                    {r.verified && <VerifiedBadge />}
                  </span>
                  <span className="flex gap-1.5">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void go("accept-request", { nickname: r.nickname }, `a:${r.nickname}`)}
                      className={BTN_LIME}
                    >
                      Accept
                    </button>
                    <button type="button" disabled={busy !== null} onClick={() => void go("decline-request", { nickname: r.nickname }, `d:${r.nickname}`)} className={BTN_WHITE}>
                      Decline
                    </button>
                  </span>
                </Row>
              ))}
            </ul>
          )}
        </section>
      )}
      {officer && (
        <section aria-labelledby="g-invite" className="paged-group">
          <h3 id="g-invite" className="text-lg tracking-wide text-white">
            Invite <span className="font-body text-sm font-normal text-white/70">{inviteTtlLabel()}</span>
          </h3>
          <div className="flex gap-2">
            <label htmlFor={inputId} className="sr-only">
              Raider nickname
            </label>
            <input
              id={inputId}
              value={nick}
              onChange={(e) => setNick(e.target.value)}
              onKeyDown={onEnterKey(() => void invite())}
              placeholder="Invite a raider by nickname"
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              maxLength={17}
              enterKeyHint="send"
              className={clsx(INPUT, "flex-1")}
            />
            <button type="button" onClick={() => void invite()} disabled={busy !== null || nick.trim().length < 2} className={clsx(BTN_LIME, "min-h-12 px-4 text-base short:min-h-10")}>
              Invite
            </button>
          </div>
          {friendPicks.length > 0 && (
            <ul className="paged-group">
              {friendPicks.map((f) => (
                <Row key={f.nickname}>
                  <span className="flex min-w-0 flex-1 items-center gap-2.5">
                    <LevelBadge level={f.level} size="sm" />
                    <span className="min-w-0">
                      <span className="block truncate text-base tracking-wide text-white">{f.nickname}</span>
                      <span className="font-body flex items-center gap-1.5 text-xs text-white/75">
                        <PresenceDot presence={f.presence} className="h-2.5 w-2.5 border" />
                        Friend · {PRESENCE_LABEL[f.presence]}
                      </span>
                    </span>
                  </span>
                  <button type="button" disabled={busy !== null} onClick={() => void go("invite", { nickname: f.nickname }, `i:${f.nickname}`)} className={BTN_LIME}>
                    Invite
                  </button>
                </Row>
              ))}
            </ul>
          )}
          {guild.invited.length > 0 && (
            <ul className="paged-group">
              {guild.invited.map((i) => (
                <Row key={`inv-${i.nickname}`} className="border-2 border-dashed border-white/20 bg-transparent">
                  <span className="font-body min-w-0 flex-1 text-sm text-white/70">
                    <b className="font-display text-base tracking-wide text-white/85">{i.nickname}</b>
                    {i.verified && <VerifiedBadge className="ml-1 align-middle" />} · invited ·{" "}
                    <span className="tabular-nums">{fmtClockS(secondsLeft(i.expiresAt, now))}</span>
                  </span>
                  <button type="button" disabled={busy !== null} onClick={() => void go("uninvite", { nickname: i.nickname }, `u:${i.nickname}`)} className={BTN_WHITE}>
                    Cancel
                  </button>
                </Row>
              ))}
            </ul>
          )}
        </section>
      )}
      {guild.myRole === "leader" && <Settings guild={guild} run={run} />}
    </Paged>
  );
}

function Settings({ guild, run }: { guild: GuildDto; run: Run }) {
  const [desc, setDesc] = useState(guild.description);
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [typed, setTyped] = useState("");
  const descId = useId();
  const tagId = useId();
  // M-6: a guild with season points disbands 72 h after the leader confirms with the tag (officers can
  // cancel); from the roster lock (or once in the top 10) it cannot disband until the season is final.
  const scheduled = guild.season.hasPoints;
  const pendingDisband = guild.pending.some((p) => p.kind === "disband");
  useEffect(() => setDesc(guild.description), [guild.description]);
  const save = async (body: Record<string, unknown>) => {
    setBusy(true);
    await run("settings", body);
    setBusy(false);
  };
  return (
    <section aria-labelledby="g-settings" className="paged-group rounded-2xl border-[3px] border-black bg-[#161b28]/95 p-3">
      <h3 id="g-settings" className="text-lg tracking-wide text-white">
        Settings
      </h3>
      <div role="radiogroup" aria-label="Who can join" className="flex flex-wrap gap-1.5">
        {(["open", "request", "invite"] as const).map((m) => (
          <button
            key={m}
            type="button"
            role="radio"
            aria-checked={guild.joinMode === m}
            disabled={busy}
            onClick={() => guild.joinMode !== m && void save({ joinMode: m })}
            className={guild.joinMode === m ? BTN_LIME : BTN_DARK}
          >
            {MODE_LABEL[m]}
          </button>
        ))}
      </div>
      <p className="font-body text-xs text-white/70">{MODE_HINT[guild.joinMode]}</p>
      <label htmlFor={descId} className="font-body text-sm font-bold text-white/85">
        Description <span className="font-normal text-white/60">({desc.length}/{GUILD.DESCRIPTION_MAX})</span>
      </label>
      <textarea
        id={descId}
        value={desc}
        onChange={(e) => setDesc(e.target.value.replace(/\n/g, " "))}
        onKeyDown={onEnterKey(() => void save({ description: desc }))}
        maxLength={GUILD.DESCRIPTION_MAX}
        rows={2}
        placeholder="What your guild is about: schedule, language, goals"
        className={clsx(INPUT, "min-h-16 w-full resize-none py-2")}
      />
      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy || desc === guild.description} onClick={() => void save({ description: desc })} className={BTN_LIME}>
          Save description
        </button>
        {guild.season.disbandLocked ? (
          <p className="font-body text-sm text-white/70">{BASE.DISBAND_LOCKED_LABEL}</p>
        ) : pendingDisband ? null : confirm ? (
          <>
            {scheduled && (
              <>
                <p className="font-body w-full text-sm text-amber-200">{disbandScheduledLabel()}</p>
                <label htmlFor={tagId} className="sr-only">
                  Type the guild tag to confirm
                </label>
                <input
                  id={tagId}
                  value={typed}
                  onChange={(e) => setTyped(e.target.value)}
                  placeholder={`Type ${guild.tag} to confirm`}
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={GUILD.TAG_MAX + 2}
                  className={clsx(INPUT, "w-40")}
                />
              </>
            )}
            <button
              type="button"
              disabled={busy || (scheduled && parseGuildTag(typed) !== guild.tag)}
              onClick={async () => {
                setBusy(true);
                await run("disband", scheduled ? { confirmTag: typed } : {});
                setBusy(false);
                setConfirm(false);
                setTyped("");
              }}
              className={BTN_RED}
            >
              {scheduled ? "Schedule the disband" : "Yes, disband for good"}
            </button>
            <button type="button" onClick={() => setConfirm(false)} className={BTN_WHITE}>
              Keep the guild
            </button>
          </>
        ) : (
          <button type="button" onClick={() => setConfirm(true)} className={BTN_DARK} title={`${disbandNoteLabel()}. ${seasonTagHoldLabel()}.`}>
            Disband
          </button>
        )}
      </div>
    </section>
  );
}
