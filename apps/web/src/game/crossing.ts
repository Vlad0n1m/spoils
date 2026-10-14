/**
 * The next room's drop-in card reads `CROSSING` instead of `DEPLOYING` (docs/HEX_WORLD.md §12.3): the
 * battle session marks a hop right before it switches rooms; the intro system of the new room takes the
 * mark once. A tiny module without Pixi so the lobby bundle can import it.
 */
let crossing = false;

/** A hop is about to show the next room. */
export function markCrossing(): void {
  crossing = true;
}

/** Was the room just entered through a gate? Clears the mark. */
export function takeCrossing(): boolean {
  const c = crossing;
  crossing = false;
  return c;
}
