import type { CSSProperties } from "react";
import { cosmeticDef, type BannerPattern } from "@extract/shared";

/**
 * How a kill-feed banner (CR cosmetic, HW §10.11, CosmeticDef.pattern / hex / hex2) is drawn behind a name: CSS only,
 * no art, so the lobby preview and the raid's kill feed (WP-14) draw the same strip. Unknown ids → null.
 */
export function bannerStyle(id: string | null | undefined): CSSProperties | null {
  const d = id ? cosmeticDef(id) : null;
  if (!d || d.kind !== "banner" || !d.hex) return null;
  return patternStyle(d.pattern, d.hex, d.hex2 ?? "#000000");
}

/**
 * The CSS of a two-colour pattern (economy.ts BannerPattern): the kill-feed banners and the guild designs' flags
 * and banners (WP-12, B-7) draw the same strips. No pattern → the first colour.
 */
export function patternStyle(pattern: BannerPattern | null | undefined, a: string, b: string): CSSProperties {
  switch (pattern) {
    case "hazard":
      return { background: `repeating-linear-gradient(-45deg, ${a} 0 10px, ${b} 10px 20px)` };
    case "chevron":
      return {
        background: `linear-gradient(135deg, ${b} 25%, transparent 25%) -8px 0 / 16px 16px, linear-gradient(225deg, ${b} 25%, transparent 25%) -8px 0 / 16px 16px, ${a}`,
      };
    case "split":
      return { background: `linear-gradient(100deg, ${a} 0 55%, ${b} 55% 100%)` };
    case "glow":
      return { background: `radial-gradient(ellipse at center, ${a} 0%, ${b} 75%)`, boxShadow: `0 0 12px ${a}` };
    default:
      return { background: a };
  }
}
