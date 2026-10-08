import { ALPHA_SKIN, SEEKER_SKIN } from "@extract/shared";

/**
 * Lobby art of the wearable skins (economy.ts kind "skin"): the hero standing in the menu and the
 * picture on reward cards and locker chips. Alpha Veteran: art/lobby.json hero_alpha. Seeker: a
 * recolour of it (scripts/recolor-seeker-skin.py, which also makes the in-raid sprite).
 */
const SKIN_ART: Readonly<Record<string, string>> = {
  [ALPHA_SKIN]: "/lobby/hero_alpha.png",
  [SEEKER_SKIN]: "/lobby/hero_seeker.png",
};

/** The skin's hero art, or null for none / an unknown id. */
export function skinArt(id: string | null | undefined): string | null {
  return id && Object.prototype.hasOwnProperty.call(SKIN_ART, id) ? SKIN_ART[id]! : null;
}
