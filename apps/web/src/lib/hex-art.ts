/**
 * Hex world art in the lobby (ART-WIRE): which picture the world map draws for a tier plate, the Camp, an event
 * and a boss, the tile sheet for a resource, and the Base tab for a base level. Files under
 * apps/web/public/sprites/{hex,guild}/ are made from art/hex/raw (art/hex/MANIFEST.md) by
 * scripts/hex-art-wire.py: plates are the tiles' top faces warped into a regular flat-top hexagon of the box
 * 2 : √3 (an SVG pattern in objectBoundingBox units fills a map hex with one exactly), icons are keyed off
 * their black with the outline kept. Small WebP; the map loads its plates only when a full map is drawn (the
 * World panel, the raid's World tab), never for the lobby card's preview. Item icons are
 * `/sprites/<def icon>.png` (shared item-art.ts); the raid's event yard art is game/yard-art.ts.
 */
import { BASE, RESOURCE_ICON, type ResEventKind, type ResourceKey, type TileTier } from "@extract/shared";
import { SHELL_CLIENT } from "./edition";

/** A tier's plate (a regular hexagon's box, 320 × 277). */
export const HEX_PLATE: Readonly<Record<TileTier, string>> = {
  1: "/sprites/hex/hex-t1.webp",
  2: "/sprites/hex/hex-t2.webp",
  3: "/sprites/hex/hex-t3.webp",
  4: "/sprites/hex/hex-t4.webp",
};

/** A sealed tile: a flat grey face, no plate (HW §12.2) — the map's hex and the tile sheet's thumbnail. A sealed
 *  tier costs no download. */
export const SEALED_HEX = { fill: "#1b1f27", stroke: "#323845" } as const;

/** The Camp's plate in the middle of the map (the lobby, not a tile). */
export const CAMP_PLATE = "/sprites/hex/hex-camp.webp";

/** A resource event's map icon (the oil pump is the style's reference icon, art/hex/STYLE.md). */
export const EVENT_ART: Readonly<Record<ResEventKind, string>> = {
  oil: "/sprites/hex/event-oil.webp",
  water: "/sprites/hex/event-water.webp",
  convoy: "/sprites/hex/event-convoy.webp",
  scrap: "/sprites/hex/event-scrap.webp",
  crash: "/sprites/hex/event-electronics.webp",
  vault: "/sprites/hex/event-gold.webp",
  lab: "/sprites/hex/event-serum.webp",
};

/** A tile's boss on the map. */
export const BOSS_ART = "/sprites/hex/event-boss.webp";

/** The item icon of resource `r` (the tile sheet's event lines, the donate window). */
export function resourceIcon(r: ResourceKey): string {
  return `/sprites/${RESOURCE_ICON[r]}.png`;
}

/**
 * The base by level (GS §4.2): four pictures for eight levels — a tent (Tent, Camp), a stockade (Outpost,
 * Depot), a fort (Fort, Stronghold, Citadel), the bastion (Bastion). `from` is the first level of each.
 */
export const BASE_LEVEL_ART: ReadonlyArray<{ from: number; src: string }> = [
  { from: 1, src: "/sprites/guild/base-l1.webp" },
  { from: 3, src: "/sprites/guild/base-l3.webp" },
  { from: 5, src: "/sprites/guild/base-l5.webp" },
  { from: 8, src: "/sprites/guild/base-l8.webp" },
];

/** The picture of a base at `level` (clamped to 1 … BASE.MAX_LEVEL). */
export function baseLevelArt(level: number): string {
  const l = Math.max(1, Math.min(BASE.MAX_LEVEL, Number.isFinite(level) ? Math.floor(level) : 1));
  let src = BASE_LEVEL_ART[0]!.src;
  for (const a of BASE_LEVEL_ART) if (l >= a.from) src = a.src;
  return src;
}

/**
 * A public file's address when the path reaches the client at run time — an API DTO (`look.baseLook.icon`, built by
 * the server from the shared catalog) — and not from a bundled literal. The iDos shell serves its copy under
 * /v/<build>/ and makes the literals of apps/web/src and @extract/shared relative at build time
 * (deploy/idos-shell/vite.config.ts relativePublicPaths: the catalog's base looks and sprays are covered there), so
 * an absolute `/sprites/…` from the server would miss: in the shell it becomes `./sprites/…` (the live root works
 * with both). On the web it is returned as it is.
 */
export function publicArt(src: string, shell: string = SHELL_CLIENT): string {
  return shell === "idos" && /^\/(sprites|lobby|sfx|landing)\//.test(src) ? `.${src}` : src;
}

/** The Base tab's picture of a sleeping base (no oil, GS §4.3): dimmed and washed out (Tailwind filters). */
export const BASE_ASLEEP_FILTER = "brightness-75 saturate-50";

/**
 * What the Base tab draws: the worn base look (slot B-7, L8) when the guild wears one with its art, else the
 * level's picture; `dim` — the base is asleep (plan §5 п. 704): either picture is drawn with BASE_ASLEEP_FILTER.
 */
export function baseArt(level: number, look: { name: string; icon: string | null } | null, asleep = false): { src: string; look: boolean; dim: boolean } {
  return look?.icon ? { src: publicArt(look.icon), look: true, dim: asleep } : { src: baseLevelArt(level), look: false, dim: asleep };
}
