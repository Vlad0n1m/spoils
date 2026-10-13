/**
 * Vlad 13.10: a guest who finished the first-raid quest chain (extracted on it) is asked to make an
 * account in the LOBBY once back from the raid (components/menu/guest-save-sheet.tsx), not over the
 * result card. The raid screen marks it here (this device, localStorage); the lobby takes it once.
 * The new account, or a sign-in, takes over the guest's last extraction.
 */

const KEY = "spoils:guest-save-due";

/** The raid screen: this guest extracted on the chain with `kept` items for the stash. */
export function markGuestSaveDue(kept: number): void {
  try {
    localStorage.setItem(KEY, String(Math.max(0, Math.floor(kept))));
  } catch {
    /* storage blocked: no prompt, the result card's register call stays */
  }
}

/** The lobby: the kept count of a due prompt (cleared), or null. */
export function takeGuestSaveDue(): number | null {
  try {
    const v = localStorage.getItem(KEY);
    if (v === null) return null;
    localStorage.removeItem(KEY);
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return null;
  }
}
