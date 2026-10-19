"""Hex world art -> game sprites (ART-WIRE, docs/HEX_WORLD_PLAN.md; sources: art/hex/MANIFEST.md).

    uv run --with pillow --with numpy --with scipy scripts/hex-art-wire.py [--only name ...] [--preview out.png]

Every raw picture is 1024 px on pure black (the image model has no transparent mode). Three treatments:

* key  - icons, items, bases, props. Black is the background AND the art's outline, so a plain chroma key
         (scripts/key-bg.py) eats the outline. Here the alpha is the non-black core grown by RING px (the
         outline comes back as a dark rim), small enclosed holes filled, edge softened by a Gaussian; then the
         sprite is trimmed and fit into a square (or kept at its aspect for in-raid props).
* face - world map hex plates. The art is a 3/4 tile with a top face and a dirt side; the top face is
         warped row by row into a regular flat-top hexagon of the plate's box (2 : sqrt 3) and the rest is
         clamped to the edge colour, so an SVG pattern in objectBoundingBox units fills each map hex exactly
         (hex-map.tsx) with no black corners.
* crop - the oil yard ground: the sand inside the drawn fence (the generator places its own fence with its
         own passes, map/hex/site.ts, so the drawn one is cut away), as a round decal: the alpha falls off
         over the outer FADE of its radius (corners transparent), so the raid draws it at the yard's centre over
         the generator's own yard, roads and fence (plan §5 п. 706, ART-finish: the picture is not stretched
         over the whole yard).
* ground - a yard ground drawn edge to edge without a fence (water, scrap, crash, vault, lab, convoy): the
         whole frame as the same round decal.
* strip - a decal laid end to end along a line (the convoy's tire tracks along convoyPath): the band of the
         picture that holds the tracks, cut at the width where its two ends match best (the tread repeats, so
         the piece wraps) with a short cross-fade over the cut, fitted to size x size/2 and faded out across its
         width (alpha 1 over the tracks, smoothstep to 0 at the long edges).

Outputs go to apps/web/public/sprites (items: PNG at /sprites/<icon>.png, the path the inventory and the
raid's IconCache read) and apps/web/public/sprites/{hex,guild} (WebP). The table is ASSETS below; the
mapping the game reads is apps/web/src/lib/hex-art.ts (lobby) and apps/web/src/game/yard-art.ts (raid).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "art/hex/raw"
GUILD_RAW = ROOT / "art/raw/guild"
PUB = ROOT / "apps/web/public/sprites"


@dataclass(frozen=True)
class Asset:
    src: Path
    out: Path
    kind: str  # key | face | crop | ground | strip
    size: int
    #: key: keep the trimmed aspect (in-raid props) instead of fitting a square.
    aspect: bool = False
    #: key: enclosed holes up to this share of the picture are filled (the rest stay transparent).
    hole_max: float = 0.004
    quality: int = 82


def A(src: Path, out: str, kind: str, size: int, **kw) -> Asset:
    return Asset(src, PUB / out, kind, size, **kw)


ASSETS: list[Asset] = [
    # World map plates (lobby World panel, raid World tab).
    *[A(RAW / f"hex-t{t}.png", f"hex/hex-t{t}.webp", "face", 320, quality=78) for t in (1, 2, 3, 4)],
    A(RAW / "hex-camp.png", "hex/hex-camp.webp", "face", 320, quality=78),
    # World map event icons (oil = the reference pumpjack icon) and the boss mark.
    A(RAW / "oil-pump-icon.png", "hex/event-oil.webp", "key", 128),
    *[A(RAW / f"event-{k}.png", f"hex/event-{k}.webp", "key", 128) for k in ("water", "convoy", "scrap", "electronics", "gold", "serum", "boss")],
    # Items (/sprites/<icon>.png): resources res_<key> (WP-10 adds the defs), the evac flare, the tier keys.
    A(RAW / "res-oil-barrel.png", "res_oil.png", "key", 128),
    A(RAW / "res-water.png", "res_water.png", "key", 128),
    A(RAW / "res-supply.png", "res_provisions.png", "key", 128),
    A(RAW / "res-scrap.png", "res_scrap.png", "key", 128),
    A(RAW / "res-electronics.png", "res_electronics.png", "key", 128),
    A(RAW / "res-gold.png", "res_gold.png", "key", 128),
    A(RAW / "res-serum.png", "res_serum.png", "key", 128),
    A(RAW / "item-evac-flare.png", "evac_flare.png", "key", 128),
    *[A(RAW / f"key-t{t}.png", f"key_t{t}.png", "key", 128) for t in (2, 3, 4)],
    # Guild base by level (Base tab) and the two base looks of slot B-7 (L8).
    *[A(RAW / f"base-l{l}.png", f"guild/base-l{l}.webp", "key", 384) for l in (1, 3, 5, 8)],
    A(GUILD_RAW / "base_fortress.png", "guild/base_fortress.webp", "key", 384),
    A(GUILD_RAW / "base_oasis.png", "guild/base_oasis.webp", "key", 384),
    # The event yards but oil (ART-finish, 19.10): the ground decal of each kind (game/yard-art.ts YARD_GROUND) and
    # the decals of HW §6.6 over it (yardDecals: crash debris along the trail and at the terminals, the convoy's
    # tire tracks along its road; the water puddles reuse the map's own sprites/puddle.png). Before the oil yard, so
    # the rows WP-10 adds after the pumpjack (its event objects) merge without a conflict.
    *[A(RAW / f"yard-{k}.png", f"hex/yard-{k}.webp", "ground", 1024, quality=80) for k in ("water", "scrap", "crash", "vault", "lab", "convoy")],
    A(RAW / "decal-crash-debris.png", "hex/decal-crash-debris.webp", "key", 512, aspect=True, hole_max=0.01),
    A(RAW / "decal-tire-tracks.png", "hex/decal-tire-tracks.webp", "strip", 512, quality=80),
    # The oil event yard (raid; the renderer is WP-10's): the ground decal at the yard's centre and the pumpjack.
    A(RAW / "yard-oil.png", "hex/yard-oil.webp", "crop", 1024, quality=80),
    A(RAW / "prop-pumpjack-top.png", "hex/prop-pumpjack-top.webp", "key", 512, aspect=True, hole_max=0.01),
    # Event objects in a raid (WP-10, HW §9.6): the convoy's truck and the vault's drill, seen from above, drawn instead of
    # a body (entities.ts PlayerView, EVENT_OBJECT in shared resource-events.ts). PNG: the raid's IconCache reads
    # /sprites/<name>.png on demand, never in the warm-up.
    A(RAW / "prop-truck-top.png", "evt_truck.png", "key", 384, aspect=True, hole_max=0.01),
    A(RAW / "prop-drill-top.png", "evt_drill.png", "key", 256, aspect=True, hole_max=0.01),
]

CORE = 26  # max channel above this = the art, not the background
RING = 7  # px at 1024: the outline width that comes back around the core
SOFT = 1.4  # Gaussian sigma of the edge, px at 1024
SPECK = 96  # core islands smaller than this (px) are noise


def disk(r: int) -> np.ndarray:
    y, x = np.ogrid[-r : r + 1, -r : r + 1]
    return x * x + y * y <= r * r


def key_black(img: Image.Image, hole_max: float) -> Image.Image:
    rgb = np.asarray(img.convert("RGB"))
    core = rgb.max(axis=2) > CORE
    lab, n = ndimage.label(core)
    if n:
        sizes = ndimage.sum(core, lab, np.arange(1, n + 1))
        keep = np.zeros(n + 1, bool)
        keep[1:] = sizes >= SPECK
        core = keep[lab]
    m = ndimage.binary_dilation(core, structure=disk(RING))
    # Holes: background regions that do not touch the border. Small ones (gaps in a fence, between pipes)
    # are filled with the art's own dark pixels; big ones (under a derrick's beam) stay see-through.
    bg_lab, nb = ndimage.label(~m)
    edge = set(np.unique(np.concatenate([bg_lab[0], bg_lab[-1], bg_lab[:, 0], bg_lab[:, -1]]))) - {0}
    if nb:
        sizes = ndimage.sum(~m, bg_lab, np.arange(1, nb + 1))
        limit = hole_max * m.size
        fill = np.zeros(nb + 1, bool)
        for i in range(1, nb + 1):
            fill[i] = i not in edge and sizes[i - 1] <= limit
        m = m | fill[bg_lab]
    alpha = ndimage.gaussian_filter(m.astype(np.float32), SOFT)
    alpha = np.clip((alpha - 0.5) * 1.6 + 0.5, 0, 1)
    out = np.dstack([rgb, (alpha * 255).astype(np.uint8)])
    return Image.fromarray(out)


def premul_resize(img: Image.Image, size: tuple[int, int]) -> Image.Image:
    return img.convert("RGBa").resize(size, Image.LANCZOS).convert("RGBA")


def fit(img: Image.Image, size: int, aspect: bool) -> Image.Image:
    box = img.getchannel("A").point(lambda a: 255 if a > 6 else 0).getbbox()
    if box:
        img = img.crop(box)
    w, h = img.size
    if aspect:
        s = size / max(w, h)
        return premul_resize(img, (max(1, round(w * s)), max(1, round(h * s))))
    pad = 0.04  # a little air so the soft edge is never cut by the square
    s = size * (1 - 2 * pad) / max(w, h)
    small = premul_resize(img, (max(1, round(w * s)), max(1, round(h * s))))
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(small, ((size - small.width) // 2, (size - small.height) // 2))
    return canvas


def hex_face(img: Image.Image, ow: int, inset: float = 0.045) -> Image.Image:
    """The tile's top face warped into a regular flat-top hexagon filling an ow x ow*sqrt(3)/2 box."""
    rgb = np.asarray(img.convert("RGB")).astype(np.float32)
    h, w, _ = rgb.shape
    m = rgb.max(axis=2) > 40
    any_row = m.any(axis=1)
    xl = np.where(any_row, m.argmax(axis=1), 0)
    xr = np.where(any_row, w - 1 - m[:, ::-1].argmax(axis=1), 0)
    width = np.where(any_row, xr - xl, 0)
    wmax = width.max()
    y_top = int(np.argmax(width > wmax * 0.3))  # the face's far edge (ignore a flag or smoke above it)
    y_c = int(np.argmax(width >= wmax * 0.985))  # the left / right corners
    half_h = y_c - y_top
    oh = round(ow * 3**0.5 / 2)
    out = np.zeros((oh, ow, 3), np.float32)
    jj = (np.arange(oh) + 0.5) / oh  # 0 .. 1 top to bottom
    v = inset + jj * (1 - 2 * inset)
    sy = y_top + v * 2 * half_h
    # The face is symmetric about its corner line: the lower half's spans mirror the upper half's (the
    # silhouette's lower half is widened by the dirt side).
    my = np.clip(np.round(y_c - np.abs(sy - y_c)).astype(int), 0, h - 1)
    cx = (xl[my] + xr[my]) / 2
    hs = (xr[my] - xl[my]) / 2 * (1 - inset)
    hw_t = ow / 4 * (2 - np.abs(2 * jj - 1))  # half-width of a regular hexagon at that row
    xs = (np.arange(ow) + 0.5) - ow / 2
    u = np.clip(xs[None, :] / hw_t[:, None], -1, 1)  # outside the hexagon: the edge colour (clean AA)
    sx = cx[:, None] + u * hs[:, None]
    syy = np.broadcast_to(sy[:, None], sx.shape)
    for c in range(3):
        out[..., c] = ndimage.map_coordinates(rgb[..., c], [syy, sx], order=1, mode="nearest")
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8))


#: The sand inside the drawn fence of art/hex/raw/yard-oil.png (measured on the 1024 px raw: the rails' inner
#: edges are at x 142 / 885 and y 120 / 852, posts and their shadows a few px further in).
YARD_INNER = (152, 130, 876, 834)


#: The decal's soft edge: alpha 1 inside (1 - FADE) of the radius, smoothstep to 0 at the radius.
FADE = 0.3


def round_decal(rgb: Image.Image) -> Image.Image:
    """A square picture as a round decal: alpha 1 inside (1 - FADE) of the radius, smoothstep to 0 at it."""
    size = rgb.size[0]
    c = (size - 1) / 2
    yy, xx = np.mgrid[0:size, 0:size]
    d = np.hypot(xx - c, yy - c) / (size / 2)
    t = np.clip((1 - d) / FADE, 0, 1)
    alpha = (t * t * (3 - 2 * t) * 255).round().astype(np.uint8)
    out = rgb.convert("RGBA")
    out.putalpha(Image.fromarray(alpha))
    return out


def yard_ground(img: Image.Image, size: int) -> Image.Image:
    """The oil yard's ground without its drawn fence, square, as a round decal with a soft edge."""
    return round_decal(img.convert("RGB").crop(YARD_INNER).resize((size, size), Image.LANCZOS))


def ground_decal(img: Image.Image, size: int) -> Image.Image:
    """A yard ground drawn edge to edge with no fence (the queued yards, art/prompts-pending.md): the whole frame."""
    return round_decal(img.convert("RGB").resize((size, size), Image.LANCZOS))


#: strip: the cross-fade over the cut, as a share of the picture's width; the faded share of each long edge.
STRIP_SEAM = 0.06
STRIP_EDGE = 0.3


def tire_strip(img: Image.Image, size: int) -> Image.Image:
    """The tracks' band of a picture of tracks running left to right, as a piece that tiles end to end.

    The band: the rows whose darkness (grooves) stands out from the dirt above and below, grown to a 2 : 1 window
    of the piece's length. The cut: of the widths between 75 % and 94 % of the picture, the one whose column after
    the cut repeats the first column best over the band (the tread repeats with its own period), then a smoothstep
    cross-fade over STRIP_SEAM of the picture's width hides what is left. Alpha: 1 over the middle, smoothstep to 0
    over STRIP_EDGE of the height at each long edge (the decal fades into the road it lies on).
    """
    rgb = np.asarray(img.convert("RGB")).astype(np.float32)
    h, w, _ = rgb.shape
    lum = rgb.mean(axis=2)
    # Grooves: a row's darkness against the picture's median dirt, smoothed over a few rows.
    dark = np.clip(np.median(lum) - lum, 0, None).mean(axis=1)
    dark = ndimage.uniform_filter1d(dark, 15)
    rows = np.where(dark > dark.max() * 0.35)[0]
    top, bot = int(rows.min()), int(rows.max())
    mid = (top + bot) // 2
    # The cut: column cw repeats column 0 best (the tread's period), so [0, cw) wraps; leave room for the fade.
    band = rgb[top : bot + 1]
    n = int(w * STRIP_SEAM)
    lo, hi = int(w * 0.75), w - n
    errs = [np.abs(band[:, 0] - band[:, c]).mean() for c in range(lo, hi)]
    cw = lo + int(np.argmin(errs))
    # What is left of the mismatch: the piece's first n columns fade from the columns after the cut (which follow
    # its last column without a break) to its own, so the wrap from column cw - 1 to 0 is continuous.
    t = np.linspace(0, 1, n, dtype=np.float32)
    t = (t * t * (3 - 2 * t))[None, :, None]
    piece = rgb[:, :cw].copy()
    piece[:, :n] = rgb[:, cw : cw + n] * (1 - t) + rgb[:, :n] * t
    # The 2 : 1 window around the tracks, in picture px, then fitted to size x size/2.
    win = cw // 2
    y0 = int(np.clip(mid - win // 2, 0, h - win))
    crop = Image.fromarray(np.clip(piece[y0 : y0 + win], 0, 255).astype(np.uint8)).resize((size, size // 2), Image.LANCZOS)
    hh = size // 2
    # Alpha across the width: 1 over the tracks (with a little dirt), smoothstep to 0 at the long edges.
    yy = (np.arange(hh) + 0.5) / hh
    edge = np.minimum(yy, 1 - yy) / STRIP_EDGE
    a = np.clip(edge, 0, 1)
    a = a * a * (3 - 2 * a)
    alpha = np.repeat((a * 255).round().astype(np.uint8)[:, None], size, axis=1)
    out = crop.convert("RGBA")
    out.putalpha(Image.fromarray(alpha))
    print(f"  strip: tracks rows {top}-{bot}, cut at {cw} of {w} px (seam error {min(errs):.1f}), window {y0}-{y0 + win}")
    return out


def build(a: Asset) -> Image.Image:
    img = Image.open(a.src)
    if a.kind == "face":
        out = hex_face(img, a.size)
    elif a.kind == "crop":
        out = yard_ground(img, a.size)
    elif a.kind == "ground":
        out = ground_decal(img, a.size)
    elif a.kind == "strip":
        out = tire_strip(img, a.size)
    else:
        out = fit(key_black(img, a.hole_max), a.size, a.aspect)
    a.out.parent.mkdir(parents=True, exist_ok=True)
    if a.out.suffix == ".webp":
        out.save(a.out, "WEBP", quality=a.quality, method=6)
    else:
        out.save(a.out, "PNG", optimize=True)
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--only", nargs="*", default=[], help="output names (e.g. hex-t1.webp res_oil.png)")
    ap.add_argument("--preview", default="", help="write a contact sheet of the outputs on a grey ground here")
    args = ap.parse_args()
    todo = [a for a in ASSETS if not args.only or a.out.name in args.only]
    made: list[tuple[Asset, Image.Image]] = []
    for a in todo:
        img = build(a)
        made.append((a, img))
        print(f"{a.out.relative_to(ROOT)}  {img.size[0]}x{img.size[1]}  {a.out.stat().st_size // 1024} KB")
    if args.preview:
        cell = 160
        cols = 8
        rows = (len(made) + cols - 1) // cols
        sheet = Image.new("RGBA", (cols * cell, rows * cell), (74, 86, 104, 255))
        for i, (_, im) in enumerate(made):
            t = im.convert("RGBA")
            t.thumbnail((cell - 8, cell - 8), Image.LANCZOS)
            x, y = (i % cols) * cell, (i // cols) * cell
            sheet.alpha_composite(t, (x + (cell - t.width) // 2, y + (cell - t.height) // 2))
        sheet.save(args.preview)


if __name__ == "__main__":
    main()
