/**
 * Guild designs and the workshop's fee (WP-12, docs/GUILD_SEASON_RULES.md §4.6, B-7): the catalog of what a
 * guild wears in the cosmetic slots its base level opens (guild-base.ts BASE.SLOT_UNLOCK) — a tag colour, an
 * emblem, a flag, an extract animation, a tag frame, a banner, a base look. Data only, like store.ts: every
 * design is a store position for SPOILS (a payment intent split 50/50 owner / season pool), bought by the
 * leader or an officer and owned by the guild; the prices are Vlad's (B-7 «цены — Влада»), so a design without
 * one (`usdCents: null`) is shown and not sold, and a design whose art is not drawn yet (`art: false`; none since
 * ART-WIRE placed the base looks) is "Coming soon". Looks only: no power, no points (GS §4.1).
 *
 * Every look is CSS / inline SVG (no art) except the base looks: colours (`hex`, `hex2`), the kill-feed banner
 * patterns (economy.ts BannerPattern) for flags and banners, the badge-frame styles (FrameStyle) for tag
 * frames, a glyph for emblems. The web draws them on the guild page (/g/<TAG>), in the guild tab and the Join
 * list; the raid draws the extract animation and the tag colour with the hex-world client (WP-9).
 */
import type { BannerPattern, FrameStyle } from "./economy.js";
import type { GuildSlot } from "./guild-base.js";

/** An emblem's glyph (the web's GuildEmblem draws each as inline SVG). */
export type EmblemGlyph = "skull" | "crosshair" | "bolt" | "crown";

export interface GuildDesign {
  /** Stable id ([a-z0-9_], part of the payment's order): never rename a sold one. */
  id: string;
  slot: GuildSlot;
  name: string;
  /** Main colour (the tag, the frame, the glyph, a pattern's first colour). */
  hex: string;
  /** A pattern's second colour (flag, banner). */
  hex2?: string;
  /** Flag and banner pattern. */
  pattern?: BannerPattern;
  /** Tag frame style. */
  style?: FrameStyle;
  /** Emblem glyph. */
  glyph?: EmblemGlyph;
  /** Price in US cents (converted to SPOILS at the guarded live rate when bought) — Vlad's; null = not priced: not sold. */
  usdCents: number | null;
  /** false = needs art that is not drawn yet: shown as "Coming soon", never sold. */
  art?: false;
  /** A base look's picture under apps/web/public (the Base tab draws it once `art` is no longer false). */
  icon?: string;
}

/** The catalog, by slot in level order. Prices: Vlad's (none set yet). */
export const GUILD_DESIGNS: readonly GuildDesign[] = [
  // Tag colour (L2)
  { id: "gd_tag_ember", slot: "tag_color", name: "Ember", hex: "#ff7a50", usdCents: null },
  { id: "gd_tag_sky", slot: "tag_color", name: "Sky", hex: "#4cc9ff", usdCents: null },
  { id: "gd_tag_violet", slot: "tag_color", name: "Violet", hex: "#b07bff", usdCents: null },
  { id: "gd_tag_gold", slot: "tag_color", name: "Gold", hex: "#ffc93c", usdCents: null },
  // Emblem (L3)
  { id: "gd_emb_skull", slot: "emblem", name: "Skull", hex: "#f5f5f4", glyph: "skull", usdCents: null },
  { id: "gd_emb_crosshair", slot: "emblem", name: "Crosshair", hex: "#ff4d6d", glyph: "crosshair", usdCents: null },
  { id: "gd_emb_bolt", slot: "emblem", name: "Live Wire", hex: "#ccff00", glyph: "bolt", usdCents: null },
  { id: "gd_emb_crown", slot: "emblem", name: "Crown", hex: "#ffc93c", glyph: "crown", usdCents: null },
  // Flag (L4)
  { id: "gd_flag_hazard", slot: "flag", name: "Hazard", hex: "#ffc93c", hex2: "#111111", pattern: "hazard", usdCents: null },
  { id: "gd_flag_rust", slot: "flag", name: "Rust Chevron", hex: "#e07a45", hex2: "#3b1d10", pattern: "chevron", usdCents: null },
  { id: "gd_flag_field", slot: "flag", name: "Field", hex: "#6b8f3e", hex2: "#d9c79a", pattern: "split", usdCents: null },
  // Extract animation (L5): drawn at the extract by the hex-world client (WP-9).
  { id: "gd_ext_flare", slot: "extract_anim", name: "Signal Flare", hex: "#ff4d6d", usdCents: null },
  { id: "gd_ext_smoke", slot: "extract_anim", name: "Green Smoke", hex: "#5cf2c6", usdCents: null },
  // Tag frame (L6)
  { id: "gd_frame_rivets", slot: "tag_frame", name: "Riveted", hex: "#9ca3af", style: "rivets", usdCents: null },
  { id: "gd_frame_gilded", slot: "tag_frame", name: "Gilded", hex: "#ffc93c", style: "double", usdCents: null },
  { id: "gd_frame_glow", slot: "tag_frame", name: "Live Glow", hex: "#ccff00", style: "glow", usdCents: null },
  // Banner (L7)
  { id: "gd_banner_dusk", slot: "banner", name: "Dusk", hex: "#ff4fd8", hex2: "#2b0f45", pattern: "glow", usdCents: null },
  { id: "gd_banner_steel", slot: "banner", name: "Steel Split", hex: "#cbd5e1", hex2: "#1d2333", pattern: "split", usdCents: null },
  // Base look (L8): art/raw/guild/base_*.png keyed and placed by scripts/hex-art-wire.py (ART-WIRE).
  { id: "gd_base_fortress", slot: "base_look", name: "Iron Fortress", hex: "#9ca3af", usdCents: null, icon: "/sprites/guild/base_fortress.webp" },
  { id: "gd_base_oasis", slot: "base_look", name: "Desert Oasis", hex: "#e8d5a3", usdCents: null, icon: "/sprites/guild/base_oasis.webp" },
];

/**
 * The workshop's print fee in US cents (GS §4.6: «плата за печать в SPOILS (50/50)», Vlad's price); null = not
 * set: the workshop shows its skins and costs and prints nothing.
 */
export const GUILD_PRINT_FEE_USD_CENTS: number | null = null;

/** The design by id, or null. */
export function guildDesign(id: unknown): GuildDesign | null {
  return typeof id === "string" ? (GUILD_DESIGNS.find((d) => d.id === id) ?? null) : null;
}

/** The designs of one slot, in catalog order. */
export function slotDesigns(slot: GuildSlot): GuildDesign[] {
  return GUILD_DESIGNS.filter((d) => d.slot === slot);
}

/** On sale: priced by Vlad and drawn. */
export function designOnSale(d: GuildDesign): boolean {
  return d.art !== false && d.usdCents !== null && Number.isInteger(d.usdCents) && d.usdCents > 0;
}

/** Why a design cannot be bought now: "Coming soon" (no art) or "Price not set yet"; null when on sale. */
export function designOffLabel(d: GuildDesign): string | null {
  if (d.art === false) return "Coming soon";
  return designOnSale(d) ? null : "Price not set yet";
}
