import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE, GUILD_DESIGNS, RES_EVENT_KINDS, RESOURCE_KEYS, TILE_TIERS } from "@extract/shared";
import { BASE_LEVEL_ART, BOSS_ART, CAMP_PLATE, EVENT_ART, HEX_PLATE, baseArt, baseLevelArt, resourceIcon } from "./hex-art";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");
const file = (src: string) => join(PUBLIC, src);

/** Width × height of a WebP (VP8 lossy, VP8L lossless or VP8X extended header). */
function webpSize(path: string): { w: number; h: number } {
  const b = readFileSync(path);
  assert.equal(b.toString("ascii", 0, 4), "RIFF", path);
  assert.equal(b.toString("ascii", 8, 12), "WEBP", path);
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8L") {
    const v = b.readUInt32LE(21);
    return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 };
  }
  assert.equal(chunk, "VP8 ", path);
  return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
}

test("hex art: every lobby picture is there, small", () => {
  const lobby = [...TILE_TIERS.map((t) => HEX_PLATE[t]), CAMP_PLATE, ...RES_EVENT_KINDS.map((k) => EVENT_ART[k]), BOSS_ART];
  let total = 0;
  for (const src of lobby) {
    assert.ok(existsSync(file(src)), src);
    const kb = statSync(file(src)).size / 1024;
    assert.ok(kb <= 32, `${src}: ${kb.toFixed(1)} KB`);
    total += kb;
  }
  // The whole full map (5 plates, 7 events, the boss) stays a light first open on a phone.
  assert.ok(total <= 200, `world map art ${total.toFixed(0)} KB`);
  for (const r of RESOURCE_KEYS) assert.ok(existsSync(file(resourceIcon(r))), resourceIcon(r));
});

test("hex art: plates are a regular flat-top hexagon's box (objectBoundingBox fill), icons are square", () => {
  for (const src of [...TILE_TIERS.map((t) => HEX_PLATE[t]), CAMP_PLATE]) {
    const { w, h } = webpSize(file(src));
    assert.ok(Math.abs(h / w - Math.sqrt(3) / 2) < 0.005, `${src}: ${w}×${h}`);
    assert.ok(w >= 256, `${src}: sharp on a 2× phone`);
  }
  for (const src of [...RES_EVENT_KINDS.map((k) => EVENT_ART[k]), BOSS_ART]) {
    const { w, h } = webpSize(file(src));
    assert.deepEqual([w, h], [128, 128], src);
  }
});

test("hex art: the base by level — four pictures for every level, clamped", () => {
  for (const a of BASE_LEVEL_ART) assert.ok(existsSync(file(a.src)), a.src);
  assert.equal(BASE_LEVEL_ART[0]!.from, 1);
  assert.equal(BASE_LEVEL_ART.at(-1)!.from, BASE.MAX_LEVEL);
  const want = ["l1", "l1", "l3", "l3", "l5", "l5", "l5", "l8"];
  for (let l = 1; l <= BASE.MAX_LEVEL; l++) assert.equal(baseLevelArt(l), `/sprites/guild/base-${want[l - 1]}.webp`, `Lv ${l}`);
  assert.equal(baseLevelArt(0), baseLevelArt(1));
  assert.equal(baseLevelArt(99), baseLevelArt(BASE.MAX_LEVEL));
  assert.equal(baseLevelArt(Number.NaN), baseLevelArt(1));
  assert.equal(baseLevelArt(4.9), baseLevelArt(4));
});

test("hex art: a worn base look replaces the level's picture; the looks are drawn and on disk", () => {
  assert.deepEqual(baseArt(3, null), { src: baseLevelArt(3), look: false });
  assert.deepEqual(baseArt(8, { name: "Iron Fortress", icon: null }), { src: baseLevelArt(8), look: false });
  assert.deepEqual(baseArt(8, { name: "Iron Fortress", icon: "/sprites/guild/base_fortress.webp" }), { src: "/sprites/guild/base_fortress.webp", look: true });
  const looks = GUILD_DESIGNS.filter((d) => d.slot === "base_look");
  assert.ok(looks.length >= 2);
  for (const d of looks) {
    assert.notEqual(d.art, false, d.id);
    assert.ok(d.icon && existsSync(file(d.icon)), `${d.id}: ${d.icon}`);
  }
});
