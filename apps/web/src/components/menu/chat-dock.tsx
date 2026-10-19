"use client";

/**
 * The lobby chat (docs/HEX_WORLD.md §11.6, WP-14): tabs Global · Guild · Party · Feed over lib/chat/client.ts.
 *  - PC: a dock at the bottom left, folded CHAT.UI.DOCK_FOLDED (the newest Global line and the badges), open
 *    CHAT.UI.DOCK_OPEN; Enter focuses the input, Esc folds it.
 *  - Phone / TWA: a bubble in the top bar (ChatBubble); the drawer is CHAT.UI.DRAWER_PX wide on the left in
 *    landscape and the full screen in portrait; the input sits at the bottom and follows visualViewport.
 *    Targets ≥ CHAT.UI.TOUCH_MIN_PX, text ≥ CHAT.UI.TEXT_MIN_PX, bold.
 *  - A line reads `[TAG] Nick✓ text · 2m`; a long press (a click on PC) opens Mention, Invite to party, Block,
 *    Report, Delete. At most CHAT.UI.DOM_MAX_LINES lines per tab in the DOM.
 *  - iDos: `<input enterKeyHint="send">` sends on Enter and with Send, no <form>, no outside links:
 *    `spoils.gg/g/<TAG>` and `spoils.gg/season` are buttons that open the Guild panel through the menu's history
 *    entry (`onLink`, main-menu.tsx openHref) — no page load, which in the iDos iframe would reload the game;
 *    «Register to chat» is a next/link.
 *  - States: loading, live, reconnecting, offline (the device is offline, or the network failed
 *    CHAT.POLL.CLIENT_OFFLINE_AFTER times in a row; the browser's `online` event retries at once), signed out,
 *    the Global lock for new accounts, muted (until · Appeal), guest.
 *  - Chat settings (the gear, registered players): «Hide my name in the world feed» and the blocked players with
 *    Unblock (a blocked player's lines are cut on the server, so their line menu is gone: this is the way back).
 *  - The Feed tab shows once the world feed has a line (on Steppe nothing writes it yet: HW §11.7).
 *  - `World feed in raid` (the raid ticker's switch, this device: game/feed-ticker.ts) sits in Chat settings — for
 *    guests too, the gear shows them only this — and under the Feed tab.
 *  - GuildChat (WP-14 client): the Guild panel's Chat tab is this dock's Guild channel in place (the old guild chat and
 *    its local Mute by nickname are gone; Block is the way): the same client, lines, menu and states; while it is
 *    mounted the client polls unfolded (on a phone too) and the Guild channel counts as read.
 * Polling runs only while the lobby shows (not in a raid), the tab is visible and the dock is open (on PC
 * the folded dock counts as open: it shows the newest Global line — but starts a poll at most every
 * CHAT.POLL.CLIENT_FOLDED_GAP_MS, and unfolding polls at once). Badges come from /api/party (chat:
 * guild, party, mentions) while it does not run.
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import Link from "next/link";
import clsx from "clsx";
import { CHAT, chatBadgeText, type ChatChannelKind } from "@extract/shared";
import { useLobby, useNow } from "@/lib/lobby/lobby-context";
import { ChatClient, dockLoop, keyboardSheet, type ChatSnapshot } from "@/lib/chat/client";
import type { ChatLineDto } from "@/lib/chat/lines";
import { chatLinks } from "@/lib/chat/links";
import type { ChannelInfo } from "@/lib/chat/poll";
import { useParty } from "./party-context";
import { VerifiedBadge } from "./verified-badge";
import { setFeedInRaid, useFeedInRaid } from "@/game/feed-ticker";

// ---------------------------------------------------------------------------- shared dock state

/** `embeds` — GuildChat panes mounted (the Guild panel's Chat tab): the client runs for them, unfolded. */
type DockState = { open: boolean; tab: ChatChannelKind; embeds: number };
let dock: DockState = { open: false, tab: "global", embeds: 0 };
const dockSubs = new Set<() => void>();
const setDock = (p: Partial<DockState>) => {
  dock = { ...dock, ...p };
  for (const f of dockSubs) f();
};
const subscribeDock = (f: () => void) => {
  dockSubs.add(f);
  return () => dockSubs.delete(f);
};
const getDock = () => dock;
const useDock = () => useSyncExternalStore(subscribeDock, getDock, getDock);

let clientSingleton: ChatClient | null = null;
function chatClient(): ChatClient {
  clientSingleton ??= new ChatClient();
  return clientSingleton;
}
const EMPTY_SNAP = new ChatClient().getSnapshot();
function useChat(): ChatSnapshot {
  const c = chatClient();
  return useSyncExternalStore(c.subscribe, c.getSnapshot, () => EMPTY_SNAP);
}

function useMedia(q: string): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const m = window.matchMedia(q);
    const f = () => setOn(m.matches);
    f();
    m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [q]);
  return on;
}

/** PC layout: a wide screen with a fine pointer. */
const useDesktop = () => useMedia("(min-width: 1024px) and (min-height: 600px) and (pointer: fine)");
/** The menu's landscape layout (tailwind `land`): the phone drawer is CHAT.UI.DRAWER_PX wide, else full screen. */
const useLandscape = () => useMedia("(min-width: 768px), (max-height: 500px)");

/** The visible viewport (the on-screen keyboard shrinks it): the phone drawer follows it. */
function useVisualViewport(): { height: number; top: number } | null {
  const [vv, setVv] = useState<{ height: number; top: number } | null>(null);
  useEffect(() => {
    const v = window.visualViewport;
    if (!v) return;
    // Same box, same state: a pan or a pinch fires these often, and GuildChat (up to DOM_MAX_LINES lines) re-renders on each.
    const f = () => setVv((p) => (p && p.height === v.height && p.top === v.offsetTop ? p : { height: v.height, top: v.offsetTop }));
    f();
    v.addEventListener("resize", f);
    v.addEventListener("scroll", f);
    return () => {
      v.removeEventListener("resize", f);
      v.removeEventListener("scroll", f);
    };
  }, []);
  return vv;
}

const TAB_LABEL: Readonly<Record<ChatChannelKind, string>> = { global: "Global", guild: "Guild", party: "Party", feed: "Feed" };
const TABS: readonly ChatChannelKind[] = ["global", "guild", "party", "feed"];
const kindOf = (key: string): ChatChannelKind | null => {
  for (const k of TABS) if (key.startsWith(CHAT.CHANNELS[k].prefix)) return k;
  return null;
};

/** "now", "5m", "3h", "2d". */
export function agoText(at: number, now: number): string {
  const s = Math.max(0, now - at) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86_400)}d`;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Badges for the bubble and the tabs: the client's own while it polls, else /api/party's. */
function useBadges(snap: ChatSnapshot, running: boolean): { byKind: Partial<Record<ChatChannelKind, number>>; total: number; mentions: number } {
  const party = useParty();
  const fromParty = party.state?.chat;
  return useMemo(() => {
    const byKind: Partial<Record<ChatChannelKind, number>> = {};
    if (running) {
      for (const [key, n] of Object.entries(snap.unread)) {
        const k = kindOf(key);
        if (k && k !== "feed" && n > 0) byKind[k] = (byKind[k] ?? 0) + n;
      }
    }
    // What the server counted (unread before this session, /api/party) shows until the tab is opened.
    if (fromParty) {
      const viewed = (k: ChatChannelKind) => snap.channels.some((c) => c.kind === k && snap.viewed[c.key]);
      if (fromParty.guild && !viewed("guild")) byKind.guild = Math.max(byKind.guild ?? 0, fromParty.guild);
      if (fromParty.party && !viewed("party")) byKind.party = Math.max(byKind.party ?? 0, fromParty.party);
    }
    const mentions = running ? 0 : (fromParty?.mentions ?? 0);
    const total = (byKind.guild ?? 0) + (byKind.party ?? 0) + (byKind.global ?? 0) + mentions;
    return { byKind, total, mentions };
  }, [snap.unread, snap.viewed, snap.channels, running, fromParty]);
}

function Badge({ n, className }: { n: number; className?: string }) {
  if (n <= 0) return null;
  return (
    <span className={clsx("inline-flex min-w-[1.375rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[0.8125rem] font-black leading-[1.375rem] text-white", className)}>
      {chatBadgeText(n)}
    </span>
  );
}

// ---------------------------------------------------------------------------- the bubble (phone top bar)

/** The phone's chat bubble in the top bar (HW §11.6); hidden on PC, where the dock sits at the bottom left. */
export function ChatBubble() {
  const { sessionKind } = useLobby();
  const desktop = useDesktop();
  const snap = useChat();
  const badges = useBadges(snap, chatClient().isRunning);
  if (desktop || sessionKind === "anon") return null;
  return (
    <button
      type="button"
      onClick={() => setDock({ open: true })}
      aria-label={badges.total > 0 ? "Chat, new messages" : "Chat"}
      className="menu-chip relative grid h-11 w-11 shrink-0 place-items-center bg-[#141a29]/95 text-white focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-zooa-lime/60 short:h-10 short:w-10"
    >
      <svg viewBox="0 0 24 24" className="h-6 w-6" aria-hidden fill="none" stroke="currentColor" strokeWidth={2.4} strokeLinejoin="round">
        <path d="M4 5h16v10H9l-5 4z" />
      </svg>
      <Badge n={badges.total} className="absolute -right-1.5 -top-1.5" />
    </button>
  );
}

// ---------------------------------------------------------------------------- the dock

/** Opens an in-app link of a line (`/play?guild=<TAG>`, the Guild · Season tab) in the menu; null — no menu. */
const OpenLink = createContext<((href: string) => void) | null>(null);

/**
 * The mounted dock's link opener (the menu's), for a GuildChat pane: it sits in the Guild panel, outside the dock's
 * OpenLink provider, and its lines' `spoils.gg/g/<TAG>` / `spoils.gg/season` are the same in-app buttons as in the dock.
 */
let dockLinkOpener: ((href: string) => void) | null = null;
const openFromPane = (href: string) => dockLinkOpener?.(href);

/**
 * The chat dock of the lobby (mounted by main-menu.tsx); `hidden` — a raid runs; `onLink` opens a `/play?…`
 * panel href in the menu (false — it is not one).
 */
export function ChatDock({ hidden, onLink }: { hidden: boolean; onLink: (href: string) => boolean }) {
  const { sessionKind, visible, user } = useLobby();
  const desktop = useDesktop();
  const { open, tab, embeds } = useDock();
  const snap = useChat();
  const client = chatClient();
  const userId = user?.id ?? null;
  const channel = snap.channels.find((c) => c.kind === tab) ?? null;
  const guildKey = snap.channels.find((c) => c.kind === "guild")?.key ?? null;
  const loop = dockLoop({ session: sessionKind, hidden, visible, desktop, open, embeds, tabKey: channel?.key ?? null, guildKey });

  // A new account starts over; then the loop runs while the dock is active. One effect: a reset (which stops the
  // loop) must never come after the start of the same account's loop — the user id can arrive after `active`.
  const lastUser = useRef<string | null>(null);
  const active = loop.active;
  useEffect(() => {
    if (lastUser.current !== userId) {
      lastUser.current = userId;
      client.reset();
    }
    if (active) client.start();
    else client.stop();
  }, [userId, active, client]);
  // The folded PC dock polls at the folded gap (it shows one Global line); unfolded — every line at once.
  useEffect(() => client.setFolded(loop.folded), [loop.folded, client]);
  // Paused because the account polls elsewhere: looking at the dock again resumes it.
  useEffect(() => {
    if (!active || snap.status !== "paused") return;
    const resume = () => client.start();
    window.addEventListener("focus", resume);
    window.addEventListener("pointerdown", resume);
    return () => {
      window.removeEventListener("focus", resume);
      window.removeEventListener("pointerdown", resume);
    };
  }, [active, snap.status, client]);

  // The network: back — poll now instead of after the backoff; gone — the waiting poll ends (offline at once).
  useEffect(() => {
    if (!active) return;
    const on = () => client.kick();
    const off = () => client.netDown();
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, [active, client]);

  // The channels read now — every one on screen (dockLoop): the open dock's or drawer's tab and, beside it on PC (the
  // panel opens on the right, the dock stays in view), a GuildChat pane's Guild channel.
  const readingKey = loop.reading.join(",");
  useEffect(() => client.setActive(readingKey ? readingKey.split(",") : null), [readingKey, client]);

  // The phone drawer covers the screen: it closes to show the panel. The PC dock stays (under the panel).
  const openLink = useCallback(
    (href: string) => {
      if (onLink(href) && !desktop) setDock({ open: false });
    },
    [onLink, desktop],
  );

  useEffect(() => {
    dockLinkOpener = openLink;
    return () => {
      if (dockLinkOpener === openLink) dockLinkOpener = null;
    };
  }, [openLink]);

  if (sessionKind === "anon" || hidden) return null;
  return (
    <OpenLink.Provider value={openLink}>
      {desktop ? (
        <DesktopDock snap={snap} open={open} tab={tab} channel={channel} />
      ) : open ? (
        <PhoneDrawer snap={snap} tab={tab} channel={channel} />
      ) : null}
    </OpenLink.Provider>
  );
}

function DesktopDock({ snap, open, tab, channel }: { snap: ChatSnapshot; open: boolean; tab: ChatChannelKind; channel: ChannelInfo | null }) {
  const badges = useBadges(snap, chatClient().isRunning);
  const inputRef = useRef<HTMLInputElement>(null);
  const [w, h] = open ? CHAT.UI.DOCK_OPEN : CHAT.UI.DOCK_FOLDED;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if (e.key === "Escape" && dock.open && (!typing || t === inputRef.current)) {
        setDock({ open: false });
        inputRef.current?.blur();
      } else if (e.key === "Enter" && !typing && !e.repeat && !document.querySelector('[role="dialog"][aria-modal="true"]')) {
        e.preventDefault();
        setDock({ open: true });
        requestAnimationFrame(() => inputRef.current?.focus());
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const global = snap.channels.find((c) => c.kind === "global");
  const lastGlobal = global ? [...(snap.lines[global.key] ?? [])].reverse().find((l) => l.state !== "deleted") : undefined;
  return (
    <section
      aria-label="Chat"
      className="fixed bottom-3 left-3 z-30 flex flex-col overflow-hidden rounded-2xl border border-white/10 bg-[#0d111b]/95 text-white shadow-2xl backdrop-blur"
      style={{ width: w, height: h }}
    >
      {open ? (
        <ChatPanel snap={snap} tab={tab} channel={channel} inputRef={inputRef} onClose={() => setDock({ open: false })} closeLabel="Fold chat" />
      ) : (
        <button type="button" onClick={() => setDock({ open: true })} className="flex h-full w-full items-center gap-2 px-3 text-left" aria-label="Open chat">
          <span className="font-body truncate text-[0.8125rem] font-bold text-white/80">
            {lastGlobal ? (
              lastGlobal.kind === "msg" ? (
                <>
                  <span className="text-white">{lastGlobal.nick}</span> {lastGlobal.text}
                </>
              ) : (
                <span className="italic">{lastGlobal.text}</span>
              )
            ) : (
              "Chat"
            )}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1">
            <Badge n={badges.total} />
            <svg viewBox="0 0 24 24" className="h-4 w-4 text-white/60" aria-hidden fill="none" stroke="currentColor" strokeWidth={2.4}>
              <path d="M6 15l6-6 6 6" />
            </svg>
          </span>
        </button>
      )}
    </section>
  );
}

function PhoneDrawer({ snap, tab, channel }: { snap: ChatSnapshot; tab: ChatChannelKind; channel: ChannelInfo | null }) {
  const vv = useVisualViewport();
  const landscape = useLandscape();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDock({ open: false });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label="Chat">
      <button type="button" className="absolute inset-0 hidden bg-black/50 land:block" aria-label="Close chat" onClick={() => setDock({ open: false })} />
      <section
        className="absolute left-0 flex w-full flex-col bg-[#0d111b] pl-[env(safe-area-inset-left,0px)] text-white shadow-2xl"
        style={{
          top: vv?.top ?? 0,
          height: vv ? vv.height : "100dvh",
          maxWidth: "100vw",
          ...(landscape ? { width: CHAT.UI.DRAWER_PX } : {}),
        }}
      >
        <ChatPanel snap={snap} tab={tab} channel={channel} inputRef={inputRef} onClose={() => setDock({ open: false })} closeLabel="Close chat" phone />
      </section>
    </div>
  );
}

// ---------------------------------------------------------------------------- the Guild panel's chat (WP-14 client)

/**
 * The Guild channel in place — the Guild panel's Chat tab (components/menu/panels/guild-panel.tsx) instead of the old
 * guild chat; the panel mounts it only for a member (`guildTag` — their guild now). One client with the dock: while a
 * pane is mounted the client runs (a phone too, where the dock polls only with its drawer open) and unfolded, and the
 * Guild channel counts as read (`seen`, the badges). Just joined or created: the server answers the new channel list at
 * once (membership.ts chatContextChanged); until it is here the pane says `Loading guild chat…` (never `Join a guild`)
 * and asks again (repoll) every CHAT.CACHE.CHANNELS_MS, and a new guild tag asks at once. On a phone with the keyboard
 * up the pane becomes a sheet over the visible viewport, the input at its bottom (keyboardSheet; HW §11.6).
 */
export function GuildChat({ guildTag }: { guildTag: string }) {
  const snap = useChat();
  const client = chatClient();
  const desktop = useDesktop();
  const vv = useVisualViewport();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    setDock({ embeds: dock.embeds + 1 });
    return () => setDock({ embeds: Math.max(0, dock.embeds - 1) });
  }, []);
  const channel = snap.channels.find((c) => c.kind === "guild") ?? null;
  // The list came (the client answered) and has no guild yet: ask again until it does.
  const pending = !channel && snap.status === "live";
  useEffect(() => {
    if (!pending) return;
    client.repoll();
    const id = window.setInterval(() => client.repoll(), CHAT.CACHE.CHANNELS_MS);
    return () => window.clearInterval(id);
  }, [pending, client]);
  // Another guild (left one, joined the next): its channel replaces the old one at the next answer — ask now.
  const lastTag = useRef(guildTag);
  useEffect(() => {
    if (lastTag.current === guildTag) return;
    lastTag.current = guildTag;
    client.repoll();
  }, [guildTag, client]);
  const sheet = keyboardSheet(vv, typeof document === "undefined" ? 0 : document.documentElement.clientHeight, desktop);
  // The panel's drawer keeps its entry animation's transform, which makes it the box `fixed` is measured from: the sheet
  // is placed in viewport terms through that box's origin.
  const box = useRef<HTMLElement>(null);
  const [origin, setOrigin] = useState({ x: 0, y: 0, w: 0 });
  const sheetTop = sheet?.top ?? null;
  const sheetHeight = sheet?.height ?? null;
  useLayoutEffect(() => {
    if (sheetTop === null || !box.current) return;
    const o = fixedOrigin(box.current);
    setOrigin((p) => (p.x === o.x && p.y === o.y && p.w === o.w ? p : o));
  }, [sheetTop, sheetHeight]);
  return (
    <section
      ref={box}
      aria-label="Guild chat"
      className={clsx(
        "flex min-h-0 flex-1 flex-col overflow-hidden border-black text-white",
        sheet ? "fixed z-[60] border-y-[3px] bg-[#0d111b] pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]" : "rounded-2xl border-[3px] bg-[#0d111b]/95",
      )}
      style={sheet ? { top: sheet.top - origin.y, left: -origin.x, width: origin.w || "100vw", height: sheet.height } : undefined}
    >
      <OpenLink.Provider value={openFromPane}>
        <ChatPanel snap={snap} tab="guild" channel={channel} inputRef={inputRef} only emptyOverride={channel ? undefined : snap.channels.length > 0 ? "Loading guild chat…" : ""} />
      </OpenLink.Provider>
    </section>
  );
}

/**
 * Where a `position: fixed` element inside `el`'s ancestors is measured from: the nearest ancestor with a transform,
 * filter, perspective, backdrop filter, paint containment or such a will-change (it becomes the containing block), else
 * the viewport; and the viewport's width.
 */
function fixedOrigin(el: HTMLElement): { x: number; y: number; w: number } {
  const w = document.documentElement.clientWidth;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const cs = getComputedStyle(p);
    const bf = (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).backdropFilter || (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter || "none";
    if (cs.transform !== "none" || cs.filter !== "none" || cs.perspective !== "none" || bf !== "none" || /paint|layout|strict|content/.test(cs.contain) || /transform|filter|perspective/.test(cs.willChange)) {
      const r = p.getBoundingClientRect();
      return { x: r.left + p.clientLeft, y: r.top + p.clientTop, w };
    }
  }
  return { x: 0, y: 0, w };
}

// ---------------------------------------------------------------------------- the panel (tabs, lines, input)

function ChatPanel({
  snap,
  tab,
  channel,
  inputRef,
  onClose,
  closeLabel,
  phone = false,
  only = false,
  emptyOverride,
}: {
  snap: ChatSnapshot;
  tab: ChatChannelKind;
  channel: ChannelInfo | null;
  inputRef: React.RefObject<HTMLInputElement | null>;
  /** The fold / close button; none in a pane (GuildChat). */
  onClose?: () => void;
  closeLabel?: string;
  phone?: boolean;
  /** One channel in place (GuildChat): no tab bar, no close button. */
  only?: boolean;
  /** The empty tab's line instead of the usual one (GuildChat before its channel came: not «Join a guild»). */
  emptyOverride?: string;
}) {
  const badges = useBadges(snap, chatClient().isRunning);
  const lines = channel ? (snap.lines[channel.key] ?? []) : [];
  const [draft, setDraft] = useState("");
  const [menu, setMenu] = useState<ChatLineDto | null>(null);
  const [report, setReport] = useState<ChatLineDto | null>(null);
  const [appeal, setAppeal] = useState<{ sanctionId: number } | null>(null);
  const [settings, setSettings] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const { sessionKind } = useLobby();
  const flash = useCallback((t: string) => {
    setNote(t);
    window.setTimeout(() => setNote((n) => (n === t ? null : n)), 3_000);
  }, []);
  const tabs = TABS.map((k) => ({ k, info: snap.channels.find((c) => c.kind === k) ?? null })).filter(
    ({ k, info }) => (only ? k === tab : k !== "feed" || tab === "feed" || (info !== null && (snap.lines[info.key]?.length ?? 0) > 0)),
  );
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <header className="flex shrink-0 items-center gap-1 border-b border-white/10 px-1.5">
        <nav className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto [scrollbar-width:none]" aria-label="Chat channels" role="tablist">
          {tabs.map(({ k, info }) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={tab === k}
              disabled={!info && k !== "global" && k !== "feed"}
              onClick={() => (only ? undefined : setDock({ tab: k }))}
              className={clsx(
                "font-body relative inline-flex min-h-[44px] items-center gap-1 rounded-lg px-2.5 text-[0.8125rem] font-bold",
                tab === k ? "bg-white/10 text-white" : "text-white/55 hover:text-white",
                "disabled:opacity-30",
              )}
            >
              {TAB_LABEL[k]}
              <Badge n={badges.byKind[k] ?? 0} />
            </button>
          ))}
        </nav>
        {sessionKind !== "anon" ? (
          <button type="button" onClick={() => setSettings(true)} aria-label="Chat settings" className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-white/70 hover:bg-white/10">
            <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round">
              <path d="M4 7h10M18 7h2M4 17h2M10 17h10" />
              <circle cx="16" cy="7" r="2" />
              <circle cx="8" cy="17" r="2" />
            </svg>
          </button>
        ) : null}
        {onClose ? (
          <button type="button" onClick={onClose} aria-label={closeLabel} className="grid h-11 w-11 shrink-0 place-items-center rounded-lg text-white/70 hover:bg-white/10">
            <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden fill="none" stroke="currentColor" strokeWidth={2.4}>
              {phone ? <path d="M6 6l12 12M18 6L6 18" /> : <path d="M6 9l6 6 6-6" />}
            </svg>
          </button>
        ) : null}
      </header>
      <StatusLine snap={snap} />
      <Lines lines={lines} kind={tab} gap={channel ? Boolean(snap.gaps[channel.key]) : false} onMenu={setMenu} emptyText={emptyOverride ?? emptyText(tab, channel, snap.channels.length > 0)} />
      {note ? <p className="font-body shrink-0 px-3 py-1 text-[0.8125rem] font-bold text-zooa-lime">{note}</p> : null}
      <Composer
        channel={channel}
        kind={tab}
        inputRef={inputRef}
        snap={snap}
        text={draft}
        setText={setDraft}
        onAppeal={(sanctionId) => setAppeal({ sanctionId })}
        flash={flash}
      />
      {menu && channel ? (
        <LineMenu
          line={menu}
          channel={channel}
          onClose={() => setMenu(null)}
          onMention={() => {
            setDraft((d) => `${d}${d && !d.endsWith(" ") ? " " : ""}@${menu.nick} `);
            requestAnimationFrame(() => inputRef.current?.focus());
          }}
          onReport={() => setReport(menu)}
          flash={flash}
        />
      ) : null}
      {report ? <ReportDialog line={report} onClose={() => setReport(null)} flash={flash} /> : null}
      {appeal ? <AppealDialog sanctionId={appeal.sanctionId} onClose={() => setAppeal(null)} flash={flash} /> : null}
      {settings ? <SettingsSheet snap={snap} onClose={() => setSettings(false)} flash={flash} /> : null}
    </div>
  );
}

/** The empty tab's line; nothing before the first answer (the status line says Loading). */
function emptyText(kind: ChatChannelKind, channel: ChannelInfo | null, loaded: boolean): string {
  if (!loaded) return "";
  if (kind === "guild" && !channel) return "Join a guild to chat with it.";
  if (kind === "party" && !channel) return "Get into a party to chat with it.";
  if (kind === "feed") return "World events show up here.";
  return "No messages yet. Say hi!";
}

function StatusLine({ snap }: { snap: ChatSnapshot }) {
  const client = chatClient();
  const text =
    snap.status === "loading"
      ? "Loading…"
      : snap.status === "reconnecting"
        ? "Reconnecting…"
        : snap.status === "offline"
          ? "You're offline. Chat reconnects by itself."
          : snap.status === "signed_out"
            ? "Signed out. Sign in again to chat."
            : snap.status === "paused"
            ? "Chat is open in another window."
            : null;
  if (!text) return null;
  return (
    <div className="font-body flex shrink-0 items-center gap-2 bg-white/5 px-3 py-1 text-[0.8125rem] font-bold text-white/70" role="status">
      <span>{text}</span>
      {snap.status === "paused" ? (
        <button type="button" className="ml-auto min-h-[44px] rounded-lg px-2 text-zooa-lime" onClick={() => client.start()}>
          Use here
        </button>
      ) : null}
    </div>
  );
}

/** A line's text with its in-app links as buttons (no page load: `open` switches the menu's panel). */
function richText(text: string, open: ((href: string) => void) | null): ReactNode {
  const links = open ? chatLinks(text) : [];
  if (links.length === 0) return text;
  const out: ReactNode[] = [];
  let last = 0;
  for (const l of links) {
    if (l.at > last) out.push(text.slice(last, l.at));
    out.push(
      <button
        key={l.at}
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          open!(l.href);
        }}
        className="rounded bg-zooa-lime/15 px-1 font-bold text-zooa-lime underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-zooa-lime/60"
      >
        {l.label}
      </button>,
    );
    last = l.end;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function Lines({ lines, kind, gap, onMenu, emptyText }: { lines: readonly ChatLineDto[]; kind: ChatChannelKind; gap: boolean; onMenu: (l: ChatLineDto) => void; emptyText: string }) {
  const now = useNow() || Date.now();
  const openLink = useContext(OpenLink);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines, kind]);
  const press = useRef<{ t: number; id: number } | null>(null);
  const visible = lines.slice(Math.max(0, lines.length - CHAT.UI.DOM_MAX_LINES));
  return (
    <div
      ref={box}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
    <ol className="font-body flex min-h-full flex-col justify-end gap-1 px-3 py-2 text-[0.8125rem] font-bold leading-snug" aria-live="polite">
      {gap ? <li className="text-center text-white/40">Some older messages were skipped.</li> : null}
      {visible.length === 0 && emptyText ? <li className="py-6 text-center text-white/45">{emptyText}</li> : null}
      {visible.map((l) => {
        const ago = agoText(l.at, now);
        if (l.kind !== "msg") {
          return (
            <li key={l.id} className={clsx("italic", l.kind === "feed" ? "text-sky-200/80" : "text-white/55")}>
              {l.text} <span className="text-white/35">· {ago}</span>
            </li>
          );
        }
        if (l.state === "deleted") {
          return (
            <li key={l.id} className="italic text-white/40">
              {l.text} <span className="text-white/30">· {ago}</span>
            </li>
          );
        }
        const dim = l.state === "hidden" && !l.mine;
        return (
          <li
            key={l.id}
            className={clsx("break-words rounded px-1 -mx-1", l.mention && "bg-amber-400/15", l.state === "hidden" && l.mine && "opacity-60")}
            onPointerDown={() => {
              press.current = { t: Date.now(), id: l.id };
              window.setTimeout(() => {
                if (press.current?.id === l.id) onMenu(l);
              }, 500);
            }}
            onPointerUp={() => (press.current = null)}
            onPointerLeave={() => (press.current = null)}
            onContextMenu={(e) => {
              e.preventDefault();
              onMenu(l);
            }}
          >
            {l.tag ? <span className="text-zooa-lime">[{l.tag}] </span> : null}
            <button type="button" className="font-black text-white hover:underline" onClick={() => onMenu(l)}>
              {l.nick}
            </button>
            {l.verified ? <VerifiedBadge className="ml-0.5 align-[-0.15em]" /> : null}
            {l.staff ? <span className="ml-1 rounded bg-rose-500/80 px-1 text-[0.8125rem] font-black text-white">{CHAT.STAFF_BADGE}</span> : null}{" "}
            <span className={dim ? "italic text-white/40" : "text-white/85"}>{dim ? l.text : richText(l.text, openLink)}</span>{" "}
            <span className="text-white/35">· {ago}</span>
          </li>
        );
      })}
    </ol>
    </div>
  );
}

function Composer({
  channel,
  kind,
  inputRef,
  snap,
  text,
  setText,
  onAppeal,
  flash,
}: {
  channel: ChannelInfo | null;
  kind: ChatChannelKind;
  inputRef: React.RefObject<HTMLInputElement | null>;
  snap: ChatSnapshot;
  text: string;
  setText: (t: string) => void;
  onAppeal: (sanctionId: number) => void;
  flash: (t: string) => void;
}) {
  const client = chatClient();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [retryAt, setRetryAt] = useState(0);
  const now = useNow() || Date.now();
  const { sessionKind } = useLobby();

  if (kind === "feed") {
    return (
      <div className="shrink-0 border-t border-white/10">
        <RaidFeedSwitch className="px-3" />
        {sessionKind === "user" ? (
          <label className="font-body flex min-h-[44px] items-center gap-2 px-3 text-[0.8125rem] font-bold text-white/75">
            <input
              type="checkbox"
              className="h-5 w-5 accent-zooa-lime"
              checked={snap.feedHideName}
              onChange={async (e) => {
                const v = e.target.checked;
                client.setFeedHideName(v);
                const r = await client.post("/api/chat/settings", { feedHideName: v });
                if (!r.ok) {
                  client.setFeedHideName(!v);
                  flash(r.message);
                }
              }}
            />
            Hide my name in the world feed
          </label>
        ) : null}
      </div>
    );
  }
  if (!channel) return null;
  const w = channel.write;
  if (!w.ok) {
    const plaque =
      w.why === "guest" ? (
        <Link prefetch={false} href="/auth/register?next=/play" className="text-zooa-lime underline">
          {CHAT.GUEST_LABEL}
        </Link>
      ) : w.why === "locked_new" ? (
        CHAT.LOCKED_NEW_LABEL
      ) : w.why === "muted" || w.why === "banned" ? (
        <span className="flex flex-wrap items-center gap-2">
          <span>{w.until ? `Muted until ${clock(w.until)}` : "Muted in chat"}</span>
          {w.sanctionId ? (
            <button type="button" className="min-h-[44px] rounded-lg px-2 text-zooa-lime underline" onClick={() => onAppeal(w.sanctionId!)}>
              Appeal
            </button>
          ) : null}
        </span>
      ) : w.why === "locked" ? (
        "This channel is locked for now."
      ) : null;
    if (!plaque) return null;
    return <div className="font-body shrink-0 border-t border-white/10 px-3 py-2 text-[0.8125rem] font-bold text-white/70">{plaque}</div>;
  }
  const max = kind === "global" || kind === "guild" || kind === "party" ? CHAT.CHANNELS[kind].maxChars : 0;
  const waiting = retryAt > now;
  const send = async () => {
    const t = text.trim();
    if (!t || busy || waiting) return;
    setBusy(true);
    setErr(null);
    const r = await client.send(channel.key, t);
    setBusy(false);
    if (r.ok) {
      setText("");
      return;
    }
    if (r.error === "chat_slow" && r.retryAfterSec) setRetryAt(Date.now() + r.retryAfterSec * 1000);
    setErr(r.message ?? "Couldn't send. Try again.");
  };
  return (
    <div className="shrink-0 border-t border-white/10 px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] pt-1.5">
      {channel.slow ? <p className="font-body px-1 pb-1 text-[0.8125rem] font-bold text-amber-200/90">{channel.slow}</p> : null}
      {err ? <p className="font-body px-1 pb-1 text-[0.8125rem] font-bold text-rose-300">{err}</p> : null}
      <div className="flex items-center gap-1.5">
        <input
          ref={inputRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void send();
            }
          }}
          enterKeyHint="send"
          maxLength={max}
          placeholder={`Message ${TAB_LABEL[kind]}`}
          aria-label={`Message ${TAB_LABEL[kind]}`}
          className="font-body min-h-[44px] min-w-0 flex-1 rounded-xl border border-white/15 bg-black/40 px-3 text-[0.875rem] font-bold text-white placeholder:text-white/35 focus:border-zooa-lime/60 focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void send()}
          disabled={busy || waiting || !text.trim()}
          className="min-h-[44px] shrink-0 rounded-xl bg-zooa-lime px-4 text-[0.875rem] font-black text-black disabled:opacity-40"
        >
          Send
        </button>
      </div>
    </div>
  );
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-10 flex items-end bg-black/60" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="font-body w-full space-y-1 rounded-t-2xl border-t border-white/10 bg-[#141a29] p-2 text-[0.875rem] font-bold">
        <p className="px-2 py-1 text-white/60">{title}</p>
        {children}
        <button type="button" onClick={onClose} className="min-h-[44px] w-full rounded-lg text-white/60 hover:bg-white/5">
          Cancel
        </button>
      </div>
    </div>
  );
}

const sheetBtn = "min-h-[44px] w-full rounded-lg px-3 text-left text-white hover:bg-white/10";

function LineMenu({
  line,
  channel,
  onClose,
  onMention,
  onReport,
  flash,
}: {
  line: ChatLineDto;
  channel: ChannelInfo;
  onClose: () => void;
  onMention: () => void;
  onReport: () => void;
  flash: (t: string) => void;
}) {
  const client = chatClient();
  const party = useParty();
  const { sessionKind } = useLobby();
  const registered = sessionKind === "user";
  const canWrite = channel.write.ok;
  const mine = Boolean(line.mine);
  const canDelete = registered && (mine || (channel.kind === "guild" && Boolean(channel.mod)));
  const run = async (fn: () => Promise<{ ok: boolean; message: string }>) => {
    onClose();
    const r = await fn();
    flash(r.message);
  };
  return (
    <Sheet title={line.nick} onClose={onClose}>
      {canWrite && !mine ? (
        <button type="button" className={sheetBtn} onClick={() => (onMention(), onClose())}>
          Mention
        </button>
      ) : null}
      {registered && !mine ? (
        <button type="button" className={sheetBtn} onClick={() => void run(() => party.act("party", "invite", { nickname: line.nick }))}>
          Invite to party
        </button>
      ) : null}
      {registered && !mine ? (
        <button
          type="button"
          className={sheetBtn}
          onClick={() =>
            void run(async () => {
              const r = await client.post("/api/chat/block", { nickname: line.nick });
              if (r.ok) client.dropAuthor(line.nick);
              return r;
            })
          }
        >
          Block
        </button>
      ) : null}
      {registered && !mine ? (
        <button type="button" className={sheetBtn} onClick={() => (onReport(), onClose())}>
          Report
        </button>
      ) : null}
      {canDelete ? (
        <button
          type="button"
          className={clsx(sheetBtn, "text-rose-300")}
          onClick={() =>
            void run(async () => {
              const r = await client.post("/api/chat/delete", { id: line.id });
              if (r.ok && mine) client.dropLine(channel.key, line.id);
              return r;
            })
          }
        >
          Delete
        </button>
      ) : null}
    </Sheet>
  );
}

function ReportDialog({ line, onClose, flash }: { line: ChatLineDto; onClose: () => void; flash: (t: string) => void }) {
  const client = chatClient();
  return (
    <Sheet title={`Report ${line.nick}`} onClose={onClose}>
      {CHAT.REPORT.REASONS.map((reason) => (
        <button
          key={reason}
          type="button"
          className={sheetBtn}
          onClick={async () => {
            onClose();
            const r = await client.post("/api/chat/report", { id: line.id, reason });
            flash(r.message);
          }}
        >
          {reason}
        </button>
      ))}
    </Sheet>
  );
}

function AppealDialog({ sanctionId, onClose, flash }: { sanctionId: number; onClose: () => void; flash: (t: string) => void }) {
  const client = chatClient();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const r = await client.post("/api/chat/appeal", { sanctionId, text });
    setBusy(false);
    flash(r.message);
    if (r.ok) onClose();
  };
  return (
    <Sheet title="Appeal" onClose={onClose}>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        maxLength={CHAT.APPEAL_MAX_CHARS}
        rows={4}
        placeholder="Tell us what happened"
        aria-label="Appeal text"
        className="w-full rounded-lg border border-white/15 bg-black/40 p-2 text-[0.875rem] text-white placeholder:text-white/35"
      />
      <button type="button" onClick={() => void send()} disabled={busy || !text.trim()} className="min-h-[44px] w-full rounded-lg bg-zooa-lime font-black text-black disabled:opacity-40">
        Send
      </button>
    </Sheet>
  );
}

interface BlockRow {
  nickname: string;
  at: number;
}

/** The raid ticker's switch (HW §11.1 `World feed in raid: On/Off`; this device, game/feed-ticker.ts). */
function RaidFeedSwitch({ className }: { className?: string }) {
  const on = useFeedInRaid();
  return (
    <label className={clsx("font-body flex min-h-[44px] items-center gap-2 rounded-lg text-[0.8125rem] font-bold text-white/75", className)}>
      <input type="checkbox" className="h-5 w-5 accent-zooa-lime" checked={on} onChange={(e) => setFeedInRaid(e.target.checked)} />
      World feed in raid
      <span className="ml-auto text-white/45">{on ? "On" : "Off"}</span>
    </label>
  );
}

/**
 * Chat settings: `World feed in raid` (everyone with a session: guests see only this); registered players also get
 * «Hide my name in the world feed» and the blocked players with Unblock.
 */
function SettingsSheet({ snap, onClose, flash }: { snap: ChatSnapshot; onClose: () => void; flash: (t: string) => void }) {
  const { sessionKind } = useLobby();
  if (sessionKind !== "user") {
    return (
      <Sheet title="Chat settings" onClose={onClose}>
        <RaidFeedSwitch className="px-3" />
      </Sheet>
    );
  }
  return <AccountSettingsSheet snap={snap} onClose={onClose} flash={flash} />;
}

function AccountSettingsSheet({ snap, onClose, flash }: { snap: ChatSnapshot; onClose: () => void; flash: (t: string) => void }) {
  const client = chatClient();
  const [blocks, setBlocks] = useState<BlockRow[] | null>(null);
  const [max, setMax] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(async () => {
    const r = await client.get("/api/chat/blocks");
    if (!r.ok || !Array.isArray(r.data?.blocks)) {
      setFailed(true);
      return;
    }
    setFailed(false);
    setBlocks(r.data.blocks as BlockRow[]);
    setMax(typeof r.data.max === "number" ? r.data.max : null);
  }, [client]);
  useEffect(() => {
    void load();
  }, [load]);
  const unblock = async (nickname: string) => {
    setBusy(nickname);
    const r = await client.post("/api/chat/unblock", { nickname });
    setBusy(null);
    flash(r.message);
    if (r.ok) {
      setBlocks((b) => (b ? b.filter((x) => x.nickname !== nickname) : b));
      // Their lines were cut on the server and the cursors are past them: read the tabs again.
      client.refresh();
    }
  };
  return (
    <Sheet title="Chat settings" onClose={onClose}>
      <RaidFeedSwitch className="px-3 text-white/85" />
      <label className="flex min-h-[44px] items-center gap-2 rounded-lg px-3 text-white/85">
        <input
          type="checkbox"
          className="h-5 w-5 accent-zooa-lime"
          checked={snap.feedHideName}
          onChange={async (e) => {
            const v = e.target.checked;
            client.setFeedHideName(v);
            const r = await client.post("/api/chat/settings", { feedHideName: v });
            if (!r.ok) {
              client.setFeedHideName(!v);
              flash(r.message);
            }
          }}
        />
        Hide my name in the world feed
      </label>
      <p className="px-3 pt-2 text-white/60">
        Blocked players{blocks && max ? ` · ${blocks.length}/${max}` : ""}
      </p>
      <div className="max-h-56 overflow-y-auto overscroll-contain">
        {failed ? (
          <button type="button" className={sheetBtn} onClick={() => void load()}>
            Couldn&apos;t load the list. Tap to retry.
          </button>
        ) : blocks === null ? (
          <p className="px-3 py-2 text-white/45">Loading…</p>
        ) : blocks.length === 0 ? (
          <p className="px-3 py-2 text-white/45">You haven&apos;t blocked anyone.</p>
        ) : (
          <ul>
            {blocks.map((b) => (
              <li key={b.nickname} className="flex min-h-[44px] items-center gap-2 px-3">
                <span className="min-w-0 flex-1 truncate text-white">{b.nickname}</span>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void unblock(b.nickname)}
                  className="min-h-[44px] shrink-0 rounded-lg px-3 text-zooa-lime hover:bg-white/10 disabled:opacity-40"
                >
                  {busy === b.nickname ? "…" : "Unblock"}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Sheet>
  );
}
