#!/usr/bin/env python3
"""
Seeker skin art (economy.ts SEEKER_SKIN, README "Seeker Genesis Token perk"): a recolour of the
existing art, so it keeps the hand-made look of the raider. Re-run after the source art changes:

  python3 scripts/recolor-seeker-skin.py

  apps/web/public/sprites/player.png   -> apps/web/public/sprites/player_seeker.png  (in-raid, top-down)
  apps/web/public/lobby/hero_alpha.png -> apps/web/public/lobby/hero_seeker.png      (lobby hero / cards)

The look is the Seeker palette of the Seeker badge (Solana violet #9945ff -> green #19fb9b) on a near-black
body: the grey helmet and sleeves turn dark gunmetal, the bare hands become neon green gloves, the pack goes
deep violet and a green-to-lime visor stripe runs around the front of the helmet. The hero's lime accents
shift to the Seeker green. Black outlines are left alone. Needs Pillow.
"""
import colorsys
import math
import os

from PIL import Image

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "apps", "web", "public")

GREEN = (0x19, 0xFB, 0x9B)
LIME = (0xC6, 0xFF, 0x00)
VIOLET = (0x99, 0x45, 0xFF)


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def ramp(stops, t):
    """Piecewise-linear colour ramp over evenly spaced stops, t in 0..1."""
    t = max(0.0, min(1.0, t))
    n = len(stops) - 1
    i = min(n - 1, int(t * n))
    return lerp(stops[i], stops[i + 1], t * n - i)


GUNMETAL = [(0x0B, 0x0D, 0x14), (0x1E, 0x23, 0x33), (0x46, 0x50, 0x6A), (0x8A, 0x96, 0xB4)]
GLOVE = [(0x03, 0x2A, 0x1C), (0x0C, 0x8F, 0x5F), GREEN, (0xC8, 0xFF, 0xE6)]
PACK = [(0x0E, 0x07, 0x1C), (0x2A, 0x14, 0x52), (0x5B, 0x2E, 0xA8), (0x9A, 0x6E, 0xFF)]


def player_sprite():
    src = Image.open(os.path.join(ROOT, "sprites", "player.png")).convert("RGBA")
    w, h = src.size
    px = src.load()
    out = Image.new("RGBA", src.size)
    op = out.load()
    helmet = set()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                op[x, y] = (0, 0, 0, 0)
                continue
            hh, ss, vv = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            if vv < 0.16:  # outline
                op[x, y] = (r, g, b, a)
                continue
            if ss < 0.18:  # grey helmet and sleeves
                col = ramp(GUNMETAL, (vv - 0.16) / 0.84)
                helmet.add((x, y))
            elif 0.03 < hh < 0.16 and vv > 0.72 and ss > 0.45:  # bare hands
                col = ramp(GLOVE, (vv - 0.55) / 0.45)
            else:  # the brown pack and its straps
                col = ramp(PACK, (vv - 0.16) / 0.7)
            op[x, y] = (*col, a)

    # Visor stripe: an arc around the front (right side) of the helmet, green at the back -> lime at the front.
    cx, cy, rad = _helmet_circle(helmet)
    for (x, y) in helmet:
        d = math.hypot(x - cx, y - cy)
        ang = math.degrees(math.atan2(y - cy, x - cx))
        if abs(ang) < 62 and rad * 0.70 < d < rad * 0.84:
            t = 1 - abs(ang) / 62
            col = lerp(GREEN, LIME, t)
            op[x, y] = (*col, op[x, y][3])
        # a thin centre ridge along the helmet, back to front
        elif abs(y - cy) < 3.2 and -rad * 0.62 < x - cx < rad * 0.62:
            op[x, y] = (*lerp(VIOLET, GREEN, (x - cx + rad * 0.62) / (rad * 1.24)), op[x, y][3])
    out.save(os.path.join(ROOT, "sprites", "player_seeker.png"), optimize=True)


def _helmet_circle(pts):
    """The helmet is the largest grey blob near the centre: fit its bounding circle from the middle rows."""
    xs = [p[0] for p in pts]
    ys = [p[1] for p in pts]
    # The sleeves are grey too; the helmet dominates the middle of the sprite.
    cx = sum(xs) / len(xs)
    cy = sum(ys) / len(ys)
    near = [p for p in pts if math.hypot(p[0] - cx, p[1] - cy) < 90]
    cx = sum(p[0] for p in near) / len(near)
    cy = sum(p[1] for p in near) / len(near)
    rad = math.sqrt(len(near) / math.pi)
    return cx, cy, rad


def hero_art():
    src = Image.open(os.path.join(ROOT, "lobby", "hero_alpha.png")).convert("RGBA")
    px = src.load()
    w, h = src.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            hh, ss, vv = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            # lime / green accents (hue ~60..140 deg, saturated) -> the Seeker green (hue ~155 deg)
            if 0.16 < hh < 0.40 and ss > 0.45 and vv > 0.35:
                nh = 0.43 + (hh - 0.16) * 0.15
                nr, ng, nb = colorsys.hsv_to_rgb(nh, min(1.0, ss * 0.95), vv)
                px[x, y] = (int(nr * 255), int(ng * 255), int(nb * 255), a)
            # the black jacket picks up a faint violet sheen
            elif vv < 0.24 and ss < 0.25 and vv > 0.05:
                k = vv / 0.24
                px[x, y] = (min(255, int(r + 8 * k)), g, min(255, int(b + 20 * k)), a)
    src.save(os.path.join(ROOT, "lobby", "hero_seeker.png"), optimize=True)


if __name__ == "__main__":
    player_sprite()
    hero_art()
    print("wrote sprites/player_seeker.png and lobby/hero_seeker.png")
