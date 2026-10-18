"use client";

/**
 * /dev/yard-art — bench for the event yard's ground art at the raid's zoom (dev builds only; ART-finish, plan
 * §5 п. 706). The real tile ground (WorldView: baked chunks, the generator's GRAVEL / CONCRETE yard, its roads and
 * fence) with the camera of the raid renderer (renderer.ts: zoom = √(w·h / 1600·900), resolution ≤ 1.5) on a T2–T4
 * yard, and the oil yard's art drawn the ways WP-10 could draw it:
 *   - `?mode=gen`     — the generator's yard alone (what a raid shows today: no yard renderer yet);
 *   - `?mode=art`     — yardArt() as it is (the choice): the ground as a soft-edged round decal of YARD_DECAL_PX
 *                       on the pump (2 world px a texel) over the generator's yard, the pumpjack on its silo;
 *   - `?mode=stretch` — the first hand-off, for comparison: the same picture stretched over the whole yard inside
 *                       the fence (~3.9 world px a texel; it covers the fence's foot and the roads at the passes);
 *   - `?mode=sand`    — `art` over a seamless procedural sand tile (TilingSprite, 1 world px a texel) laid over the
 *                       yard inside the fence (sharp, but it hides the roads into the yard and the fence's foot).
 * `?tile=<key>` (default the first T2), `?at=pump|edge|corner` — where the camera looks. The picture is a bench only:
 * the yard renderer is WP-10's (game/yard-art.ts TODO(WP-10)); nothing here talks to a game server.
 */

import { Suspense, useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { Application, Assets, Container, Sprite, Texture, TilingSprite } from "pixi.js";
import { hexLayout, mulberry32, type MapData } from "@extract/shared";
import { loadTextures } from "@/game/assets";
import { buildTileMap } from "@/game/map-worker";
import { WorldView } from "@/game/world";
import { YARD_FENCE_INSET_PX, YARD_GROUND_PX, yardArt } from "@/game/yard-art";

export default function YardArtDevPage() {
  if (process.env.NODE_ENV === "production") {
    return <main className="p-8 font-mono text-sm text-white/70">Not available in production builds.</main>;
  }
  return (
    <Suspense fallback={null}>
      <YardBench />
    </Suspense>
  );
}

/** The raid renderer's view (renderer.ts VIEW_W × VIEW_H by area) and its resolution cap (MAX_RESOLUTION). */
const VIEW_W = 1600;
const VIEW_H = 900;
const MAX_RESOLUTION = 1.5;
/** The sand tile of `sand` mode, px (1 world px a texel) and the square of the picture its colour is taken from. */
const SAND_TILE_PX = 256;
const SAND_SAMPLE = { x: 96, y: 520, s: 128 } as const;

const MODES = ["gen", "art", "stretch", "sand"] as const;
type Mode = (typeof MODES)[number];

/**
 * A seamless sand tile in the picture's colours: the mean colour of a stain-free square of it, speckled with grains
 * and a few pebbles (each drawn 9 times shifted by a tile, so nothing breaks at an edge — terrain-tiles.ts gravel).
 */
function sandTile(img: CanvasImageSource): Texture {
  const probe = document.createElement("canvas");
  probe.width = probe.height = SAND_SAMPLE.s;
  const pg = probe.getContext("2d")!;
  pg.drawImage(img, SAND_SAMPLE.x, SAND_SAMPLE.y, SAND_SAMPLE.s, SAND_SAMPLE.s, 0, 0, SAND_SAMPLE.s, SAND_SAMPLE.s);
  const px = pg.getImageData(0, 0, SAND_SAMPLE.s, SAND_SAMPLE.s).data;
  let r = 0;
  let g = 0;
  let b = 0;
  for (let i = 0; i < px.length; i += 4) {
    r += px[i]!;
    g += px[i + 1]!;
    b += px[i + 2]!;
  }
  const n = px.length / 4;
  const [R, G, B] = [r / n, g / n, b / n];
  const S = SAND_TILE_PX;
  const c = document.createElement("canvas");
  c.width = c.height = S;
  const x2 = c.getContext("2d")!;
  x2.fillStyle = `rgb(${R | 0},${G | 0},${B | 0})`;
  x2.fillRect(0, 0, S, S);
  const rng = mulberry32(0x5a4d);
  const shade = (k: number, a: number) => `rgba(${Math.min(255, R * k) | 0},${Math.min(255, G * k) | 0},${Math.min(255, B * k) | 0},${a})`;
  const wrapped = (fn: (dx: number, dy: number) => void) => {
    for (const dx of [-S, 0, S]) for (const dy of [-S, 0, S]) fn(dx, dy);
  };
  for (let i = 0; i < 1400; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const rad = 0.6 + rng() * 1.6;
    const col = rng() < 0.55 ? shade(0.82, 0.45) : shade(1.12, 0.4);
    wrapped((dx, dy) => {
      x2.beginPath();
      x2.arc(x + dx, y + dy, rad, 0, Math.PI * 2);
      x2.fillStyle = col;
      x2.fill();
    });
  }
  for (let i = 0; i < 14; i++) {
    const x = rng() * S;
    const y = rng() * S;
    const rad = 2.5 + rng() * 3;
    const rot = rng() * 3;
    wrapped((dx, dy) => {
      x2.beginPath();
      x2.ellipse(x + dx, y + dy, rad, rad * 0.7, rot, 0, Math.PI * 2);
      x2.fillStyle = shade(1.18, 0.95);
      x2.fill();
      x2.strokeStyle = shade(0.45, 0.7);
      x2.lineWidth = 1.2;
      x2.stroke();
    });
  }
  return Texture.from(c);
}

function YardBench() {
  const sp = useSearchParams();
  const mode: Mode = MODES.find((m) => m === sp?.get("mode")) ?? "art";
  const at = (["pump", "edge", "corner"] as const).find((m) => m === sp?.get("at")) ?? "pump";
  const layout = hexLayout("s1a");
  const tile = layout.byKey.get(sp?.get("tile") ?? "") ?? layout.tiles.find((t) => t.tier === 2)!;
  const map = useMemo<MapData>(() => buildTileMap(tile.mapId), [tile.mapId]);
  const mountRef = useRef<HTMLDivElement>(null);

  const art = useMemo(() => yardArt(map.site, "oilfield"), [map]);
  const ground = art.find((a) => a.layer === "ground");
  const prop = art.find((a) => a.layer === "prop");
  const focus = useMemo(() => {
    const r = map.site!.rect;
    if (at === "edge") return { x: r.x + r.w / 2, y: r.y + 140 };
    if (at === "corner") return { x: r.x + 220, y: r.y + 220 };
    return prop ? { x: prop.x + prop.w / 2, y: prop.y + prop.h / 2 } : { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  }, [map, at, prop]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount || !ground) return;
    let disposed = false;
    const app = new Application();
    let wv: WorldView | null = null;
    void (async () => {
      await app.init({ resizeTo: mount, background: 0x0b0f0a, antialias: true, autoDensity: true, resolution: Math.min(MAX_RESOLUTION, window.devicePixelRatio || 1) });
      if (disposed) return app.destroy(true);
      mount.appendChild(app.canvas);
      const tex = await loadTextures();
      if (disposed) return;
      const world = new Container();
      wv = new WorldView(map, tex, app.renderer);
      // The yard's layers: the ground over the chunks (under bodies and loot), the pumpjack over it (under players).
      const yardGround = new Container();
      const yardProps = new Container();
      world.addChild(wv.ground, yardGround, yardProps, wv.canopy);
      app.stage.addChild(world);
      if (mode !== "gen") {
        const g = await Assets.load<Texture>(ground.src);
        if (disposed) return;
        const r = map.site!.rect;
        const i = YARD_FENCE_INSET_PX;
        const inner = { x: r.x + i, y: r.y + i, w: r.w - 2 * i, h: r.h - 2 * i };
        if (mode === "sand") {
          const sand = new TilingSprite({ texture: sandTile(g.source.resource as CanvasImageSource), width: inner.w, height: inner.h });
          sand.position.set(inner.x, inner.y);
          yardGround.addChild(sand);
        }
        const pic = new Sprite(g);
        const place = mode === "stretch" ? inner : ground;
        pic.position.set(place.x, place.y);
        pic.width = place.w;
        pic.height = place.h;
        yardGround.addChild(pic);
        if (prop) {
          const p = new Sprite(await Assets.load<Texture>(prop.src));
          if (disposed) return;
          p.position.set(prop.x, prop.y);
          p.width = prop.w;
          p.height = prop.h;
          yardProps.addChild(p);
        }
      }
      const zoom = () => Math.sqrt((app.screen.width * app.screen.height) / (VIEW_W * VIEW_H)) || 1;
      const view = () => {
        const z = zoom();
        const halfW = app.screen.width / 2 / z + 400;
        const halfH = app.screen.height / 2 / z + 400;
        return { x0: focus.x - halfW, y0: focus.y - halfH, x1: focus.x + halfW, y1: focus.y + halfH };
      };
      wv.warmup(focus.x, focus.y, app.screen.width / zoom() / 2 + 400, app.screen.height / zoom() / 2 + 400);
      app.ticker.add((t) => {
        const z = zoom();
        world.scale.set(z);
        world.position.set(app.screen.width / 2 - focus.x * z, app.screen.height / 2 - focus.y * z);
        wv?.update(view(), focus, t.deltaMS);
      });
      mount.dataset.zoom = zoom().toFixed(3);
      mount.dataset.res = String(app.renderer.resolution);
      mount.dataset.ready = "1";
    })();
    return () => {
      disposed = true;
      wv?.destroy?.();
      try {
        app.destroy(true, { children: true });
      } catch {
        /* never initialised */
      }
    };
  }, [map, mode, focus, ground, prop]);

  const perTexel = ground ? (mode === "stretch" ? map.site!.rect.w - 2 * YARD_FENCE_INSET_PX : ground.w) / YARD_GROUND_PX : 0;
  return (
    <div className="fixed inset-0 overflow-hidden bg-[#0b0f0a]" data-mode={mode}>
      <div ref={mountRef} className="absolute inset-0" data-bench-canvas />
      <p className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-2 py-1 font-mono text-xs text-white">
        {tile.key} T{tile.tier} · {mode} · {at}
        {mode === "gen" ? "" : ` · ${perTexel.toFixed(2)} world px / texel`}
      </p>
    </div>
  );
}
