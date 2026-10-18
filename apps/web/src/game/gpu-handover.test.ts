/**
 * The hop's handover of the Pixi Application (game/gpu-handover.ts): the shared particle shader survives the room's
 * textures. Real Pixi classes, no WebGL (a Shader and its BindGroups are plain objects; the pipes' own default shaders
 * build a GL program, so a shader of the same layout stands in for them).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BigPool, BufferImageSource, Shader, Texture } from "pixi.js";
import { detachSharedGpu } from "./gpu-handover";

/** A shader with a texture slot, as the particle and mesh pipes' default shaders have (no GPU program: none in node). */
const sharedShader = () => new Shader({ resources: { uTexture: Texture.EMPTY.source } } as unknown as ConstructorParameters<typeof Shader>[0]);
const sourceOf = () => new BufferImageSource({ resource: new Uint8Array(4 * 4 * 4), width: 4, height: 4 });

test("Pixi v8: destroying the last texture a shared shader drew destroys its bind group (the frozen frame after a hop)", () => {
  const shader = sharedShader();
  const src = sourceOf();
  shader.resources.uTexture = src;
  src.destroy();
  assert.throws(() => {
    shader.resources.uTexture = sourceOf();
  }, TypeError);
});

test("detachSharedGpu: the particle and mesh default shaders let go of the room's texture, the pool is emptied", () => {
  const particle = sharedShader();
  const mesh = sharedShader();
  const src = sourceOf();
  particle.resources.uTexture = src;
  mesh.resources.uTexture = src;
  class Pooled {
    destroyed = false;
    destroy() {
      this.destroyed = true;
    }
  }
  const pooled = BigPool.get(Pooled);
  BigPool.return(pooled);
  detachSharedGpu({ renderPipes: { particle: { defaultShader: particle }, mesh: { _adaptor: { _shader: mesh } } } });
  assert.equal(particle.resources.uTexture, Texture.EMPTY.source);
  assert.equal(mesh.resources.uTexture, Texture.EMPTY.source);
  assert.equal(pooled.destroyed, true, "BigPool cleared");
  // The room's texture goes: the shared shaders draw the next room's.
  src.destroy();
  const next = sourceOf();
  particle.resources.uTexture = next;
  mesh.resources.uTexture = next;
  assert.equal(particle.resources.uTexture, next);
  // A renderer without those pipes (an older or a canvas one) is left alone.
  detachSharedGpu({ renderPipes: {} });
  detachSharedGpu(null);
});
