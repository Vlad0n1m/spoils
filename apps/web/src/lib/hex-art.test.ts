import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BASE, GUILD_DESIGNS, RES_EVENT_KINDS, RESOURCE_KEYS, TILE_TIERS } from "@extract/shared";
import { BASE_ASLEEP_FILTER, BASE_LEVEL_ART, BOSS_ART, CAMP_PLATE, EVENT_ART, HEX_PLATE, SEALED_HEX, baseArt, baseLevelArt, publicArt, resourceIcon } from "./hex-art";
import { webpSize } from "./webp-size";

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), "../../public");
const file = (src: string) => join(PUBLIC, src);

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
  assert.deepEqual(baseArt(3, null), { src: baseLevelArt(3), look: false, dim: false });
  assert.deepEqual(baseArt(8, { name: "Iron Fortress", icon: null }), { src: baseLevelArt(8), look: false, dim: false });
  assert.deepEqual(baseArt(8, { name: "Iron Fortress", icon: "/sprites/guild/base_fortress.webp" }), { src: "/sprites/guild/base_fortress.webp", look: true, dim: false });
  const looks = GUILD_DESIGNS.filter((d) => d.slot === "base_look");
  assert.ok(looks.length >= 2);
  for (const d of looks) {
    assert.notEqual(d.art, false, d.id);
    assert.ok(d.icon && existsSync(file(d.icon)), `${d.id}: ${d.icon}`);
  }
});

test("hex art: a sleeping base is dimmed — the level's picture and a worn look alike (plan §5 п. 704)", () => {
  assert.deepEqual(baseArt(3, null, true), { src: baseLevelArt(3), look: false, dim: true });
  assert.deepEqual(baseArt(8, { name: "Iron Fortress", icon: "/sprites/guild/base_fortress.webp" }, true), { src: "/sprites/guild/base_fortress.webp", look: true, dim: true });
  assert.equal(baseArt(5, null, false).dim, false);
  // Dimmer and greyer, never hidden: the base is still there, it only needs oil.
  assert.deepEqual(BASE_ASLEEP_FILTER.split(" ").sort(), ["brightness-75", "saturate-50"]);
});

test("hex art: a sealed hex is one flat grey (the map and the tile sheet's thumbnail), not a tier colour", () => {
  for (const c of [SEALED_HEX.fill, SEALED_HEX.stroke]) {
    const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(c);
    assert.ok(m, c);
    const [r, g, b] = m!.slice(1).map((x) => parseInt(x, 16)) as [number, number, number];
    // A cool slate grey at most (the tier colours spread 100+ between channels).
    assert.ok(Math.max(r, g, b) - Math.min(r, g, b) <= 24, `${c} is grey`);
  }
});

test("hex art: a picture path from an API answer (the guild DTO's worn base look) is relative in the iDos shell", () => {
  // The shell's test copy lives under /v/<build>/; its build rewrites bundled literals (vite relativePublicPaths),
  // not what the server sends: the DTO carries the shared catalog's absolute path.
  for (const d of GUILD_DESIGNS.filter((x) => x.slot === "base_look" && x.icon)) {
    assert.equal(publicArt(d.icon!, ""), d.icon, "the web keeps the root path");
    assert.equal(publicArt(d.icon!, "idos"), `.${d.icon}`, "the shell resolves it next to its page");
  }
  assert.equal(publicArt("https://cdn.example/x.webp", "idos"), "https://cdn.example/x.webp");
  assert.equal(publicArt("/api/x", "idos"), "/api/x");
  // In the tests the web build runs (no NEXT_PUBLIC_SPOILS_SHELL): a worn look's picture stays absolute.
  assert.equal(baseArt(8, { name: "Iron Fortress", icon: "/sprites/guild/base_fortress.webp" }).src, "/sprites/guild/base_fortress.webp");
});
