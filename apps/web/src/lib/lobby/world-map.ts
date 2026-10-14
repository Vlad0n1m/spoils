/**
 * The world map's view model (docs/HEX_WORLD.md §12.1–§12.2, §8.3, §12.5). Pure: the lobby panel, the
 * world card preview, the raid's World tab and the tests share it. Static tile data (position, tier,
 * name, neighbours, extracts) comes from the shared layout and world meta; the live part from the
 * WorldHexDto. Every timer runs on the server clock (`now` = Date.now() + skew), never on the device's.
 * Numbers in labels come from the rules book (world-rules.ts) or from data, never typed here.
 */
import {
  BOSSES,
  EVAC,
  RES_EVENTS,
  SERVER,
  TILE,
  WORLD_MAP,
  eventTextName,
  fmtCountdown,
  hexLayout,
  paidEvacLeftLabel,
  tierName,
  tileCornersPx,
  tileCentrePx,
  worldMetaFile,
  worldTileMeta,
  type BossKind,
  type HexLayout,
  type HexTile,
  type ResEventKind,
  type TileTier,
} from "@extract/shared";
import { tierCss } from "../../game/tier-colors";
import { CLIENT_PROTOCOL_V, hexTilePlate, type WorldHexDto, type WorldHexMeDto, type WorldHexTileDto, type WorldServerDto, type WorldServersMeDto } from "./hex-dto";

/** World px → SVG units of the map. */
export const HEX_SVG_SCALE = 1 / 100;

/** Tier colours of the map: TIER_COLORS (game/tier-colors.ts, the raid map's table) as CSS (HW §12.2). */
export const TIER_CSS: Readonly<Record<TileTier, string>> = { 1: tierCss(1), 2: tierCss(2), 3: tierCss(3), 4: tierCss(4) };

/**
 * The layout `id` names, or null when this build does not have it. A world switched to a layout newer than this
 * shell (the iDos bundle lags the server) is `Update required` (shellOutdated), never a thrown render: every
 * view below reads the DTO's layout through this and draws nothing from a layout it does not know.
 */
export function layoutFor(id: string | null | undefined = TILE.LAYOUT_ID): HexLayout | null {
  try {
    return hexLayout(id ?? TILE.LAYOUT_ID);
  } catch {
    return null;
  }
}

/**
 * The `worldDigest` a join sends for a layout this build has no world meta for: never any layout's digest, so
 * WP-7's check answers 426 `update_required` before anything is locked (omitting the field would skip it).
 */
export const UNKNOWN_WORLD_DIGEST = "unknown";

// ---------------------------------------------------------------- clock

/** Offset to add to the local clock from a response's serverTime (and its CDN Age, s). HW §12.1 `skew`. */
export function hexSkewMs(serverTime: number, ageSec: number, localNow: number): number {
  if (!Number.isFinite(serverTime) || serverTime <= 0) return 0;
  const age = Number.isFinite(ageSec) && ageSec > 0 ? Math.floor(ageSec) : 0;
  return Math.round(serverTime + age * 1000 - localNow);
}

// ---------------------------------------------------------------- geometry

export interface Pt {
  x: number;
  y: number;
}

const scale = (p: Pt): Pt => ({ x: Math.round(p.x * HEX_SVG_SCALE * 10) / 10, y: Math.round(p.y * HEX_SVG_SCALE * 10) / 10 });

/** SVG polygon points of a tile (or the Camp at 0,0). */
export function hexPolygon(q: number, r: number): string {
  return tileCornersPx({ q, r })
    .map(scale)
    .map((p) => `${p.x},${p.y}`)
    .join(" ");
}

/** Ends of edge `slot` of tile (q, r): corners (slot + 5) % 6 and slot (tileCornersPx order). */
export function hexEdgeEnds(q: number, r: number, slot: number): [Pt, Pt] {
  const c = tileCornersPx({ q, r }).map(scale);
  return [c[(slot + 5) % 6]!, c[slot]!];
}

/**
 * The tiles a fitted map draws (HW §12.2): the open ones and the sealed tiles that touch them — the edge of
 * the world, drawn whole. Tiles farther out are not drawn, so the frame never cuts a hex in half.
 */
export function hexFocusKeys(layout: HexLayout, open: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const t of layout.tiles) {
    if (!open.has(t.key)) continue;
    out.add(t.key);
    for (const [dq, dr] of AXIAL_DIRS) {
      const k = `${t.q + dq},${t.r + dr}`;
      if (layout.byKey.has(k)) out.add(k);
    }
  }
  return out;
}

const AXIAL_DIRS: ReadonlyArray<readonly [number, number]> = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, -1],
  [-1, 1],
];

/**
 * The viewBox that holds the Camp and the tiles in `focus` (default: every tile of the layout), with a
 * margin. The lobby fits hexFocusKeys (the open tiles and the sealed ones touching them), all drawn whole.
 */
export function hexViewBox(layout: HexLayout, margin = 12, focus?: ReadonlySet<string>): { x: number; y: number; w: number; h: number } {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  const tiles = focus && focus.size > 0 ? layout.tiles.filter((t) => focus.has(t.key)) : layout.tiles;
  for (const t of [...tiles, { q: 0, r: 0 }]) {
    for (const p of tileCornersPx(t).map(scale)) {
      x0 = Math.min(x0, p.x);
      y0 = Math.min(y0, p.y);
      x1 = Math.max(x1, p.x);
      y1 = Math.max(y1, p.y);
    }
  }
  return { x: Math.floor(x0 - margin), y: Math.floor(y0 - margin), w: Math.ceil(x1 - x0 + 2 * margin), h: Math.ceil(y1 - y0 + 2 * margin) };
}

/** A gate stroke on the shared side of two tiles (drawn once per pair). */
export interface GateStroke {
  a: string;
  b: string;
  from: Pt;
  to: Pt;
  /** Both tiles open. */
  live: boolean;
}

/** Gates between tiles (each pair once) and the T1 `home` edges toward the Camp. */
export function hexStrokes(layout: HexLayout, open: ReadonlySet<string>): { gates: GateStroke[]; home: Array<{ key: string; from: Pt; to: Pt }> } {
  const gates: GateStroke[] = [];
  const home: Array<{ key: string; from: Pt; to: Pt }> = [];
  for (const t of layout.tiles) {
    for (const e of t.edges) {
      if (e.kind === "home") {
        const [from, to] = hexEdgeEnds(t.q, t.r, e.slot);
        home.push({ key: t.key, from, to });
      } else if (e.kind === "gate" && e.to && t.key < e.to) {
        const [p0, p1] = hexEdgeEnds(t.q, t.r, e.slot);
        // The gate is the middle third of the side (the stroke reads as a door, not a wall).
        const from = { x: p0.x + (p1.x - p0.x) / 3, y: p0.y + (p1.y - p0.y) / 3 };
        const to = { x: p0.x + ((p1.x - p0.x) * 2) / 3, y: p0.y + ((p1.y - p0.y) * 2) / 3 };
        gates.push({ a: t.key, b: e.to, from, to, live: open.has(t.key) && open.has(e.to) });
      }
    }
  }
  return { gates, home };
}

// ---------------------------------------------------------------- tiles

export type HexEventIcon = "oil" | "water" | "convoy" | "scrap" | "crash" | "vault" | "lab" | "other";

export interface HexEventView {
  kind: string;
  icon: HexEventIcon;
  state: "planned" | "active" | "done";
  /** `Oil pump · in 3:20` / `Oil pump · live` / `Oil pump · done`. */
  label: string;
  /** Short timer on the hex: `3:20` before, empty while live (the bar shows `left`). */
  timer: string;
  /** 0..5 cap buckets left while live. */
  left: number | null;
}

export interface HexTileView {
  key: string;
  q: number;
  r: number;
  name: string;
  tier: TileTier;
  tierLabel: string;
  color: string;
  points: string;
  centre: Pt;
  open: boolean;
  /** Sealed / closing after the wipe / restarted (HW §4.2, §5.5). */
  plate: string | null;
  wipeAt: number;
  /** "31:12" to the wipe on the server clock. */
  timer: string;
  /** ≤ WORLD_MAP.WIPE_SOON_MS to the wipe: red frame. */
  wipeSoon: boolean;
  /** T1 with lobby entry closed: hatched. */
  hatched: boolean;
  entry: WorldHexTileDto["entry"];
  load: number;
  loadWord: string;
  full: boolean;
  events: HexEventView[];
  boss: { name: string; alive: boolean } | null;
  /** T2: `Evac 2/4`. */
  evacLabel: string | null;
  /** The player's own raider is here (hex/me). */
  you: boolean;
  /** Party mates here: initials. */
  party: string[];
  /** Guildmates here. */
  guild: number;
}

const ICONS: readonly HexEventIcon[] = ["oil", "water", "convoy", "scrap", "crash", "vault", "lab"];
const isResKind = (k: string): k is ResEventKind => Object.prototype.hasOwnProperty.call(RES_EVENTS.KINDS, k);
const bossName = (k: string): string => (Object.prototype.hasOwnProperty.call(BOSSES, k) ? BOSSES[k as BossKind].name : k.charAt(0).toUpperCase() + k.slice(1));

/** Event line and hex chip (HW §12.2): `Oil pump · in 3:20`, `Oil pump · live`, `Oil pump · done`. */
export function hexEventView(e: WorldHexTileDto["events"][number], now: number): HexEventView {
  const name = isResKind(e.kind) ? eventTextName(e.kind) : e.kind.charAt(0).toUpperCase() + e.kind.slice(1);
  const icon = (ICONS as readonly string[]).includes(e.kind) ? (e.kind as HexEventIcon) : "other";
  // The DTO is up to a poll old: a planned event whose window already passed reads done, not live.
  const state = e.state !== "done" && now >= e.endsAt ? "done" : e.state === "planned" && now >= e.startsAt ? "active" : e.state;
  const timer = state === "planned" ? fmtCountdown(e.startsAt - now) : "";
  const label = state === "planned" ? `${name} · in ${timer}` : state === "active" ? `${name} · live` : `${name} · done`;
  return { kind: e.kind, icon, state, label, timer, left: state === "active" ? (e.left ?? null) : null };
}

/** Initials of a nickname for the party chip ("Kestrel" → "K", "ozzy_b" → "O"). */
export function nickInitial(nick: string): string {
  const m = /[A-Za-z0-9]/.exec(nick);
  return m ? m[0]!.toUpperCase() : "?";
}

/** One hex of the map at `now` (server clock). `t` — the layout tile; `d` — its live state (missing → sealed). */
export function hexTileView(t: HexTile, d: WorldHexTileDto | undefined, now: number, me: WorldHexMeDto | null = null): HexTileView {
  const open = d?.open ?? false;
  const wipeAt = d?.wipeAt ?? 0;
  const left = wipeAt - now;
  const load = open ? (d?.load ?? 0) : 0;
  const c = scale(tileCentrePx(t));
  return {
    key: t.key,
    q: t.q,
    r: t.r,
    name: t.name,
    tier: t.tier,
    tierLabel: tierName(t.tier),
    color: TIER_CSS[t.tier],
    points: hexPolygon(t.q, t.r),
    centre: c,
    open,
    plate: d ? hexTilePlate(d) : hexTilePlate({ open: false, closesAfterWipe: false, reopenEmpty: false }),
    wipeAt,
    timer: open && wipeAt > 0 ? fmtCountdown(left) : "",
    wipeSoon: open && wipeAt > 0 && left <= WORLD_MAP.WIPE_SOON_MS,
    hatched: open && t.tier === 1 && d?.entry === "closed",
    entry: d?.entry ?? null,
    load,
    loadWord: WORLD_MAP.LOAD_LABEL[load] ?? WORLD_MAP.LOAD_LABEL[0]!,
    full: open && (d?.full ?? false),
    events: open ? (d?.events ?? []).map((e) => hexEventView(e, now)) : [],
    boss: open && d?.boss ? { name: bossName(d.boss.kind), alive: d.boss.state === "alive" } : null,
    evacLabel: open && d?.evac ? paidEvacLeftLabel(d.evac.left) : null,
    you: me?.here?.k === t.key,
    party: (me?.party ?? []).filter((p) => p.k === t.key).map((p) => nickInitial(p.nick)),
    guild: me?.guild[t.key] ?? 0,
  };
}

/** Every tile of the layout as a view (sealed when the DTO lacks it). */
export function hexTileViews(dto: WorldHexDto | null, now: number, me: WorldHexMeDto | null = null, layout: HexLayout | null = layoutFor(dto?.layoutId)): HexTileView[] {
  // A layout this build does not have: nothing to draw (PLAY and the card say `Update required`).
  if (!layout) return [];
  const byKey = new Map((dto?.tiles ?? []).map((x) => [x.k, x] as const));
  return layout.tiles.map((t) => hexTileView(t, byKey.get(t.key), now, me));
}

// ---------------------------------------------------------------- the tile sheet

export type ExitKind = "free" | "paid" | "none";

export interface TileSheet {
  title: string;
  /** "T2 · Badlands". */
  sub: string;
  /** "Wipe in 31:12" — or the plate of a sealed tile. */
  wipe: string;
  /** "Next wipe at 17:15": the wipe after this one (HW §12.2 «вайп и следующий вайп»; the new map opens at the wipe itself, §3.2). */
  nextWipeAt: number;
  /** T1: `Entry open · closes in 4:10` / `Entry closed`; null on deeper tiles. */
  entry: { text: string; tone: "ok" | "warn" | "off" } | null;
  load: string;
  events: HexEventView[];
  boss: string | null;
  neighbours: Array<{ key: string; name: string; tierLabel: string; color: string }>;
  exit: { kind: ExitKind; text: string };
  /** `Drop here` is offered (T1, entry open, not full). Whether the player may press it is canDropHere. */
  dropable: boolean;
}

const BIOME_LABEL: Readonly<Record<string, string>> = {
  farmland: "Farmland",
  steppe: "Steppe",
  forest: "Forest",
  badlands: "Badlands",
  industrial: "Industrial",
};

/** Exit line of a tile (HW §12.2): `3 extracts` (count from the world meta), `Paid evac (Evac flare)`, `No extract`. */
export function exitLine(t: HexTile, layoutId: string = TILE.LAYOUT_ID): { kind: ExitKind; text: string } {
  const kind = EVAC.BY_TIER[t.tier];
  if (kind === "paid") return { kind, text: "Paid evac (Evac flare)" };
  if (kind === "none") return { kind, text: "No extract" };
  const n = worldTileMeta(`hex/${layoutId}/${t.q}/${t.r}`)?.evacs.length ?? 0;
  return { kind, text: n > 0 ? `${n} ${n === 1 ? "extract" : "extracts"}` : "Extracts" };
}

/** The sheet of a selected tile at `now`. */
export function tileSheet(v: HexTileView, layout: HexLayout, now: number): TileSheet {
  const t = layout.byKey.get(v.key)!;
  const entry =
    t.tier !== 1 || !v.open
      ? null
      : v.entry === "closed"
        ? { text: "Entry closed", tone: "off" as const }
        : {
            text: `Entry open · closes in ${fmtCountdown(v.wipeAt - TILE.LOBBY_ENTRY_CLOSE_MS - now)}`,
            tone: v.entry === "closing" ? ("warn" as const) : ("ok" as const),
          };
  return {
    title: v.name,
    sub: `${v.tierLabel} · ${BIOME_LABEL[t.biome] ?? t.biome}`,
    wipe: v.open ? `Wipe in ${v.timer}` : (v.plate ?? "Sealed"),
    nextWipeAt: v.wipeAt + TILE.CYCLE_MS,
    entry,
    load: v.open ? (v.full ? `${v.loadWord} · full` : v.loadWord) : "",
    events: v.events,
    boss: v.boss ? `${v.boss.name} · ${v.boss.alive ? "alive" : "down"}` : null,
    neighbours: t.edges
      .filter((e) => e.kind === "gate" && e.to)
      .map((e) => layout.byKey.get(e.to!)!)
      .map((n) => ({ key: n.key, name: n.name, tierLabel: tierName(n.tier), color: TIER_CSS[n.tier] })),
    exit: exitLine(t, layout.id),
    dropable: t.tier === 1 && v.open && v.entry !== "closed" && !v.full,
  };
}

// ---------------------------------------------------------------- who may pick a tile

export interface DropRights {
  /** Signed in with an account or a guest session. */
  signedIn: boolean;
  /**
   * Past the first raid as the server counts it (`MeWorldDto.firstRaidDue` false: an extraction on the
   * first-raid chain; an older web: newcomer.ts hasRaided). Before it the tile is picked for the player (HW §8.5).
   */
  raided: boolean | null;
  /** In a party and not its leader: the leader picks (HW §8.3). */
  partyFollower: boolean;
}

/**
 * May the player choose the drop tile (HW §12.2, Vlad 14.10)? Anyone may LOOK at the map; only a signed-in
 * player with a raid behind them, solo or leading their party, may pick `Drop here` / an explicit tile.
 */
export function canChooseTile(r: DropRights): boolean {
  return r.signedIn && r.raided === true && !r.partyFollower;
}

/** Why `Drop here` is not offered to this player (null = it is). */
export function dropHereBlock(r: DropRights): string | null {
  if (!r.signedIn) return "Sign in to pick where you drop";
  if (r.raided !== true) return "Extract once to pick where you drop";
  if (r.partyFollower) return "Your party leader picks the tile";
  return null;
}

// ---------------------------------------------------------------- Auto (HW §8.3, §8.5)

/**
 * `Auto` as the server picks it (WP-7 `pickLobbyTile`, HW §8.3, §8.5), on the map's load buckets instead of
 * the exact seats. Candidates: open T1 with lobby entry open and not full.
 *  - `firstRaid`: ≥ TILE.AUTO_PICK_MIN_LEFT_MS left, the smallest load ≥ 1 (somebody is there), then the
 *    most time left; nobody anywhere — the most time left; none with that much time — the general rule;
 *  - otherwise: among those with ≥ AUTO_PICK_MIN_LEFT_MS left, the most guildmates (`me.guild`), then the
 *    most people, then the most time left; none with that much time — the most time left.
 * null = no candidate.
 */
export function autoPickTile(dto: WorldHexDto | null, now: number, me: WorldHexMeDto | null = null, firstRaid = false, layout: HexLayout | null = layoutFor(dto?.layoutId)): string | null {
  if (!dto || !layout) return null;
  const cands = dto.tiles.filter((d) => layout.byKey.get(d.k)?.tier === 1 && d.open && d.entry !== "closed" && !d.full);
  if (cands.length === 0) return null;
  const left = (d: WorldHexTileDto) => d.wipeAt - now;
  const long = cands.filter((d) => left(d) >= TILE.AUTO_PICK_MIN_LEFT_MS);
  const byTime = (a: WorldHexTileDto, b: WorldHexTileDto) => left(b) - left(a) || (a.k < b.k ? -1 : 1);
  if (firstRaid && long.length) {
    const busy = long.filter((d) => d.load >= 1).sort((a, b) => a.load - b.load || byTime(a, b));
    return (busy[0] ?? [...long].sort(byTime)[0]!).k;
  }
  if (!long.length) return [...cands].sort(byTime)[0]!.k;
  const guild = (k: string) => me?.guild[k] ?? 0;
  return [...long].sort((a, b) => guild(b.k) - guild(a.k) || b.load - a.load || byTime(a, b))[0]!.k;
}

// ---------------------------------------------------------------- an explicit pick that went stale (HW §8.3)

/** Why an explicit T1 pick takes no drop now. */
export type TilePickBlock = "not_t1" | "sealed" | "closed" | "full";

/**
 * Why the explicit pick `key` takes no drop at `now` (server clock), null = it does — or the map is not known
 * yet (the server decides). HW §8.3: an explicit pick is open until `wipeAt − TILE.LOBBY_ENTRY_CLOSE_MS` (checked
 * here too, so the 15 s between map polls never sends a closed pick); a sealed, entry-closed or full tile is out.
 */
export function tilePickBlock(dto: WorldHexDto | null, key: string, now: number, layout: HexLayout | null = layoutFor(dto?.layoutId)): TilePickBlock | null {
  // No map yet, or a layout this build does not have (the join's digest gets the 426): the server decides.
  if (!dto || !layout) return null;
  const t = layout.byKey.get(key);
  if (!t || t.tier !== 1) return "not_t1";
  const d = dto.tiles.find((x) => x.k === key);
  if (!d || !d.open) return "sealed";
  if (d.entry === "closed" || now >= d.wipeAt - TILE.LOBBY_ENTRY_CLOSE_MS) return "closed";
  if (d.full) return "full";
  return null;
}

const PICK_BLOCK_TEXT: Readonly<Record<TilePickBlock, string>> = {
  not_t1: "is not a T1 tile",
  sealed: "is sealed",
  closed: "is closed to new raiders",
  full: "is full",
};

/** `Mill Creek is full — PLAY uses Auto` (the world card above PLAY, the World panel). */
export function stalePickNote(key: string, why: TilePickBlock, layout: HexLayout = hexLayout()): string {
  return `${layout.byKey.get(key)?.name ?? "Your tile"} ${PICK_BLOCK_TEXT[why]} — PLAY uses Auto`;
}

/** Where PLAY drops this player (HW §8.3, §12.2): a follower — the leader's pick; an allowed choice; else Auto. */
export interface DropTarget {
  key: string | null;
  kind: "drop" | "auto" | "leader";
  /** The player's explicit pick that takes no drop now (tilePickBlock): PLAY falls back to Auto and says so. */
  stale?: { key: string; why: TilePickBlock };
}

export function dropTarget(o: {
  hex: WorldHexDto | null;
  now: number;
  choice: DropChoice;
  mayChoose: boolean;
  me?: WorldHexMeDto | null;
  firstRaid?: boolean;
  /** A follower's view of the leader's pick ("q,r", null = Auto, undefined = not a follower / unknown). */
  leaderTile?: string | null;
  follower?: boolean;
}): DropTarget {
  if (o.follower && o.leaderTile) return { key: o.leaderTile, kind: "leader" };
  const auto = () => autoPickTile(o.hex, o.now, o.me ?? null, o.firstRaid ?? false);
  if (!o.follower && o.mayChoose && o.choice.tile) {
    const why = tilePickBlock(o.hex, o.choice.tile, o.now);
    if (!why) return { key: o.choice.tile, kind: "drop" };
    return { key: auto(), kind: "auto", stale: { key: o.choice.tile, why } };
  }
  return { key: auto(), kind: "auto" };
}

/** The explicit pick PLAY sends: the player's tile while it still takes drops (tilePickBlock), else null = Auto. */
export function livePick(o: { hex: WorldHexDto | null; now: number; choice: DropChoice; mayChoose: boolean }): string | null {
  if (!o.mayChoose || !o.choice.tile) return null;
  return tilePickBlock(o.hex, o.choice.tile, o.now) ? null : o.choice.tile;
}

// ---------------------------------------------------------------- PLAY label (HW §12.2)

export interface DropChoice {
  /** Selected server id (null = the recommended / default one). */
  server: string | null;
  /** Explicit T1 tile key, or null = Auto. */
  tile: string | null;
}

/**
 * The drop request body part of POST /api/world/join (WP-7 HexJoinBody): `{server, tile: key | "auto",
 * protocolV, worldDigest}`. `server` is the player's pick, else the server the lobby shows (`serverId`).
 * `tile` is the explicit pick while it still takes drops (livePick; a stale one goes as "auto"). `worldDigest`
 * is this build's digest of the layout the server runs (worldMetaFile(layoutId), HW §12.2 «protocolV или хэш
 * раскладки»): another one is 426 `update_required` before anything is locked; omitted while the map DTO (and so
 * the layout) is not known yet.
 * The client-config flag off (`hexOn` false, HW §15): only `protocolV` — the Steppe route ignores it, and a
 * world switched on before this page's next config poll still gets this shell's protocol (else 426).
 */
export function joinWorldBody(o: {
  hexOn: boolean;
  choice: DropChoice;
  mayChoose: boolean;
  layoutId?: string | null;
  serverId?: string | null;
  hex?: WorldHexDto | null;
  now?: number;
}): { server?: string; tile?: string; protocolV: number; worldDigest?: string } {
  if (!o.hexOn) return { protocolV: CLIENT_PROTOCOL_V };
  // A layout without world meta in this build is a stale shell: a digest that matches nothing gets the 426.
  const digest = o.layoutId ? (worldMetaFile(o.layoutId)?.worldDigest ?? UNKNOWN_WORLD_DIGEST) : undefined;
  const server = o.choice.server ?? o.serverId ?? null;
  const tile = livePick({ hex: o.hex ?? null, now: o.now ?? 0, choice: o.choice, mayChoose: o.mayChoose });
  return {
    ...(server ? { server } : {}),
    tile: tile ?? "auto",
    protocolV: CLIENT_PROTOCOL_V,
    ...(digest ? { worldDigest: digest } : {}),
  };
}

/**
 * The PLAY button's world line: `PLAY · Auto`, `PLAY · Mill Creek (T1)`, `Leader: Mill Creek` for a party
 * member, null when the player has no choice (a newcomer sees plain PLAY).
 */
export function playWorldLabel(o: {
  choice: DropChoice;
  mayChoose: boolean;
  leaderTile?: string | null;
  follower?: boolean;
  layout?: HexLayout;
  /** With the map and the clock, a pick that takes no drop now (tilePickBlock) reads `PLAY · Auto`. */
  hex?: WorldHexDto | null;
  now?: number;
}): string | null {
  const layout = o.layout ?? hexLayout();
  if (o.follower) {
    // The leader's pick (WP-7 PartyDto.tile): a tile, Auto (null), or not told yet (undefined).
    if (o.leaderTile === undefined) return "Leader picks the tile";
    const t = o.leaderTile ? layout.byKey.get(o.leaderTile) : undefined;
    return t ? `Leader: ${t.name}` : "Leader: Auto";
  }
  if (o.leaderTile !== undefined && o.leaderTile !== null) {
    const t = layout.byKey.get(o.leaderTile);
    return t ? `Leader: ${t.name}` : null;
  }
  if (!o.mayChoose) return null;
  const pick = o.hex ? livePick({ hex: o.hex, now: o.now ?? 0, choice: o.choice, mayChoose: true }) : o.choice.tile;
  const t = pick ? layout.byKey.get(pick) : undefined;
  return t ? `PLAY · ${t.name} (${tierName(t.tier)})` : "PLAY · Auto";
}

/** The world map DTO is from another protocol or layout than this build: PLAY becomes `Update required` (HW §12.2). */
export function shellOutdated(dto: Pick<WorldHexDto, "protocolV" | "layoutId"> | null): boolean {
  if (!dto) return false;
  if (dto.protocolV !== CLIENT_PROTOCOL_V) return true;
  // The layout's world meta (its maps' hashes and the digest a join sends) must be in this build.
  if (!worldMetaFile(dto.layoutId)) return true;
  return layoutFor(dto.layoutId) === null;
}

/**
 * Lobby banner when the player's raider sits on a tile ≤ WORLD_MAP.WIPE_SOON_MS before its wipe (HW §12.2):
 * `Your raider is on Red Mesa (T3) — wipes in 4:10. Rejoin`; null otherwise.
 */
export function raiderWipeBanner(me: WorldHexMeDto | null, now: number, layout: HexLayout = hexLayout()): { text: string; key: string } | null {
  const h = me?.here;
  if (!h) return null;
  const left = h.wipeAt - now;
  if (!(left > 0) || left > WORLD_MAP.WIPE_SOON_MS) return null;
  const t = layout.byKey.get(h.k);
  if (!t) return null;
  return { key: t.key, text: `Your raider is on ${t.name} (${tierName(t.tier)}) — wipes in ${fmtCountdown(left)}.` };
}

// ---------------------------------------------------------------- servers (HW §12.5)

export interface ServerRow {
  id: string;
  name: string;
  region: string;
  /** `412/500`. */
  count: string;
  /** 0..1 of the bar. */
  fill: number;
  /** `Guild 7 · Friends 2`, or "" when nobody. */
  people: string;
  status: WorldServerDto["status"];
  statusLabel: string;
  home: boolean;
  recommended: boolean;
  selected: boolean;
  /** The server can be picked now (open, not pinned elsewhere). */
  pickable: boolean;
}

const STATUS_LABEL: Readonly<Record<WorldServerDto["status"], string>> = {
  open: "Open",
  full: "Full",
  starting: "Starting",
  draining: "Closing soon",
  maintenance: "Maintenance",
};

/** Server picker rows (HW §12.5), in the API order. */
export function serverRows(list: readonly WorldServerDto[], me: WorldServersMeDto | null): ServerRow[] {
  const selected = me?.selected ?? me?.recommended ?? list.find((s) => s.status === "open")?.id ?? null;
  return list.map((s) => {
    const g = me?.guildmates[s.id] ?? 0;
    const f = me?.friends[s.id] ?? 0;
    const people = [g > 0 ? `Guild ${g}` : "", f > 0 ? `Friends ${f}` : ""].filter(Boolean).join(" · ");
    const pinned = me?.pinned && me.pinned.serverId !== s.id;
    return {
      id: s.id,
      name: s.name,
      region: s.region,
      count: `${s.players}/${s.capacity}`,
      fill: s.capacity > 0 ? Math.max(0, Math.min(1, s.players / s.capacity)) : 0,
      people,
      status: s.status,
      statusLabel: STATUS_LABEL[s.status] ?? s.status,
      home: me?.home === s.id,
      recommended: me?.recommended === s.id,
      selected: s.id === selected,
      pickable: (s.status === "open" || s.id === selected) && !pinned,
    };
  });
}

/**
 * The servers/me answer for a viewer without one (a guest or a signed-out viewer: WP-7's route is
 * registeredOnly) — built from the live server list, never from the mock: nothing selected, the recommendation
 * by WP-7's rule (servers.ts recommendServer) with no home and no people: the first open server with room below
 * SERVER.NEW_AT_FILL, else the first open one with room.
 */
export function publicServersMe(list: readonly WorldServerDto[]): WorldServersMeDto {
  const room = (s: WorldServerDto) => s.status === "open" && s.players < s.capacity;
  const pick = list.find((s) => room(s) && s.players < SERVER.NEW_AT_FILL * s.capacity) ?? list.find(room) ?? null;
  return { selected: null, recommended: pick?.id ?? null, guildmates: {}, friends: {} };
}

/**
 * The raid World tab's `me` (HW §12.3): the `You` pin always on this room's tile (the HUD knows it before any
 * answer); its wipe and the guildmates badges from /api/world/hex/me when it answered; party mates from
 * /api/party/where.
 */
export function raidWorldMe(tile: string, mine: Pick<WorldHexMeDto, "here" | "guild"> | null, party: WorldHexMeDto["party"]): WorldHexMeDto {
  const here = mine?.here?.k === tile ? mine.here : { k: tile, wipeAt: 0, state: "active" as const };
  return { here, party, guild: mine?.guild ?? {} };
}

/** HW §12.5: the hint at the `Home` badge. */
export const HOME_SERVER_HINT = "Event resources count for points only on your guild's home server";
