/**
 * Guest nicknames (one-tap guest play, FTUE 11.10): PLAY → "Play as guest" drops in at once, so the
 * server names the guest itself — an adjective, an animal and two digits ("DustyFox42"), at most 16
 * characters of the nickname rule. The guest can change it later from the account menu.
 */

/** The nickname rule of guests (and of registration): 2–16 letters, digits or underscores. */
export const NICKNAME_RE = /^[a-zA-Z0-9_]{2,16}$/;

const ADJECTIVES = [
  "Dusty", "Rusty", "Swift", "Silent", "Lucky", "Grim", "Wild", "Brave", "Sly", "Bold",
  "Quick", "Stray", "Iron", "Red", "Ghost", "Feral", "Lone", "Sharp", "Grey", "Night",
] as const;

const ANIMALS = [
  "Fox", "Crow", "Wolf", "Raven", "Badger", "Hawk", "Viper", "Mole", "Jackal", "Lynx",
  "Otter", "Boar", "Moth", "Rat", "Hound", "Coyote", "Bison", "Heron", "Ferret", "Shrike",
] as const;

function pick<T>(list: readonly T[], rand: () => number): T {
  return list[Math.min(list.length - 1, Math.floor(rand() * list.length))]!;
}

/** A fresh guest nickname ("DustyFox42"); `rand` in [0, 1) (tests pass a fixed one). */
export function generateGuestNickname(rand: () => number = Math.random): string {
  const digits = String(10 + Math.min(89, Math.floor(rand() * 90)));
  return `${pick(ADJECTIVES, rand)}${pick(ANIMALS, rand)}${digits}`;
}
