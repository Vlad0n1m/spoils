import type { CSSProperties } from "react";
import clsx from "clsx";
import type { BannerPattern, EmblemGlyph, FrameStyle } from "@extract/shared";
import { patternStyle } from "@/lib/lobby/banner-style";
import type { GuildLookDto } from "@/lib/guild/types";

/**
 * What a guild wears (WP-12, GS §4.6 B-7; lib/guild/cosmetics.ts guildLooks), drawn with CSS and inline SVG — no
 * art: the tag chip in the guild's tag colour and frame, the emblem glyph, the flag and banner strips (the
 * kill-feed banner patterns, lib/lobby/banner-style.ts). Used by the guild page (/g/<TAG>), the guild tab and the
 * Join list; the tag chip also by the season boards (WP-15: guild board, Daily standings, the players' Season board).
 * No hooks: server and client components both render it.
 */

const LIME = "#ccff00";

/** Black or white text on a background colour (by its luminance). */
function inkOn(hex: string): string {
  const n = /^#[0-9a-f]{6}$/i.test(hex) ? parseInt(hex.slice(1), 16) : 0xccff00;
  const lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return lum > 0.55 ? "#000000" : "#ffffff";
}

/** The chip's border for a tag frame (FrameStyle; CSS only). */
function frameCss(frame: { hex: string; style: FrameStyle } | null): CSSProperties {
  if (!frame) return {};
  switch (frame.style) {
    case "double":
      return { borderStyle: "double", borderWidth: 4, borderColor: frame.hex };
    case "rivets":
      return { borderStyle: "dotted", borderColor: frame.hex };
    case "stitch":
    case "rope":
      return { borderStyle: "dashed", borderColor: frame.hex };
    case "glow":
      return { borderColor: frame.hex, boxShadow: `0 0 10px ${frame.hex}` };
    default:
      return { borderColor: frame.hex };
  }
}

/**
 * The guild tag chip: "[ABC]" in the guild's tag colour (lime by default) and frame. Only the tag's part of the look
 * is read, so the season boards pass their slim `{ tagColor, tagFrame }` (BoardLookDto, WP-15).
 */
export function GuildTag({ tag, look, className }: { tag: string; look?: Pick<GuildLookDto, "tagColor" | "tagFrame"> | null; className?: string }) {
  const bg = look?.tagColor ?? LIME;
  return (
    <span
      className={clsx("font-body shrink-0 rounded-lg border-2 border-black px-1.5 font-black tracking-wider", className)}
      style={{ background: bg, color: inkOn(bg), ...frameCss(look?.tagFrame ?? null) }}
    >
      [{tag}]
    </span>
  );
}

const GLYPH: Readonly<Record<EmblemGlyph, string>> = {
  skull:
    "M12 2a8 8 0 0 0-8 8c0 2.8 1.4 4.6 3 5.6V19a1 1 0 0 0 1 1h1v-2h2v2h2v-2h2v2h1a1 1 0 0 0 1-1v-3.4c1.6-1 3-2.8 3-5.6a8 8 0 0 0-8-8Zm-3 9.6a1.8 1.8 0 1 1 0-3.6 1.8 1.8 0 0 1 0 3.6Zm6 0a1.8 1.8 0 1 1 0-3.6 1.8 1.8 0 0 1 0 3.6Z",
  crosshair: "M11 2h2v4.1A6 6 0 0 1 17.9 11H22v2h-4.1A6 6 0 0 1 13 17.9V22h-2v-4.1A6 6 0 0 1 6.1 13H2v-2h4.1A6 6 0 0 1 11 6.1V2Zm1 6a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2Z",
  bolt: "M13 2 4 14h7l-1 8 9-12h-7l1-8Z",
  crown: "M3 7l4.5 4L12 4l4.5 7L21 7l-2 11H5L3 7Z",
};

/** The emblem: its glyph in its colour on a dark disc. */
export function GuildEmblem({ emblem, size = 28, className }: { emblem: { hex: string; glyph: EmblemGlyph } | null; size?: number; className?: string }) {
  if (!emblem) return null;
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} role="img" aria-label="Guild emblem" className={clsx("shrink-0 rounded-full border-2 border-black bg-[#1d2333] p-0.5", className)}>
      <path d={GLYPH[emblem.glyph]} fill={emblem.hex} fillRule="evenodd" />
    </svg>
  );
}

/** A flag or a banner: its two-colour pattern as a strip. */
export function GuildStrip({ strip, className, label }: { strip: { hex: string; hex2: string; pattern: BannerPattern } | null; className?: string; label: string }) {
  if (!strip) return null;
  return <span role="img" aria-label={label} className={clsx("block rounded-md border-2 border-black", className)} style={patternStyle(strip.pattern, strip.hex, strip.hex2)} />;
}
