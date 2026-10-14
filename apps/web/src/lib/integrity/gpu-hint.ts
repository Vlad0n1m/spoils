/**
 * The GPU renderer of the device mark (GS §8.2 dev_h: «UA + рендерер GPU + …»), read from the game's OWN
 * WebGL context once it exists (game/renderer.ts after Pixi's init) and kept in local storage for the
 * daily device mark (device-hint.ts). Never a WebGL context of its own: a second context is a known crash
 * risk in the iOS iframe (HEX_WORLD_PLAN §4). Until the first raid of a browser the mark goes without it
 * (the hash changes once, the day the renderer becomes known). Every failure is silent.
 */

export const GPU_KEY = "spoils_gpu";
const MAX_CHARS = 120;

interface GlLike {
  getExtension(name: string): { UNMASKED_RENDERER_WEBGL: number } | null;
  getParameter(p: number): unknown;
  RENDERER: number;
}

/** The renderer string of a WebGL context (unmasked when the browser allows it), or "". */
export function rendererOf(gl: GlLike | null | undefined): string {
  if (!gl || typeof gl.getParameter !== "function") return "";
  try {
    const ext = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_debug_renderer_info") : null;
    const v = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
    return typeof v === "string" ? v.replace(/[\u0000-\u001f]/g, "").trim().slice(0, MAX_CHARS) : "";
  } catch {
    return "";
  }
}

/** game/renderer.ts, right after the Pixi app is up: remembers its context's renderer (one line there). */
export function rememberGpu(renderer: unknown): void {
  try {
    const v = rendererOf((renderer as { gl?: GlLike } | null)?.gl);
    if (v && typeof window !== "undefined" && window.localStorage.getItem(GPU_KEY) !== v) window.localStorage.setItem(GPU_KEY, v);
  } catch {
    // Storage blocked: the mark goes without it.
  }
}

/** The remembered renderer ("" when none yet). */
export function rememberedGpu(s: Pick<Storage, "getItem">): string {
  try {
    return (s.getItem(GPU_KEY) ?? "").slice(0, MAX_CHARS);
  } catch {
    return "";
  }
}
