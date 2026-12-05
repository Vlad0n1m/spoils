/**
 * Pixi's renderer-wide state across a hex hop (GameRenderer.switchRoom, HW §12.3).
 *
 * A hop keeps the Application (one WebGL context for the whole raid) and destroys the old room's textures. Pixi binds
 * textures into bind groups, and a bind group destroys itself when a texture it holds is destroyed. Three places
 * outlive a room and keep the binding of the last texture they drew with:
 *   - the alpha-mask filters Pixi pools process-wide (BigPool; MaskFilter `uMaskTexture`) — the ground's masks;
 *   - the particle pipe's default shader (`uTexture`) — the effects' particle layers;
 *   - the mesh pipe's default shader (`uTexture`, `uSampler`).
 * A full `app.destroy(true)` (raid exit) rebuilds or clears them all; a hop does not, so the next room's first masked
 * draw threw "Cannot read properties of null (reading '0')" in BindGroup.getResource (the chunk bake failed), and its
 * first particle draw threw the same in BindGroup.setResource inside the ticker — Pixi stops its ticker after a throw:
 * room B was never drawn (the canvas kept A's last frame), the input loop stopped, F never reached a gate. Found by
 * the WP-8 browser run (scripts/load/hex-live.mts phase-hop-browser).
 */
import { BigPool, Texture, type Renderer } from "pixi.js";

interface BoundShader {
  resources: { uTexture?: unknown; uSampler?: unknown };
}

/** Points a shared shader at Texture.EMPTY: destroying the texture it drew with last no longer touches it. */
function rebindEmpty(shader: BoundShader | null | undefined, sampler: boolean): void {
  if (!shader?.resources) return;
  try {
    shader.resources.uTexture = Texture.EMPTY.source;
    if (sampler) shader.resources.uSampler = Texture.EMPTY.source.style;
  } catch {
    // Already dead (a texture died earlier): nothing to save; the pools below and a fresh renderer handle the rest.
  }
}

/** Before the old room's teardown: the renderer's shared shaders let go of its textures. */
export function unbindRoomTextures(renderer: Pick<Renderer, "renderPipes"> | null | undefined): void {
  const pipes = renderer?.renderPipes as unknown as Record<string, unknown> | undefined;
  if (!pipes) return;
  rebindEmpty((pipes.particle as { defaultShader?: BoundShader | null } | undefined)?.defaultShader, false);
  rebindEmpty((pipes.mesh as { _adaptor?: { _shader?: BoundShader } } | undefined)?._adaptor?._shader, true);
}

/** After the old stage is gone: drops (and destroys) every free item of Pixi's global pools (the mask filters). */
export function releaseRoomPools(): void {
  BigPool.clear();
}
