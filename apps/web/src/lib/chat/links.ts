/**
 * In-app links of a chat line (docs/HEX_WORLD.md §11.3): `spoils.gg/g/<TAG>` and `spoils.gg/season` pass the
 * Global link filter and are drawn as buttons that open the Guild panel in the menu — no page load, which in the
 * iDos iframe would reload the game. Everything else in a line stays text. Client-safe (no filter word lists).
 */
import { panelHref } from "../lobby/panels";

/** An in-app link of a line: its span in the text, the `/play?…` of the panel it opens, its label. */
export interface ChatLink {
  at: number;
  end: number;
  href: string;
  label: string;
}

/** The in-app links (Global's link filter lets them through, filter.ts): a guild page and the season page. */
export const IN_APP_LINK_RE = /\b(?:https?:\/\/)?(?:www\.)?spoils\.gg\/(?:g\/([A-Za-z0-9]{2,4})|season)\b\/?/giu;

/** `spoils.gg/g/<TAG>` → that guild (`/play?guild=<TAG>`), `spoils.gg/season` → Guild · Season. */
export function chatLinks(text: string): ChatLink[] {
  const out: ChatLink[] = [];
  for (const m of text.matchAll(IN_APP_LINK_RE)) {
    const at = m.index ?? 0;
    const tag = m[1]?.toUpperCase();
    out.push({
      at,
      end: at + m[0].length,
      href: tag ? `/play?guild=${tag}` : panelHref({ panel: "guild", tab: "season" }),
      label: tag ? `[${tag}]` : "Season",
    });
  }
  return out;
}
