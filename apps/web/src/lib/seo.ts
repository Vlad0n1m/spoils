import { MATCH, WORLD } from "@extract/shared";
import { BRAND } from "./brand";
import { IDOS_BUILD } from "./edition";
import { SITE_URL } from "./site-url";

/**
 * Search copy in one place: the landing's <title> and description, the FAQ (visible on the landing
 * and sent as FAQPage JSON-LD) and the VideoGame JSON-LD. Keep the words people search for
 * ("PvP extraction shooter", "browser", "free") in the title and the first lines.
 */
export const SEO_TITLE = `${BRAND.name} — Free PvP Extraction Shooter in Your Browser`;

export const SEO_DESCRIPTION = `${BRAND.name} is a free top-down PvP extraction shooter. Drop into a live map with real players, loot chests for guns and armor, and extract to keep your gear. Play in the browser or on Android.`;

export const SEO_KEYWORDS = [
  "extraction shooter",
  "pvp extraction shooter",
  "browser extraction shooter",
  "top-down shooter",
  "free browser game",
  "multiplayer browser shooter",
  "io game",
  "looter shooter",
  "Solana game",
  BRAND.name,
];

/**
 * Only the main build is indexed: the iDos edition (idos.spoils.gg) is the same game, so it stays out
 * of search to keep one canonical site.
 */
export const INDEXABLE = !IDOS_BUILD;

const CYCLE_MIN = Math.round(WORLD.CYCLE_MS / 60_000);
const ARM_MIN = Math.round(WORLD.EXTRACT_ARM_MS / 60_000);

export const FAQ: { q: string; a: string }[] = [
  {
    q: `What is ${BRAND.name}?`,
    a: `${BRAND.name} is a top-down PvP extraction shooter. You drop into ${BRAND.mapName}, a live map shared with other players, loot chests for weapons, armor and meds, and reach an extraction point to keep everything you carry. Die on the way and you lose the gear you brought.`,
  },
  {
    q: `Is ${BRAND.name} free to play?`,
    a: `Yes. ${BRAND.name} is free to play in the browser. No download, no wallet and no payment are needed to start a raid.`,
  },
  {
    q: "Can I play on my phone?",
    a: `Yes. ${BRAND.name} runs in the mobile browser with touch controls, and there is an Android app (APK) for phones and the Solana Seeker.`,
  },
  {
    q: "How does a raid work?",
    a: `The map is always live and wipes every ${CYCLE_MIN} minutes. Drop in at any time with basic gear, fight or sneak past other raiders, and once extracts open (${ARM_MIN} min after you drop in) hold an extraction point for ${MATCH.EXTRACT_CHANNEL_MS / 1000} seconds to get out with your loot.`,
  },
  {
    q: "Are there bots?",
    a: "No player-like bots: every raider you meet is a real player. The map only has guards and NPCs that protect loot.",
  },
  {
    q: "Do I need crypto to play?",
    a: `No. Items can optionally live on Solana, but you can play, loot and level up without a wallet.`,
  },
];

function abs(path: string): string | undefined {
  return SITE_URL ? new URL(path, SITE_URL).toString() : undefined;
}

/** JSON-LD for the landing: the site, the game and the FAQ. */
export function landingJsonLd(): object[] {
  const url = abs("/");
  const image = abs("/og.jpg");
  return [
    {
      "@context": "https://schema.org",
      "@type": "WebSite",
      name: BRAND.name,
      ...(url ? { url } : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "VideoGame",
      name: BRAND.name,
      description: SEO_DESCRIPTION,
      ...(url ? { url } : {}),
      ...(image ? { image } : {}),
      genre: ["Extraction shooter", "Top-down shooter", "Action", "Multiplayer"],
      gamePlatform: ["Web browser", "Android"],
      applicationCategory: "Game",
      operatingSystem: "Any (web browser), Android",
      playMode: "MultiPlayer",
      numberOfPlayers: { "@type": "QuantitativeValue", minValue: 1 },
      offers: { "@type": "Offer", price: "0", priceCurrency: "USD", availability: "https://schema.org/InStock" },
      ...(abs("/play") ? { potentialAction: { "@type": "PlayAction", target: abs("/play") } } : {}),
    },
    {
      "@context": "https://schema.org",
      "@type": "FAQPage",
      mainEntity: FAQ.map((f) => ({ "@type": "Question", name: f.q, acceptedAnswer: { "@type": "Answer", text: f.a } })),
    },
  ];
}
