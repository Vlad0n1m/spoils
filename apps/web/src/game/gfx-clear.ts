/**
 * `g.clear()` for Graphics redrawn every frame (docs/perf/2026-10-21-lag.md). In Pixi 8 any change to a Graphics
 * context — a clear of an already empty one included — makes its render group rebuild the whole draw list next frame.
 * The per-frame overlays (event rings, objective marks, boss tells, the sound ring, the minimap's event marks) are
 * empty most of the raid: clearing only what holds something keeps those frames free of the rebuild.
 */
export interface Clearable {
  readonly context: { readonly instructions: { readonly length: number } };
  clear(): unknown;
}

/** Clears `g` when it has something drawn; returns it for chaining like Graphics.clear(). */
export function clearDrawn<T extends Clearable>(g: T): T {
  if (g.context.instructions.length > 0) g.clear();
  return g;
}
