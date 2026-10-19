/**
 * Hex hop (HW §12.3, switchRoom keeps the Application): Pixi v8 destroys a BindGroup as soon as one of its textures is
 * destroyed (BindGroup.onResourceChange), and some shaders outlive a room — the particle pipe's default shader and the
 * mesh pipe's default shader keep the last texture they drew, the alpha-mask filters pooled in BigPool keep the last mask
 * texture. The room's textures go with its teardown: before that, the shared shaders are pointed at a texture that never
 * goes and the pool is emptied. Without it the next room's first frame read a destroyed BindGroup — the frame threw on a
 * particle container or a mask and the screen froze after the hop (browser E2E 19.10, scripts/load/hex-live.mts
 * phase-browser). A full app destroy needs none of this (the renderer and GlobalResourceRegistry take everything).
 * Plan §5 п. 569; HW §12.3.
 */
import { BigPool, Texture } from "pixi.js";

type Resources = Record<string, unknown> | null | undefined;

export function detachSharedGpu(renderer: unknown): void {
  const pipes = (renderer as { renderPipes?: Record<string, unknown> } | null)?.renderPipes ?? {};
  const empty = Texture.EMPTY.source;
  const particle = pipes.particle as { defaultShader?: { resources?: Resources } } | undefined;
  if (particle?.defaultShader?.resources) particle.defaultShader.resources.uTexture = empty;
  const mesh = pipes.mesh as { _adaptor?: { _shader?: { resources?: Resources } | null } } | undefined;
  if (mesh?._adaptor?._shader?.resources) mesh._adaptor._shader.resources.uTexture = empty;
  BigPool.clear();
}
