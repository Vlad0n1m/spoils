/**
 * Gates of a hex tile on the client (docs/HEX_WORLD.md §7.1–§7.3, §6.9, §12.3). The server computes every
 * gate state; the client only shows it:
 *   - a zone (the GATE.R half-circle at the middle of the edge) tinted by the state, and its label from
 *     the rules book — `→ Ridgeback · T2 · 31:12`, `… · wipes in 6:12`, `Closed — wipe`, `Tile full`,
 *     `Sealed`, `Offline`, `Maintenance — only toward T1`, or `No live gate data` when BattleState.gates is
 *     older than GATE.STALE_MS;
 *   - the personal state over it: `Finish your first raid to travel`, `Too close to wipe for your first
 *     trips`, `Gate ready in 0:14`, and a refusal of the last reserve for a few seconds (gateDenyLabel);
 *   - the one-time hint at the first gate toward a tier without a free extract (noFreeExtractHint);
 *   - the channel start: Interact inside an open gate sends C2S.GATE {slot, mapHash} with the hash of
 *     the destination map this client generated (or the world meta's, before it is ready) — a stale
 *     generator is refused as `update_required` while the player is still on this tile. Only when E has
 *     no target of its own (gateTakesInteract): a body, container, item or lock in reach gets C2S.INTERACT;
 *     otherwise the HUD's F hint reads `F — cross to Ridgeback · T2` (and the touch Use button lights);
 *   - prefetch: an open gate closer than GATE.PREFETCH_PX asks the map cache to build the neighbour;
 *   - `First crossing` (HW §8.5): step 1 lights the gates toward a T2 with NEWBIE.FIRST_CROSSING_MIN_LEFT_MS
 *     left, step 3 the gates back to a T1 (a pulsing halo on the half-circle);
 *   - the channel ring "как у эвакуации" (HW §7.3): a progress arc along the half-circle for
 *     GATE.CHANNEL_MS — from SelfState.gateChannelAt when the server sends it (proposal to WP-8, plan §5
 *     p. 411), predicted from the C2S.GATE this client sent until then (cancelled by leaving the zone,
 *     reloading, healing, taking damage, or a refusal).
 * The zone is the GATE.R half-circle inside the hexagon (its flat side on the hex edge), never the rim.
 * The protocol names come from lib/lobby/hex-dto.ts (WP-8 mirror).
 */
import { Assets, Container, Graphics, Sprite, Text, Texture } from "pixi.js";
import {
  ACT,
  EVAC,
  GATE,
  GATE_FLAG,
  GATE_FLAG_LABEL,
  GATE_STATE,
  GATES_STALE_LABEL,
  HOP,
  NEWBIE,
  gateDenyLabel,
  gateLabel,
  gateReadyLabel,
  hexLayout,
  noFreeExtractHint,
  parseGates,
  tierName,
  worldTileMeta,
  type GateDeny,
  type GateEntry,
  type MapData,
  type TileTier,
} from "@extract/shared";
import { HOP_PROTOCOL, hexSelfOf, hexStateOf, type GateDenyEvent } from "@/lib/lobby/hex-dto";
import { decodeFirstCrossing } from "./first-crossing";
import { GATE_WATCH_MARK_MS, worldEventsView } from "./world-events-marks";
import { reducedMotion } from "./camera";
import { mapCache } from "./map-cache";
import type { GameContext, GameSystem } from "./systems";

export type GateTone = "open" | "warn" | "closed" | "off";

export interface GateView {
  slot: number;
  x: number;
  y: number;
  r: number;
  /** Destination tile key, name, tier and map id. */
  to: string;
  name: string;
  tier: TileTier;
  mapId: string;
  entry: GateEntry | null;
  label: string;
  /** The personal line under the label (block, cooldown, refusal), or null. */
  personal: string | null;
  tone: GateTone;
  /** The player may start a channel here now (state open / warn, live data, no personal block, no cooldown). */
  usable: boolean;
  /** Unit vector from the gate centre into the hexagon: the half-circle is the side it points to. */
  nx: number;
  ny: number;
}

export interface GateSelf {
  gateFlags: number;
  gateReadyAt: number;
}

/** A refusal shown under a gate until `until` (performance clock of the caller). */
export interface GateDenyShown {
  slot: number;
  text: string;
  until: number;
}

/** How long a reserve refusal stays under its gate. */
export const GATE_DENY_SHOW_MS = 4_000;

const TONE: Readonly<Record<number, GateTone>> = {
  [GATE_STATE.OPEN]: "open",
  [GATE_STATE.WARN]: "warn",
  [GATE_STATE.CLOSED_WIPE]: "closed",
  [GATE_STATE.FULL]: "closed",
};

/** Label of a refusal event with its numbers (HW §7.2): kit_light have/need stake, guild_limit held/cap, reserve_cooldown waitMs. */
export function denyText(ev: GateDenyEvent, destTier: TileTier): string {
  const deny = ev.deny as GateDeny;
  if (deny === "kit_light") return gateDenyLabel(deny, { tier: destTier, stakeCents: ev.have });
  if (deny === "guild_limit") return gateDenyLabel(deny, { tier: destTier, held: ev.have, cap: ev.need });
  if (deny === "reserve_cooldown") return gateDenyLabel(deny, { waitMs: ev.waitMs });
  return gateDenyLabel(deny, { tier: destTier });
}

/** Every gate of a hex map with its label at the room clock (empty on the Steppe). */
export function gateViews(map: MapData | null, gatesStr: string, clockMs: number, self: GateSelf, denies: readonly GateDenyShown[] = [], nowPerf = 0): GateView[] {
  if (!map?.gates?.length || !map.tile) return [];
  const cx = map.shape?.cx ?? map.width / 2;
  const cy = map.shape?.cy ?? map.height / 2;
  const parsed = parseGates(gatesStr, clockMs);
  let layout: ReturnType<typeof hexLayout> | null = null;
  try {
    layout = hexLayout(map.tile.layoutId);
  } catch {
    layout = null;
  }
  return map.gates.map((g) => {
    const dest = layout?.byKey.get(g.to);
    const tier = (dest?.tier ?? map.tile!.tier) as TileTier;
    const name = dest?.name ?? g.to;
    const entry = parsed.gates.find((e) => e.slot === g.slot) ?? null;
    const stale = parsed.stale || !entry;
    const label = stale ? GATES_STALE_LABEL : gateLabel(entry!, { name, tier }, clockMs);
    const tone: GateTone = stale ? "off" : (TONE[entry!.st] ?? "off");
    let personal: string | null = null;
    const destLeft = entry ? entry.destWipeS * 1000 - clockMs : Infinity;
    if (self.gateFlags & GATE_FLAG.FIRST_RAID) personal = GATE_FLAG_LABEL.FIRST_RAID;
    else if (self.gateFlags & GATE_FLAG.NEWBIE && destLeft < NEWBIE.GATE_MIN_LEFT_MS) personal = GATE_FLAG_LABEL.NEWBIE;
    else if (self.gateReadyAt > clockMs) personal = gateReadyLabel(self.gateReadyAt - clockMs);
    const deny = denies.find((d) => d.slot === g.slot && d.until > nowPerf);
    if (deny) personal = deny.text;
    const usable = (tone === "open" || tone === "warn") && !(self.gateFlags & GATE_FLAG.FIRST_RAID) && !(self.gateFlags & GATE_FLAG.NEWBIE && destLeft < NEWBIE.GATE_MIN_LEFT_MS) && self.gateReadyAt <= clockMs;
    const len = Math.hypot(cx - g.x, cy - g.y) || 1;
    return {
      slot: g.slot, x: g.x, y: g.y, r: g.r || GATE.R, to: g.to, name, tier,
      mapId: dest?.mapId ?? `hex/${map.tile!.layoutId}/${g.to.replace(",", "/")}`,
      entry, label, personal, tone, usable, nx: (cx - g.x) / len, ny: (cy - g.y) / len,
    };
  });
}

/** Is (x, y) in the gate's half-circle: within GATE.R of the centre, on the hexagon's side of its edge? */
export function inGateZone(v: Pick<GateView, "x" | "y" | "r" | "nx" | "ny">, x: number, y: number): boolean {
  const dx = x - v.x;
  const dy = y - v.y;
  return dx * dx + dy * dy <= v.r * v.r && dx * v.nx + dy * v.ny >= 0;
}

/** The gate whose half-circle holds (x, y), or null. */
export function gateAt(views: readonly GateView[], x: number, y: number): GateView | null {
  for (const v of views) if (inGateZone(v, x, y)) return v;
  return null;
}

/**
 * `First crossing` (HW §8.5) lights gates: step 0 (`Cross a gate to a T2 tile with 20+ min left`) — the open
 * gates toward a NEWBIE.FIRST_CROSSING_TIER tile with ≥ NEWBIE.FIRST_CROSSING_MIN_LEFT_MS to its wipe; step 2
 * (`Come back to a T1 tile and extract`) — the open gates toward a T1. Other steps / no quest: none.
 */
export function firstCrossingLit(views: readonly GateView[], quest: string | undefined, clockMs: number): Set<number> {
  const q = decodeFirstCrossing(quest);
  const lit = new Set<number>();
  if (!q || (q.step !== 0 && q.step !== 2)) return lit;
  for (const v of views) {
    if (!v.usable || !v.entry) continue;
    if (q.step === 0 && v.tier === NEWBIE.FIRST_CROSSING_TIER && v.entry.destWipeS * 1000 - clockMs >= NEWBIE.FIRST_CROSSING_MIN_LEFT_MS) lit.add(v.slot);
    if (q.step === 2 && v.tier === 1) lit.add(v.slot);
  }
  return lit;
}

/** A running gate channel as the client knows it: the slot and the room clock it started at. */
export interface GateChannel {
  slot: number;
  startedAt: number;
}

/**
 * Progress 0..1 of a gate channel at `clockMs` (GATE.CHANNEL_MS), held at 1 while the player waits for the
 * reserve answer (HOP.RESERVE_WAIT_MS); null once that is over too (the hop or a refusal decides).
 */
export function channelProgress(ch: GateChannel | null, clockMs: number): number | null {
  if (!ch) return null;
  const t = clockMs - ch.startedAt;
  if (t < 0 || t > GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS) return null;
  return Math.min(1, t / GATE.CHANNEL_MS);
}

/** The server's channel (SelfState.gateChannelAt / gateChannelSlot, WP-8) wins over the local prediction. */
export function currentChannel(server: { gateChannelAt: number; gateChannelSlot: number }, predicted: GateChannel | null, standingIn: number | null): GateChannel | null {
  if (server.gateChannelAt > 0) {
    const slot = server.gateChannelSlot >= 0 ? server.gateChannelSlot : (standingIn ?? -1);
    return slot >= 0 ? { slot, startedAt: server.gateChannelAt } : null;
  }
  return predicted;
}

/** Destination maps to prepare: open / warn gates closer than GATE.PREFETCH_PX (HW §6.9). */
export function prefetchMapIds(views: readonly GateView[], x: number, y: number): string[] {
  const out: string[] = [];
  for (const v of views) {
    if (v.tone !== "open" && v.tone !== "warn") continue;
    if ((v.x - x) ** 2 + (v.y - y) ** 2 <= GATE.PREFETCH_PX * GATE.PREFETCH_PX) out.push(v.mapId);
  }
  return out;
}

/** The hash C2S.GATE carries: this client's generated destination map, else the world meta's (HW §7.3). */
export function destMapHash(mapId: string, cached: string | null): string {
  return cached ?? worldTileMeta(mapId)?.hash ?? "";
}

/**
 * Does E start this gate's channel (HW §7.3)? Only in a usable gate and only when E has no target of its own:
 * a body, a container, a ground item or a lock in reach — what the server's interact would take (the HUD's
 * F hint) — wins, so pressing E to loot a body in a gate fight never starts a 5 s channel and hops the player.
 */
export function gateTakesInteract(v: Pick<GateView, "usable"> | null, otherTarget: boolean): boolean {
  return !!v && v.usable && !otherTarget;
}

/**
 * What E does inside a gate (HW §7.3): `send` — C2S.GATE starts the channel; `hold` — this gate's channel already
 * runs (the server's SelfState.gateChannelAt / gateChannelSlot, or the one this client predicted from its own
 * C2S.GATE): the press is taken and nothing is sent, so a double tap (the touch Use button) never restarts the
 * 5 s channel nor spends another reserve; `pass` — not the gate's press (no usable gate here, E has a target of
 * its own, the raider is down or watching): the usual C2S.INTERACT.
 */
export function gatePress(o: {
  view: Pick<GateView, "slot" | "usable"> | null;
  otherTarget: boolean;
  alive: boolean;
  live: boolean;
  server: { gateChannelAt: number; gateChannelSlot: number };
  predicted: GateChannel | null;
  clockMs: number;
}): "send" | "hold" | "pass" {
  if (!o.alive || !o.live || !o.view || !gateTakesInteract(o.view, o.otherTarget)) return "pass";
  const slot = o.view.slot;
  if (o.server.gateChannelAt > 0 && (o.server.gateChannelSlot < 0 || o.server.gateChannelSlot === slot)) return "hold";
  if (o.predicted?.slot === slot && channelProgress(o.predicted, o.clockMs) !== null) return "hold";
  return "send";
}

/** The F hint inside a usable gate when E has nothing else to do: `F — cross to Ridgeback · T2`. */
export function gateInteractHint(v: Pick<GateView, "name" | "tier">): string {
  return `F — cross to ${v.name} · ${tierName(v.tier)}`;
}

/** The first gate toward a tier without a free extract shows noFreeExtractHint once (HW §8.5). */
export function needsNoExtractHint(view: GateView, seen: boolean): boolean {
  return !seen && EVAC.BY_TIER[view.tier] !== "free";
}

// ---------------------------------------------------------------- the system

const TONE_COLOR: Readonly<Record<GateTone, number>> = { open: 0xccff00, warn: 0xfbbf24, closed: 0xef4444, off: 0x9ca3af };
export const HINT_KEY = "spoils.hint.noFreeExtract";
/**
 * Where the one-time `T2+ tiles have no free extract…` hint goes (HW §8.5): screen space, centred a little below the
 * player (at 64 % of the height) — between the raider and the bottom HUD on a phone held sideways and on desktop.
 * World-space text under the gate covered the HUD's F hint and ran off a phone's screen (bench 15.10).
 */
export function noExtractHintAt(width: number, height: number): { x: number; y: number; wrap: number } {
  return { x: width / 2, y: height * 0.64, wrap: Math.round(Math.min(640, width * 0.8)) };
}
const FONT = "ui-rounded, 'Trebuchet MS', system-ui, sans-serif";

interface GateSprite {
  /** The painted ground decal (art/hex gate-decal; under everything that moves, ctx.layers.ground). */
  decal: Sprite;
  zone: Graphics;
  halo: Graphics;
  ring: Graphics;
  label: Text;
  personal: Text;
}

/** The half-circle path of a gate (flat side on the hex edge) at radius `r`. */
function halfDisc(g: Graphics, v: GateView, r: number): Graphics {
  const a = Math.atan2(v.ny, v.nx);
  return g.moveTo(v.x, v.y).arc(v.x, v.y, r, a - Math.PI / 2, a + Math.PI / 2).closePath();
}

const LIT_COLOR = 0xccff00;

/**
 * The gate's ground decal (public/sprites/gate_decal.png, from art/hex/raw/gate-decal.png): the flat side on the hex
 * edge, the chevrons toward it. Its inner lime field is the GATE.R zone: DECAL_INNER_HALF_W of the texture's width is
 * its half-width, DECAL_INNER_RISE of the height its rise from the flat edge line (DECAL_FLAT_Y down the texture). The
 * painted field is an arch 1.25× taller than wide, so the sprite scales the two axes apart: the field lies on the
 * half-disc of radius GATE.R the server checks (gates-client.test.ts measures the PNG).
 */
export const GATE_DECAL_URL = "/sprites/gate_decal.png";
export const DECAL_INNER_HALF_W = 0.29;
export const DECAL_INNER_RISE = 0.637;
export const DECAL_FLAT_Y = 0.922;

/** Rotation of the decal at a gate: the texture's up (−y) turned onto the gate's inward normal (nx, ny). */
export function decalRotation(nx: number, ny: number): number {
  return Math.atan2(nx, -ny);
}

/**
 * Where and how the decal sits at a gate (its anchor is (0.5, DECAL_FLAT_Y) — the flat edge line): at the gate's centre,
 * turned onto the inward normal, scaled so the inner field's half-width and rise are both GATE.R (`v.r`) on the ground.
 */
export function decalTransform(
  v: Pick<GateView, "x" | "y" | "nx" | "ny" | "r">,
  texWidth: number,
  texHeight: number,
): { x: number; y: number; rotation: number; scaleX: number; scaleY: number } {
  return {
    x: v.x,
    y: v.y,
    rotation: decalRotation(v.nx, v.ny),
    scaleX: v.r / (Math.max(1, texWidth) * DECAL_INNER_HALF_W),
    scaleY: v.r / (Math.max(1, texHeight) * DECAL_INNER_RISE),
  };
}

/** EventsMsg.gw (WP-8 Gate watch): [x, y] pairs of the strangers at the arrival gate → marks until `until` (≤ 16). */
export function gateWatchMarks(gw: unknown, until: number): Array<{ x: number; y: number; until: number }> | null {
  if (!Array.isArray(gw)) return null;
  const pts: Array<{ x: number; y: number; until: number }> = [];
  for (let i = 0; i + 1 < gw.length && pts.length < 16; i += 2) {
    const x = gw[i];
    const y = gw[i + 1];
    if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y, until });
  }
  return pts;
}

export function createGatesSystem(): GameSystem {
  const root = new Container();
  const sprites = new Map<number, GateSprite>();
  const denies: GateDenyShown[] = [];
  let views: GateView[] = [];
  let nextAt = 0;
  let hintSeen = (() => {
    try {
      return typeof localStorage !== "undefined" && localStorage.getItem(HINT_KEY) === "1";
    } catch {
      return false;
    }
  })();
  let hint: Text | null = null;
  let ctxRef: GameContext | null = null;
  /** The channel this client asked for (C2S.GATE), until the server's field or a cancel says otherwise. */
  let predicted: GateChannel | null = null;
  let lastHp = -1;
  let lit = new Set<number>();
  /** Drawn state of each ring (whole percent, −1 = none), so the arc is redrawn only when it moves. */
  const ringPct = new Map<number, number>();

  const decals = new Container();
  let decalTex: Texture | null = null;
  const sprite = (slot: number): GateSprite => {
    let s = sprites.get(slot);
    if (!s) {
      const decal = new Sprite(decalTex ?? Texture.EMPTY);
      decal.anchor.set(0.5, DECAL_FLAT_Y);
      decal.visible = decalTex !== null;
      decals.addChild(decal);
      const zone = new Graphics();
      const halo = new Graphics();
      const ring = new Graphics();
      const label = new Text({ text: "", style: { fontFamily: FONT, fontSize: 64, fontWeight: "900", fill: 0xffffff, stroke: { color: 0x000000, width: 12 } } });
      const personal = new Text({ text: "", style: { fontFamily: FONT, fontSize: 48, fontWeight: "800", fill: 0xfde68a, stroke: { color: 0x000000, width: 10 } } });
      label.anchor.set(0.5, 1);
      personal.anchor.set(0.5, 0);
      root.addChild(halo, zone, ring, label, personal);
      s = { decal, zone, halo, ring, label, personal };
      sprites.set(slot, s);
    }
    return s;
  };

  return {
    id: "gates",
    init(ctx) {
      ctxRef = ctx;
      ctx.layers.ground.addChild(decals);
      ctx.layers.worldTop.addChild(root);
      // The decal is art only: a missing file leaves the drawn zone.
      void Assets.load<Texture>(GATE_DECAL_URL).then(
        (t) => {
          if (decals.destroyed) return;
          decalTex = t;
          for (const s of sprites.values()) {
            s.decal.texture = t;
            s.decal.visible = true;
          }
        },
        () => undefined,
      );
    },
    frame(_dt, ctx) {
      const map = ctx.map();
      const state = ctx.state();
      if (!map?.gates?.length || !state) {
        root.visible = false;
        decals.visible = false;
        return;
      }
      root.visible = true;
      decals.visible = true;
      const now = performance.now();
      const clock = ctx.clockMs();
      // Labels carry seconds: rebuild them a few times a second, not every frame.
      if (now >= nextAt) {
        nextAt = now + 250;
        const self = hexSelfOf(ctx.self());
        views = gateViews(map, hexStateOf(state).gates, clock, self, denies, now);
        lit = firstCrossingLit(views, ctx.self()?.quest, clock);
        for (const v of views) {
          const s = sprite(v.slot);
          const color = TONE_COLOR[v.tone];
          if (s.decal.texture.width > 1) {
            const d = decalTransform(v, s.decal.texture.width, s.decal.texture.height);
            s.decal.position.set(d.x, d.y);
            s.decal.rotation = d.rotation;
            s.decal.scale.set(d.scaleX, d.scaleY);
            // A gate you cannot take reads dimmed under its label.
            s.decal.alpha = v.tone === "off" || v.tone === "closed" ? 0.45 : 1;
          }
          s.zone.clear();
          // Over the decal only the state's outline (the tint shows through less on the painted ground).
          halfDisc(s.zone, v, v.r).fill({ color, alpha: s.decal.visible ? 0.06 : 0.16 }).stroke({ color, width: 10, alpha: 0.85 });
          s.halo.clear();
          if (lit.has(v.slot)) halfDisc(s.halo, v, v.r + 70).stroke({ color: LIT_COLOR, width: 26, alpha: 0.9 });
          if (s.label.text !== v.label) s.label.text = v.label;
          s.label.style.fill = color;
          // Labels inside the playable half (a gate on the top edge would put text over the rim above it).
          const lx = v.x + v.nx * v.r * 0.5;
          const ly = v.y + v.ny * v.r * 0.5;
          s.label.position.set(lx, ly - 6);
          const p = v.personal ?? "";
          if (s.personal.text !== p) s.personal.text = p;
          s.personal.position.set(lx, ly + 6);
        }
        const pos = ctx.selfPos();
        // The predicted channel ends when the player leaves its zone, reloads, heals, takes damage.
        const me = ctx.me();
        const hp = me?.hp ?? -1;
        if (predicted) {
          const v = views.find((x) => x.slot === predicted!.slot);
          const act = me?.act ?? 0;
          if (!v || !inGateZone(v, pos.x, pos.y) || act & (ACT.RELOAD | ACT.HEAL) || (lastHp >= 0 && hp >= 0 && hp < lastHp) || !me?.alive) predicted = null;
        }
        lastHp = hp;
        for (const id of prefetchMapIds(views, pos.x, pos.y)) mapCache.prefetch(id);
        const near = gateAt(views, pos.x, pos.y) ?? views.find((v) => (v.x - pos.x) ** 2 + (v.y - pos.y) ** 2 <= (GATE.R * 4) ** 2) ?? null;
        if (near && needsNoExtractHint(near, hintSeen)) {
          hintSeen = true;
          try {
            localStorage.setItem(HINT_KEY, "1");
          } catch {
            /* private mode: once per page */
          }
          const cam = ctx.camera();
          const at = noExtractHintAt(cam.width, cam.height);
          hint ??= new Text({ text: noFreeExtractHint(), style: { fontFamily: FONT, fontSize: 19, fontWeight: "800", fill: 0xffffff, stroke: { color: 0x000000, width: 5 }, wordWrap: true, wordWrapWidth: at.wrap, align: "center" } });
          hint.anchor.set(0.5, 0.5);
          hint.position.set(at.x, at.y);
          ctx.layers.screen.addChild(hint);
          const h = hint;
          setTimeout(() => {
            if (!h.destroyed) h.visible = false;
          }, 8_000);
        }
      }
      // The channel ring, every frame (it moves): the server's channel, else the predicted one.
      const pos = ctx.selfPos();
      const ch = currentChannel(hexSelfOf(ctx.self()), predicted, gateAt(views, pos.x, pos.y)?.slot ?? null);
      const prog = channelProgress(ch, clock);
      if (prog === null && predicted && clock - predicted.startedAt > GATE.CHANNEL_MS + HOP.RESERVE_WAIT_MS) predicted = null;
      // Lit gates breathe (not with reduced motion: the halo stays still).
      const breathe = reducedMotion() ? 0.9 : 0.55 + 0.4 * Math.sin(now / 260);
      for (const v of views) {
        const s = sprites.get(v.slot);
        if (!s) continue;
        s.halo.alpha = lit.has(v.slot) ? breathe : 1;
        const pct = ch && ch.slot === v.slot && prog !== null ? Math.round(prog * 100) : -1;
        if (ringPct.get(v.slot) === pct) continue;
        ringPct.set(v.slot, pct);
        s.ring.clear();
        if (pct < 0) continue;
        const a = Math.atan2(v.ny, v.nx);
        const rr = v.r + 18;
        s.ring.arc(v.x, v.y, rr, a - Math.PI / 2, a + Math.PI / 2).stroke({ width: 16, color: 0x000000, alpha: 0.35 });
        if (pct > 0) {
          const a0 = a - Math.PI / 2;
          s.ring.moveTo(v.x + Math.cos(a0) * rr, v.y + Math.sin(a0) * rr).arc(v.x, v.y, rr, a0, a0 + (pct / 100) * Math.PI).stroke({ width: 16, color: 0xffffff, alpha: 0.95, cap: "round" });
        }
      }
    },
    onEvents(ev) {
      // Gate watch (HW §7.1, WP-8 EventsMsg.gw): [x, y] pairs of the strangers at the arrival gate, while shielded.
      const gw = gateWatchMarks((ev as unknown as { gw?: unknown }).gw, performance.now() + GATE_WATCH_MARK_MS);
      if (gw) worldEventsView.gateWatch = gw;
      const list = (ev as unknown as { gate?: GateDenyEvent[] }).gate;
      if (!Array.isArray(list)) return;
      const map = ctxRef?.map();
      for (const e of list) {
        const v = views.find((x) => x.slot === e.slot);
        const tier = (v?.tier ?? map?.tile?.tier ?? 1) as TileTier;
        const i = denies.findIndex((d) => d.slot === e.slot);
        const shown = { slot: e.slot, text: denyText(e, tier), until: performance.now() + GATE_DENY_SHOW_MS };
        if (predicted?.slot === e.slot) predicted = null;
        if (i >= 0) denies[i] = shown;
        else denies.push(shown);
      }
      nextAt = 0;
    },
    interactHint() {
      if (!ctxRef || predicted || !ctxRef.me()?.alive || (ctxRef.view?.() ?? "live") !== "live") return null;
      const pos = ctxRef.selfPos();
      const v = gateAt(views, pos.x, pos.y);
      if (!v || !gateTakesInteract(v, ctxRef.interactTarget?.() === true)) return null;
      if (hexSelfOf(ctxRef.self()).gateChannelAt > 0) return null;
      return gateInteractHint(v);
    },
    command(name) {
      if (name !== "interact" || !ctxRef) return false;
      const pos = ctxRef.selfPos();
      const v = gateAt(views, pos.x, pos.y);
      const press = gatePress({
        view: v,
        otherTarget: ctxRef.interactTarget?.() === true,
        alive: ctxRef.me()?.alive === true,
        live: (ctxRef.view?.() ?? "live") === "live",
        server: hexSelfOf(ctxRef.self()),
        predicted,
        clockMs: ctxRef.clockMs(),
      });
      if (press === "pass" || !v) return false;
      if (press === "hold") return true;
      ctxRef.room.send(HOP_PROTOCOL.GATE, { slot: v.slot, mapHash: destMapHash(v.mapId, mapCache.hashOf(v.mapId)) });
      mapCache.prefetch(v.mapId);
      predicted = { slot: v.slot, startedAt: ctxRef.clockMs() };
      lastHp = ctxRef.me()?.hp ?? -1;
      return true;
    },
    dispose() {
      root.destroy({ children: true });
      decals.destroy({ children: true });
      if (hint && !hint.destroyed) hint.destroy();
      sprites.clear();
      denies.length = 0;
      views = [];
      ctxRef = null;
      hint = null;
      predicted = null;
      ringPct.clear();
    },
  };
}
