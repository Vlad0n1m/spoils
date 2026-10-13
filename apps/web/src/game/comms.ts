/**
 * In-raid pings and emotes in the battle client (shared comms.ts; server sim/comms.ts + audience.ts).
 *
 * - Ping (party only): the server echoes our own pings and relays our party mates' in the `ev`
 *   batch (EventsMsg.pings); nobody outside the party ever gets them. Each ping is drawn for
 *   COMMS.PING_TTL_MS: a pin with the kind's glyph and "Enemy · Rook" at the spot when it is on
 *   screen, an arrow with "Enemy · 34 m" at the screen edge when it is not, and a dot on the
 *   minimap (minimap.ts). A short UI sound plays when one arrives.
 * - Emote: EventsMsg.emotes holds the emotes of players this client sees (or of party mates): a
 *   bubble over the head for COMMS.EMOTE_TTL_MS, preset phrases only.
 * - Sending (renderer.ts): a quick ping marks where the player aims and snaps to the nearest enemy /
 *   ground item / corpse / container there (snapPing); the wheel (input.ts: hold the middle mouse
 *   button or Q for pings, hold V for emotes; phones: long press on the ping button for both) picks
 *   a kind or an emote by direction (wheelPick). Both are pre-checked against the server's limits
 *   (takeRate) so a refused request never goes out.
 *
 * This file holds the pure parts (parsers, CommsStore, snapPing, wheelPick, wheelOptions; no Pixi,
 * tested in comms.test.ts); comms-system.ts draws.
 * Run: apps/game-server/node_modules/.bin/tsx --test apps/web/src/game/comms.test.ts
 */

import { COMMS, EMOTE_LABELS, EMOTES, PING_KINDS, PING_LABELS, isEmoteId, isPingKind, type EmoteId, type EventsMsg, type PingKind } from "@extract/shared";

// ---------------------------------------------------------------------------------------------
// Messages and the store (pure)
// ---------------------------------------------------------------------------------------------

const KEY_RE = /^p\d{1,4}$/;
const NAME_MAX = 24;
const ID_MAX = 64;
/** Pings kept per pinger (the newest win): the server allows 3 per 5 s, each lives 8 s. */
export const PINGS_PER_PINGER = 3;
/** At most this many pings on screen at once (a full party pinging at the limit). */
const MAX_PINGS = 12;

export interface PingIn {
  k: PingKind;
  x: number;
  y: number;
  by: string;
  name: string;
}

export interface EmoteIn {
  id: string;
  e: EmoteId;
}

/** The well-formed entries of EventsMsg.pings (untrusted network data); bad ones are skipped. */
export function parsePings(raw: unknown): PingIn[] {
  if (!Array.isArray(raw)) return [];
  const out: PingIn[] = [];
  for (const p of raw.slice(0, MAX_PINGS)) {
    if (!p || typeof p !== "object") continue;
    const { k, x, y, by, name } = p as Record<string, unknown>;
    if (!isPingKind(k) || typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (typeof by !== "string" || !KEY_RE.test(by)) continue;
    const nick = typeof name === "string" ? [...name.trim()].slice(0, NAME_MAX).join("") : "";
    out.push({ k, x, y, by, name: nick || "Mate" });
  }
  return out;
}

/** The well-formed entries of EventsMsg.emotes. */
export function parseEmotes(raw: unknown): EmoteIn[] {
  if (!Array.isArray(raw)) return [];
  const out: EmoteIn[] = [];
  for (const m of raw.slice(0, 32)) {
    if (!m || typeof m !== "object") continue;
    const { id, e } = m as Record<string, unknown>;
    if (typeof id !== "string" || !id || id.length > ID_MAX || !isEmoteId(e)) continue;
    out.push({ id, e });
  }
  return out;
}

export interface ActivePing extends PingIn {
  /** Unique per client (draw pooling). */
  seq: number;
  /** performance.now() when it arrived. */
  at: number;
}

export interface ActiveEmote extends EmoteIn {
  at: number;
}

/**
 * Pings and emotes that are still up. Pings expire after COMMS.PING_TTL_MS, PINGS_PER_PINGER per
 * pinger (the oldest goes first); one bubble per player (a new emote replaces the old one), gone
 * after COMMS.EMOTE_TTL_MS.
 */
export class CommsStore {
  private list: ActivePing[] = [];
  private readonly bubbles = new Map<string, ActiveEmote>();
  private seq = 0;

  /** Feed one `ev` batch received at `now`. Returns how many new pings arrived. */
  ingest(ev: Pick<EventsMsg, "pings" | "emotes"> | null | undefined, now: number): number {
    if (!ev) return 0;
    const pings = parsePings(ev.pings);
    for (const p of pings) {
      const mine = this.list.filter((q) => q.by === p.by);
      if (mine.length >= PINGS_PER_PINGER) this.list.splice(this.list.indexOf(mine[0]!), 1);
      this.list.push({ ...p, seq: ++this.seq, at: now });
      if (this.list.length > MAX_PINGS) this.list.shift();
    }
    for (const e of parseEmotes(ev.emotes)) this.bubbles.set(e.id, { ...e, at: now });
    return pings.length;
  }

  /** Pings still up at `now`, oldest first. */
  pings(now: number): readonly ActivePing[] {
    if (this.list.some((p) => now - p.at >= COMMS.PING_TTL_MS)) this.list = this.list.filter((p) => now - p.at < COMMS.PING_TTL_MS);
    return this.list;
  }

  /** Emote bubbles still up at `now`. */
  emotes(now: number): ActiveEmote[] {
    const out: ActiveEmote[] = [];
    for (const [id, e] of this.bubbles) {
      if (now - e.at >= COMMS.EMOTE_TTL_MS) this.bubbles.delete(id);
      else out.push(e);
    }
    return out;
  }

  clear(): void {
    this.list = [];
    this.bubbles.clear();
  }
}

// ---------------------------------------------------------------------------------------------
// Sending (pure helpers)
// ---------------------------------------------------------------------------------------------

/** What a ping may snap to near the aim point (world px). */
export interface SnapCandidate {
  x: number;
  y: number;
  kind: "enemy" | "loot";
}

/** A quick ping snaps to an enemy / loot within this many world px of the aim point (phones: wider). */
export const SNAP_PX = 64;
export const SNAP_PX_TOUCH = 110;

/**
 * Where a ping goes and what it says. `kind` null = a quick ping: the nearest enemy or loot within
 * `radius` of the aim point (enemies first) decides the kind and the spot, else "go" at the point.
 * A wheel kind: "enemy" / "loot" snap to the nearest candidate of that kind, "help" marks the
 * player's own spot, "extract" the nearest of the player's extracts, "go" the point itself.
 */
export function snapPing(
  kind: PingKind | null,
  point: { x: number; y: number },
  self: { x: number; y: number } | null,
  candidates: readonly SnapCandidate[],
  extracts: readonly { x: number; y: number }[],
  radius = SNAP_PX,
): { k: PingKind; x: number; y: number } {
  const nearest = (want: SnapCandidate["kind"], r: number) => {
    let best: SnapCandidate | null = null;
    let bd = r;
    for (const c of candidates) {
      if (c.kind !== want) continue;
      const d = Math.hypot(c.x - point.x, c.y - point.y);
      if (d <= bd) {
        bd = d;
        best = c;
      }
    }
    return best;
  };
  const at = (k: PingKind, p: { x: number; y: number }) => ({ k, x: Math.round(p.x), y: Math.round(p.y) });
  if (kind === null) {
    const e = nearest("enemy", radius);
    if (e) return at("enemy", e);
    const l = nearest("loot", radius);
    if (l) return at("loot", l);
    return at("go", point);
  }
  if (kind === "enemy" || kind === "loot") return at(kind, nearest(kind, radius) ?? point);
  if (kind === "help") return at("help", self ?? point);
  if (kind === "extract") {
    let best: { x: number; y: number } | null = null;
    let bd = Infinity;
    for (const e of extracts) {
      const d = Math.hypot(e.x - point.x, e.y - point.y);
      if (d < bd) {
        bd = d;
        best = e;
      }
    }
    return at("extract", best ?? point);
  }
  return at("go", point);
}

/** One wheel entry: a ping kind or an emote. */
export type WheelOption = { t: "ping"; k: PingKind } | { t: "emote"; e: EmoteId };
export type WheelMode = "ping" | "emote" | "all";

/**
 * Wheel entries, clockwise from the top: pings, emotes, or (phones, one button) the pings on the
 * right half and the emotes on the left.
 */
export function wheelOptions(mode: WheelMode): WheelOption[] {
  const pings: WheelOption[] = PING_KINDS.map((k) => ({ t: "ping", k }));
  const emotes: WheelOption[] = EMOTES.map((e) => ({ t: "emote", e }));
  return mode === "ping" ? pings : mode === "emote" ? emotes : [...pings, ...emotes];
}

export function wheelLabel(o: WheelOption): string {
  return o.t === "ping" ? PING_LABELS[o.k] : EMOTE_LABELS[o.e];
}

/** The pointer must move this far (CSS px) from the wheel's origin before a sector is picked. */
export const WHEEL_DEAD_PX = 22;
/** Hold the middle mouse button / Q / the ping button this long and the wheel opens. */
export const WHEEL_HOLD_MS = 220;

/**
 * The sector under a pointer offset (dx, dy) from the wheel's origin: n sectors, sector 0 centred
 * straight up, then clockwise. -1 inside the dead zone (release there = cancel).
 */
export function wheelPick(dx: number, dy: number, n: number, dead = WHEEL_DEAD_PX): number {
  if (!(n > 0) || !(Math.hypot(dx, dy) >= dead)) return -1;
  const step = (Math.PI * 2) / n;
  let rel = Math.atan2(dy, dx) + Math.PI / 2;
  rel = ((rel % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  return Math.round(rel / step) % n;
}

/** Centre of sector i of n (radians, screen angle). */
export function sectorAngle(i: number, n: number): number {
  return -Math.PI / 2 + (i * Math.PI * 2) / n;
}

/** Own pings: the HUD lime. Mates: their marker colour (party.ts MATE_COLORS). Anyone else: white. */
export const OWN_PING_COLOR = 0xccff00;

/** The colour of a ping by `by` for the player with self key `selfKey`. */
export function pingColor(by: string, selfKey: string | null, mates: readonly { key: string; color: number }[]): number {
  if (by === selfKey) return OWN_PING_COLOR;
  for (const m of mates) if (m.key === by) return m.color;
  return 0xffffff;
}

/** The wheel as the renderer hands it to the drawing system (GameContext.commsWheel). */
export interface WheelView {
  mode: WheelMode;
  /** Screen centre to draw it at (CSS px). */
  x: number;
  y: number;
  /** Highlighted sector, -1 = none. */
  pick: number;
}

/** "Enemy · 34 m" toward an off-screen ping (`meters` = distance, cinematics.ts PX_PER_METER). */
export function pingEdgeLabel(k: PingKind, meters: number): string {
  return `${PING_LABELS[k]} · ${Math.max(1, Math.round(meters))} m`;
}

