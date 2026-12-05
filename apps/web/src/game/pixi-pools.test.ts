/**
 * The hop's Pixi pool hazard (pixi-pools.ts), with Pixi's own classes and no GL: a pooled MaskFilter whose last mask
 * texture is destroyed is dead while it still sits in BigPool; releaseRoomPools() drops it so the next room gets a
 * fresh one. Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/pixi-pools.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BigPool, BindGroup, Texture, TextureSource } from "pixi.js";
import { releaseRoomPools, unbindRoomTextures } from "./pixi-pools";

/**
 * Pixi's AlphaMaskEffect in miniature (no GL program here): pooled in BigPool like AlphaMaskPipe.execute does, its
 * filter's bind group holding the mask texture (MaskFilter `uMaskTexture`) and the uniforms `inverse` writes.
 */
class PooledMask {
  readonly group = new BindGroup({ filterUniforms: new TextureSource({ width: 1, height: 1 }), uMaskTexture: Texture.EMPTY.source });
  set mask(t: TextureSource) {
    this.group.setResource(t, 1);
  }
  /** MaskFilter `set inverse`: a resource read through the bind group. */
  set inverse(v: boolean) {
    void v;
    void this.group.getResource(0);
  }
  destroy(): void {
    this.group.destroy();
  }
}

test("a pooled mask filter dies with the last mask it drew; releaseRoomPools() hands the next room a fresh one", () => {
  const a = BigPool.get(PooledMask);
  // Room A draws a masked ground layer with its mask texture, then the effect goes back to the pool.
  const mask = new TextureSource({ width: 4, height: 4 });
  a.mask = mask;
  a.inverse = true;
  BigPool.return(a);
  // Room A's teardown destroys its masks (GroundBuilder.destroy): the pooled filter's bind group goes with them.
  mask.destroy();
  const dead = BigPool.get(PooledMask);
  assert.equal(dead, a, "the pool hands out the same effect");
  assert.throws(() => {
    dead.inverse = false;
  }, /null/, "the hop's crash: BindGroup.getResource on a destroyed group");
  BigPool.return(dead);
  // The hop clears the pools (switchRoom): room B gets a working filter.
  releaseRoomPools();
  const fresh = BigPool.get(PooledMask);
  assert.notEqual(fresh, a);
  fresh.inverse = true;
  assert.ok(fresh.group.getResource(0));
  BigPool.return(fresh);
  releaseRoomPools();
});

/** A pipe's default shader in miniature: `resources.uTexture` / `uSampler` write into its bind group (Shader's proxy). */
function sharedShader() {
  const group = new BindGroup({ uTexture: Texture.EMPTY.source, uSampler: Texture.EMPTY.source.style });
  return {
    group,
    resources: {
      set uTexture(t: TextureSource) {
        group.setResource(t, 0);
      },
      set uSampler(s: unknown) {
        group.setResource(s as never, 1);
      },
    },
  };
}

test("unbindRoomTextures: the particle and mesh pipes' shared shaders let go of the room's last textures before they die", () => {
  const particle = sharedShader();
  const mesh = sharedShader();
  const renderer = { renderPipes: { particle: { defaultShader: particle }, mesh: { _adaptor: { _shader: mesh } } } };
  // Room A draws its effects' particles and a mesh with its own textures.
  const fx = new TextureSource({ width: 2, height: 2 });
  const rope = new TextureSource({ width: 2, height: 2 });
  particle.resources.uTexture = fx;
  mesh.resources.uTexture = rope;
  mesh.resources.uSampler = rope.style;
  // The hop: unbind first, then A's teardown destroys its textures — the shared bind groups survive.
  unbindRoomTextures(renderer as never);
  fx.destroy();
  rope.destroy();
  assert.ok(particle.group.getResource(0), "the particle shader still has its bind group");
  assert.ok(mesh.group.getResource(1), "the mesh shader still has its bind group");
  // Room B's first particle draw binds its own texture (it threw on a dead group before the fix).
  particle.resources.uTexture = new TextureSource({ width: 2, height: 2 });
});

test("without the unbind the shared bind group dies with the room's texture (the hop's ticker crash)", () => {
  const particle = sharedShader();
  const fx = new TextureSource({ width: 2, height: 2 });
  particle.resources.uTexture = fx;
  fx.destroy();
  assert.throws(() => {
    particle.resources.uTexture = new TextureSource({ width: 2, height: 2 });
  }, /null/);
  // A renderer without those pipes (a test double, another backend) is left alone.
  unbindRoomTextures(null);
  unbindRoomTextures({ renderPipes: {} } as never);
});
