/**
 * The raid draws an event yard the way the bench and the art E2E do (ART-finish → WP-10 hand-off,
 * docs/HEX_WORLD_PLAN.md WP-10 «От ART-WIRE / ART-finish»): once game/world-events.ts carries WP-10's YardLayer, it
 * mounts `yardScene()` through `mountYardSprites()` (yard-art.ts) — the ground, the props and the decals of HW §6.6
 * (the water station's puddles, the crash trail, the convoy's tire tracks) in the list's order, each turned and
 * centred by placeYardSprite. The first YardLayer (wp-10-events up to 9580b2d0) drew `yardArt()` alone, each sprite
 * added when its texture arrived: merged as it is, the decals never show and a late ground can lie over them. This
 * test fails until the change in docs/handoff/wp-10-yard-layer.patch is in (`git apply` it after the merge). The
 * bench /dev/yard-art must draw through the same call, or the E2E's yard scenarios test a copy. Comment lines do not
 * count. Without a YardLayer yet (hex-world before WP-10) the raid half has nothing to check.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/game/yard-layer-guard.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");
const isComment = (line: string): boolean => /^\s*(\/\/|\*|\/\*)/.test(line);
const live = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !isComment(l))
    .join("\n");

/** The body of `class <name>` in `text` (to the first line that is a bare `}`), or null. */
export function classBody(text: string, name: string): string | null {
  const at = text.search(new RegExp(`^(export )?class ${name}\\b`, "m"));
  if (at < 0) return null;
  const end = text.indexOf("\n}\n", at);
  return text.slice(at, end < 0 ? undefined : end + 2);
}

/** What a yard renderer's code must and must not call (null = fine). */
export function yardRendererProblem(code: string): string | null {
  const c = live(code);
  if (!/\bmountYardSprites\s*\(/.test(c)) return "does not call mountYardSprites()";
  if (!/\byardScene\s*\(/.test(c)) return "does not mount yardScene() (the ground, the props and the decals)";
  if (/\byardArt\s*\(/.test(c)) return "still calls yardArt() itself (the decals of yardDecals() are left out)";
  return null;
}

test("yard layer guard: the raid's YardLayer mounts yardScene() through mountYardSprites()", (t) => {
  const file = join(SRC, "game/world-events.ts");
  const body = existsSync(file) ? classBody(readFileSync(file, "utf8"), "YardLayer") : null;
  if (!body) {
    t.diagnostic("no YardLayer in game/world-events.ts yet (WP-10 not merged): nothing to hold");
    return;
  }
  const problem = yardRendererProblem(body);
  assert.equal(problem, null, `YardLayer ${problem} — apply docs/handoff/wp-10-yard-layer.patch (plan WP-10 «От ART-WIRE / ART-finish»)`);
});

test("yard layer guard: the bench /dev/yard-art draws through the same call", () => {
  const bench = readFileSync(join(SRC, "app/dev/yard-art/yard-art-ui.tsx"), "utf8");
  const c = live(bench);
  assert.match(c, /\bmountYardSprites\s*\(/);
  assert.match(c, /\byardScene\s*\(/);
});

test("yard layer guard: the check itself — the first YardLayer fails it, the patched one passes", () => {
  const first = `class YardLayer {
  update(map: MapData, kind: number): void {
    for (const a of yardArt(site, (SITE_KINDS[kind] ?? "idle") as SiteKind)) {
      void Assets.load<Texture>(a.src).then((t) => {
        const s = new Sprite(t);
      });
    }
  }
}
`;
  const patched = `class YardLayer {
  update(map: MapData, kind: number): void {
    // yardArt(site, kind) was drawn here before
    void mountYardSprites(
      yardScene(site, (SITE_KINDS[kind] ?? "idle") as SiteKind),
      { ground: this.ground, prop: this.props },
      () => new Sprite(Texture.EMPTY),
      (src) => Assets.load<Texture>(src),
      () => !this.disposed && this.kind === kind && this.map === map,
    );
  }
}
`;
  assert.match(yardRendererProblem(classBody(first, "YardLayer")!) ?? "", /mountYardSprites/);
  assert.equal(yardRendererProblem(classBody(patched, "YardLayer")!), null);
  assert.equal(classBody("const x = 1;\n", "YardLayer"), null);
});
