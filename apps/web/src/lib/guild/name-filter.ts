/**
 * Profanity filter for player-chosen public text: guild names and tags (refused) and guild chat
 * (masked word by word). The project had no nickname filter before guilds (docs/GUILDS.md asks for
 * "the nickname filter"), so this one is shared and can back nicknames later. A blocklist of roots
 * matched on a normalised form (lower case, leetspeak digits mapped, separators inside a word dropped), so "F.u_c.k"
 * and "fvck" style dodges are caught; roots are chosen to avoid common innocent words.
 */

const ROOTS = [
  // English
  "fuck", "fuk", "fvck", "phuck", "shit", "cunt", "nigger", "nigga", "faggot", "bitch", "whore", "slut",
  "rapist", "porn", "pussy", "asshole", "retard", "kike", "chink", "wanker", "dildo", "cocksuck",
  "motherf", "jizz", "hitler", "nazi", "heilh", "kkk",
  // Russian (latin transliteration)
  "pizd", "blyat", "blyad", "yebat", "yeban", "mudak", "pidor", "pidar", "zalup", "gandon", "huesos", "nahui", "nahuy",
  // Russian (cyrillic; "бля" / "ебат" alone would hit "корабля" / "дебаты")
  "хуй", "хуе", "хуя", "пизд", "блят", "бляд", "ебан", "ёбан", "мудак", "пидор", "пидар", "залуп", "гандон", "сука", "шлюх",
] as const;

/** Short tags that are offensive on their own (a root list would be too loose at 2–4 chars). */
const BAD_TAGS = new Set(["FUK", "FUCK", "FCK", "SHIT", "CUM", "KKK", "NIG", "NIGA", "FAG", "FAGS", "SS", "NAZI", "SEX", "XXX", "ASS", "HUI", "HUY", "XUY", "XYU", "PIZD", "SUKA", "BLYA", "CUNT", "TWAT", "RAPE", "PORN", "WTF", "DICK", "COCK", "TITS"]);

const LEET: Readonly<Record<string, string>> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "@": "a", $: "s", "!": "i", "|": "i" };

/** Lower case, leetspeak mapped, everything but letters dropped. */
export function normalizeForFilter(s: string): string {
  let out = "";
  for (const ch of s.toLowerCase()) {
    const m = LEET[ch] ?? ch;
    if (/\p{L}/u.test(m)) out += m;
  }
  return out;
}

/**
 * A word of the text holds a blocked root (inside a word, separators like "." or "_" are ignored;
 * words are checked one by one so "Mass Hit" is not "masshit").
 */
export function hasProfanity(s: string): boolean {
  return s.split(/\s+/u).some((w) => {
    const n = normalizeForFilter(w);
    return n.length > 0 && ROOTS.some((r) => n.includes(r));
  });
}

/** A guild tag (already upper case) that may not be used. */
export function badTag(tag: string): boolean {
  return BAD_TAGS.has(tag.toUpperCase()) || hasProfanity(tag);
}

/** Chat: every word holding a blocked root becomes asterisks; the rest is kept as typed. */
export function maskProfanity(text: string): string {
  return text.replace(/\S+/gu, (w) => (hasProfanity(w) ? "*".repeat(Math.min(8, Math.max(3, w.length))) : w));
}
