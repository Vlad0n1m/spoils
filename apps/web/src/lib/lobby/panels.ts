/**
 * Main-menu panels and their URL (WORLD v6 spec §6.3; replaces the old `?tab=` lobby tabs).
 * `/play?panel=…&tab=…&period=…`. Plain module: the server page parses it, the client menu renders
 * it, the tests cover it. Old links keep working: `?tab=raid|loadout|stash|market` map to none /
 * Inventory·Loadout (the Stash tab is gone) / Shop·Market. Friends (friends, requests, party) and Guild
 * (guild, base, chat, manage, season; docs/GUILDS.md) have panels; Guild · Base is the guild base (WP-12,
 * GUILD_SEASON_RULES.md §6.4); Guild · Season is the season pass and
 * the guild's season points (/season is the public page). `/play?guild=<TAG>` (the /g/<TAG> invite page's
 * Join / Request) opens the Guild panel, which shows that guild. World (map, servers; WP-9, HW §12.2) is
 * the hex world map: anyone may open it, only the drop choice is limited.
 */
export const LOBBY_PANELS = ["inventory", "shop", "info", "news", "leaderboards", "friends", "guild", "world"] as const;
export type LobbyPanel = (typeof LOBBY_PANELS)[number];

const MAIN_PANEL_TABS = {
  inventory: ["loadout"],
  shop: ["store", "market", "traders"],
  info: ["howto", "rules", "controls"],
  news: ["feed", "patch"],
  // Guilds (GS §6.1: the season board, Season | This week | Last week) and the players' boards (GS §6.2).
  leaderboards: ["guilds", "season", "level", "kills", "npc"],
  friends: ["friends", "requests", "party"],
  guild: ["guild", "base", "chat", "manage", "season", "contribution"],
  // WP-9 (HW §12.2): the hex world map and the server picker; public, key M.
  world: ["map", "servers"],
} as const satisfies Record<LobbyPanel, readonly string[]>;
export type PanelTab<P extends LobbyPanel = LobbyPanel> = (typeof MAIN_PANEL_TABS)[P][number];
export type PanelTabs = Readonly<Record<LobbyPanel, readonly string[]>>;

/**
 * Tabs of each panel. Shop · Store is the SPOILS store (lib/store; economy v2), Shop · Market the player
 * market in SPOILS (lib/p2p). Shop · SPOILS is "Buy SPOILS" (linked wallet balance + SOL → SPOILS via
 * Jupiter, components/lobby/buy-spoils.tsx) on spoils.gg and Android, the iDos wallet link inside iDos.
 * Loot v2 (WP-3) removed the legacy switch and its CR market / iDos crate shop tabs.
 */
export const PANEL_TABS: PanelTabs = {
  ...MAIN_PANEL_TABS,
  shop: ["store", "market", "traders", "spoils"],
};

/**
 * The tabs a player sees. Since the SPOILS payment rails (13.10) the SPOILS tab shows everywhere; the
 * panel itself picks the iDos shop or Buy SPOILS. `idosClient` is kept for callers and future splits.
 */
export function visibleTabs(tabs: readonly string[], _idosClient: boolean): readonly string[] {
  return tabs;
}

/**
 * Leaderboard periods (the level board is all-time and ignores it). HW §12.6: `This map` became `Today` (`day`);
 * an old link's `period=map` opens `day`.
 */
export const LB_PERIODS = ["day", "week", "all"] as const;
export type LbPeriod = (typeof LB_PERIODS)[number];
export const DEFAULT_LB_PERIOD: LbPeriod = "week";

export const PANEL_LABEL: Readonly<Record<LobbyPanel, string>> = {
  inventory: "Inventory",
  shop: "Shop",
  info: "Info",
  news: "News",
  leaderboards: "Leaderboards",
  friends: "Friends",
  guild: "Guild",
  world: "World",
};

export const TAB_LABEL: Readonly<Record<string, string>> = {
  loadout: "Loadout",
  store: "Store",
  market: "Market",
  traders: "Traders",
  spoils: "SPOILS",
  howto: "How to play",
  rules: "Rules",
  controls: "Controls",
  feed: "World feed",
  patch: "Patch notes",
  guilds: "Guilds",
  contribution: "Contribution",
  level: "Level",
  kills: "Raider kills",
  npc: "NPC kills",
  friends: "Friends",
  requests: "Requests",
  party: "Party",
  guild: "Guild",
  chat: "Chat",
  manage: "Manage",
  season: "Season",
  base: "Base",
  map: "Map",
  servers: "Servers",
};

/** Desktop hotkeys (not while typing): I, B, L, N, H, F, G, M (the world map, HW §12.2). */
export const PANEL_HOTKEYS: Readonly<Record<string, LobbyPanel>> = {
  KeyI: "inventory",
  KeyB: "shop",
  KeyL: "leaderboards",
  KeyN: "news",
  KeyH: "info",
  KeyF: "friends",
  KeyG: "guild",
  KeyM: "world",
};

export interface PanelState {
  panel: LobbyPanel | null;
  /** A tab of `panel` (its first tab by default); null without a panel. */
  tab: string | null;
  /** Leaderboards only (default week); null otherwise. */
  period: LbPeriod | null;
}

export const NO_PANEL: PanelState = { panel: null, tab: null, period: null };

type Params = Record<string, string | string[] | undefined> | URLSearchParams;

function first(sp: Params, key: string): string | undefined {
  const v = sp instanceof URLSearchParams ? sp.get(key) ?? undefined : sp[key];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim().toLowerCase() : undefined;
}

export function isLobbyPanel(v: unknown): v is LobbyPanel {
  return typeof v === "string" && (LOBBY_PANELS as readonly string[]).includes(v);
}

/** The panel state `p` with a valid tab and period (defaults filled in). */
export function normalizePanel(
  panel: LobbyPanel | null,
  tab?: string | null,
  period?: string | null,
  tabsOf: PanelTabs = PANEL_TABS,
): PanelState {
  if (!panel) return NO_PANEL;
  const tabs = tabsOf[panel];
  const t = tab && tabs.includes(tab) ? tab : tabs[0];
  const p = period === "map" ? "day" : period;
  const per = panel === "leaderboards" ? ((LB_PERIODS as readonly string[]).includes(p ?? "") ? (p as LbPeriod) : DEFAULT_LB_PERIOD) : null;
  return { panel, tab: t, period: per };
}

/** Parses `/play` search params (junk → no panel; legacy `?tab=` links mapped). */
export function parseLobbyPanel(sp: Params): PanelState {
  const panel = first(sp, "panel");
  const tab = first(sp, "tab");
  if (isLobbyPanel(panel)) return normalizePanel(panel, tab, first(sp, "period"));
  if (panel) return NO_PANEL;
  // The guild invite page's Join / Request (/g/<TAG> → /play?guild=<TAG>).
  if (first(sp, "guild")) return normalizePanel("guild", "guild");
  // Legacy lobby tabs (pre-v6 bookmarks and links).
  if (tab === "loadout" || tab === "stash") return normalizePanel("inventory", "loadout");
  if (tab === "market") return normalizePanel("shop", "market");
  return NO_PANEL;
}

/** "/play?panel=shop&tab=traders" (defaults omitted: "/play?panel=shop"). */
export function panelHref(p: { panel: LobbyPanel | null; tab?: string | null; period?: string | null }): string {
  const s = normalizePanel(p.panel, p.tab, p.period);
  if (!s.panel) return "/play";
  const q = new URLSearchParams({ panel: s.panel });
  if (s.tab && s.tab !== PANEL_TABS[s.panel][0]) q.set("tab", s.tab);
  if (s.period && s.period !== DEFAULT_LB_PERIOD) q.set("period", s.period);
  return `/play?${q.toString()}`;
}

/** Same panel, tab and period. */
export function samePanel(a: PanelState, b: PanelState): boolean {
  return a.panel === b.panel && a.tab === b.tab && a.period === b.period;
}
