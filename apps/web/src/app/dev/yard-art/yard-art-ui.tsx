"use client";

/**
 * /dev/yard-art — bench for the event yard art at the raid's zoom (dev builds only, page.tsx; ART-finish, plan §5
 * п. 706, 709). The real tile ground (WorldView: baked chunks, the generator's GRAVEL / CONCRETE yard, its roads and
 * fence) with the camera of the raid renderer (renderer.ts: zoom = √(w·h / 1600·900), resolution ≤ 1.5) on a T2–T4
 * yard, the kind's set switched on as WP-10's YardLayer draws it (walls, silo discs), and its art drawn the way the
 * WP-10 hand-off says (docs/HEX_WORLD_PLAN.md WP-10 «От ART-WIRE / ART-finish»): yardArt() then yardDecals(), each
 * sprite added to its layer in the list's order before its texture loads, placed by placeYardSprite once it has one.
 *   - `?kind=` oilfield (default) | waterworks | scrapyard | crash | vault | lab | convoy;
 *   - `?mode=gen`     — the generator's yard and the set's solids alone (no art);
 *   - `?mode=art`     — the art as it ships (the choice): the ground as a soft-edged round decal of YARD_DECAL_PX on
 *                       the kind's point (2 world px a texel), its decals over it, the pumpjack on its silo;
 *   - `?mode=stretch` — oil only, the first hand-off, for comparison: the picture stretched over the whole yard
 *                       inside the fence (~3.9 world px a texel; it covers the fence's foot and the roads at the passes);
 *   - `?mode=sand`    — oil only: `art` over a seamless procedural sand tile (TilingSprite, 1 world px a texel) laid
 *                       over the yard inside the fence (sharp, but it hides the roads into the yard and the fence's foot).
 * `?tile=<key>` (default the first T2), `?at=pump|centre|edge|corner|decal|road` — where the camera looks (`decal`:
 * the first decal; `road`: the first tire-track piece outside the yard). Nothing here talks to a game server.
 *
 * For the art E2E (scripts/e2e-art-wire.mjs) the mount carries data-ready, data-kind, data-sprites (the list's
 * length), data-loaded / data-failed (textures), data-zoom, data-res; `window.__yard` has the list, the camera's
 * focus, the yard rect and probe(world rect) — the region rendered with the art and without it (the yard layers
 * hidden), each as its mean colour, and their mean per-pixel difference (0–255).
 */

import { Suspense, useEffect, useMemo, useRef } from "react";
import { useSearchParams } from "next/navigation";
import { Application, Assets, Container, Graphics, Rectangle, Sprite, Texture, TilingSprite } from "pixi.js";
import { SITE_KINDS, hexLayout, mulberry32, type MapData, type SiteKind } from "@extract/shared";
import { loadTextures } from "@/game/assets";
import { drawWallSet } from "@/game/ground-chunks";
import { buildTileMap } from "@/game/map-worker";
import { WorldView } from "@/game/world";
import { YARD_FENCE_INSET_PX, YARD_GROUND_PX, placeYardSprite, yardArt, yardDecals, type YardSprite } from "@/game/yard-art";

export default function YardArtBench() {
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
const KINDS = SITE_KINDS.filter((k) => k !== "idle");
const ATS = ["pump", "centre", "edge", "corner", "decal", "road"] as const;

interface Probe {
  /** Mean colour of the region with the art and without it. */
  on: [number, number, number];
  off: [number, number, number];
  /** Mean per-pixel difference between the two (0–255, over RGB). */
  diff: number;
}

declare global {
  interface Window {
    __yard?: {
      kind: SiteKind;
      list: YardSprite[];
      focus: { x: number; y: number };
      /** The yard rect (MapData.site.rect; the fence runs YARD_FENCE_INSET_PX inside it). */
      rect: { x: number; y: number; w: number; h: number };
      probe: (r: { x: number; y: number; w: number; h: number }) => Probe;
    };
  }
}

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

/** The set's solids as WP-10's YardLayer draws them (world-events.ts on wp-10-events): walls, silo discs. */
function drawSolids(g: Graphics, map: MapData, kind: SiteKind): void {
  const set = map.site?.sets.find((s) => s.kind === kind);
  if (!set) return;
  drawWallSet(g, set.rects, 0x6b5a44, 0xb9a37f);
  for (const c of set.circles) {
    g.circle(c.x + 5, c.y + 7, c.r).fill({ color: 0x000000, alpha: 0.25 });
    g.circle(c.x, c.y, c.r + 4).fill({ color: 0x1b1712 });
    g.circle(c.x, c.y, c.r).fill({ color: 0x8a8378 });
    g.circle(c.x - c.r * 0.25, c.y - c.r * 0.25, c.r * 0.45).fill({ color: 0xb8b0a2, alpha: 0.7 });
  }
}

function YardBench() {
  const sp = useSearchParams();
  const mode: Mode = MODES.find((m) => m === sp?.get("mode")) ?? "art";
  const kind: SiteKind = KINDS.find((k) => k === sp?.get("kind")) ?? "oilfield";
  const at = ATS.find((m) => m === sp?.get("at")) ?? (kind === "oilfield" ? "pump" : "centre");
  const layout = hexLayout("s1a");
  const tile = layout.byKey.get(sp?.get("tile") ?? "") ?? layout.tiles.find((t) => t.tier === 2)!;
  const map = useMemo<MapData>(() => buildTileMap(tile.mapId), [tile.mapId]);
  const mountRef = useRef<HTMLDivElement>(null);

  const art = useMemo(() => yardArt(map.site, kind), [map, kind]);
  const decals = useMemo(() => yardDecals(map.site, kind), [map, kind]);
  const ground = art.find((a) => a.layer === "ground");
  const prop = art.find((a) => a.layer === "prop");
  const focus = useMemo(() => {
    const r = map.site!.rect;
    const mid = (a: YardSprite) => ({ x: a.x + a.w / 2, y: a.y + a.h / 2 });
    if (at === "edge") return { x: r.x + r.w / 2, y: r.y + 140 };
    if (at === "corner") return { x: r.x + 220, y: r.y + 220 };
    if (at === "decal" && decals[0]) return mid(decals[0]);
    if (at === "road") {
      const f = map.site!.field;
      const out = decals.find((d) => {
        const m = mid(d);
        return m.x < f.x || m.y < f.y || m.x > f.x + f.w || m.y > f.y + f.h;
      });
      if (out) return mid(out);
    }
    if (at === "pump" && prop) return mid(prop);
    return ground ? mid(ground) : { x: r.x + r.w / 2, y: r.y + r.h / 2 };
  }, [map, at, prop, ground, decals]);

  useEffect(() => {
    const mount = mountRef.current;
    if (!mount) return;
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
      // The yard's layers as WP-10's YardLayer stacks them: the ground and its decals over the chunks (under bodies
      // and loot), the set's solids, the props (under players).
      const yardGround = new Container();
      const solids = new Graphics();
      const yardProps = new Container();
      drawSolids(solids, map, kind);
      world.addChild(wv.ground, yardGround, solids, yardProps, wv.canopy);
      app.stage.addChild(world);
      const list = mode === "gen" ? [] : [...art, ...decals];
      let loaded = 0;
      let failed = 0;
      if (mode === "stretch" || mode === "sand") {
        // Oil's first hand-off and the sand underlay, for comparison (the picture by hand, not through the list).
        if (ground) {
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
        }
      }
      // The hand-off's renderer: every sprite added to its layer in the list's order now (draw order = list order,
      // whichever texture arrives first), placed when its texture is in.
      const pending =
        mode === "art"
          ? list.map((a) => {
              const s = new Sprite(Texture.EMPTY);
              (a.layer === "ground" ? yardGround : yardProps).addChild(s);
              return Assets.load<Texture>(a.src).then(
                (t) => {
                  if (disposed || s.destroyed) return;
                  s.texture = t;
                  placeYardSprite(s, a);
                  loaded++;
                },
                () => {
                  failed++;
                },
              );
            })
          : [];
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
      await Promise.all(pending);
      if (disposed) return;
      /** A world rect rendered (world container local space, 0.5 px a world px) with the yard art and without. */
      const probe = (r: { x: number; y: number; w: number; h: number }): Probe => {
        const grab = () => app.renderer.extract.pixels({ target: world, frame: new Rectangle(r.x, r.y, r.w, r.h), resolution: 0.5 });
        const mean = (p: Uint8ClampedArray): [number, number, number] => {
          let a = 0;
          let b = 0;
          let c = 0;
          for (let i = 0; i < p.length; i += 4) {
            a += p[i]!;
            b += p[i + 1]!;
            c += p[i + 2]!;
          }
          const n = Math.max(1, p.length / 4);
          return [Math.round(a / n), Math.round(b / n), Math.round(c / n)];
        };
        const on = grab().pixels;
        yardGround.visible = false;
        yardProps.visible = false;
        const off = grab().pixels;
        yardGround.visible = true;
        yardProps.visible = true;
        let d = 0;
        const n = Math.min(on.length, off.length);
        for (let i = 0; i < n; i += 4) d += Math.abs(on[i]! - off[i]!) + Math.abs(on[i + 1]! - off[i + 1]!) + Math.abs(on[i + 2]! - off[i + 2]!);
        return { on: mean(on), off: mean(off), diff: +(d / Math.max(1, (n / 4) * 3)).toFixed(2) };
      };
      window.__yard = { kind, list, focus, rect: map.site!.rect, probe };
      mount.dataset.zoom = zoom().toFixed(3);
      mount.dataset.res = String(app.renderer.resolution);
      mount.dataset.sprites = String(list.length);
      mount.dataset.loaded = String(loaded);
      mount.dataset.failed = String(failed);
      mount.dataset.ready = "1";
    })();
    return () => {
      disposed = true;
      wv?.destroy?.();
      delete window.__yard;
      try {
        app.destroy(true, { children: true });
      } catch {
        /* never initialised */
      }
    };
  }, [map, mode, kind, focus, art, decals, ground]);

  const perTexel = ground ? (mode === "stretch" ? map.site!.rect.w - 2 * YARD_FENCE_INSET_PX : ground.w) / YARD_GROUND_PX : 0;
  return (
    <div className="fixed inset-0 overflow-hidden bg-[#0b0f0a]" data-mode={mode}>
      <div ref={mountRef} className="absolute inset-0" data-bench-canvas data-kind={kind} />
      <p className="pointer-events-none absolute left-2 top-2 rounded bg-black/70 px-2 py-1 font-mono text-xs text-white">
        {tile.key} T{tile.tier} · {kind} · {mode} · {at}
        {mode === "gen" ? "" : ` · ${perTexel.toFixed(2)} world px / texel · ${decals.length} decals`}
      </p>
    </div>
  );
}
