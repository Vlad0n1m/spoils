/**
 * No link of the lobby's own layer prefetches (ART-finish, docs/HEX_WORLD_PLAN.md §5 п. 715, 720): next/link's
 * viewport prefetch observes each link with an IntersectionObserver, and while the hero breathes (hero-stage.tsx, a
 * transform animation) Chromium recomputes the observers every frame and renders the whole lobby every frame — a
 * frame each vsync with nothing changing (e2e-art-wire.mjs "lobby idle frames" measures it). The lobby's own layer is
 * src/components/menu/*.tsx: the top bar and its account menu, the chat dock, the sheets over the lobby (guest save,
 * sign in, quests, More). The panels (menu/panels/) are exempt: the hero stands still while one is open
 * (main-menu.tsx `still={blocked}`), measured with an observer on every link and button: no frame each vsync.
 * Run (from apps/web): ../game-server/node_modules/.bin/tsx --test src/components/menu/lobby-links.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MENU = dirname(fileURLToPath(import.meta.url));

/** Every `<Link …>` opening tag in `text` (to its closing `>` outside `{…}`), with its line. */
export function linkTags(text: string): Array<{ line: number; tag: string }> {
  const out: Array<{ line: number; tag: string }> = [];
  const re = /<Link(?=[\s>])/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 0;
    let i = m.index + 5;
    for (; i < text.length; i++) {
      const c = text[i];
      if (c === "{") depth++;
      else if (c === "}") depth--;
      else if (c === ">" && depth === 0) break;
    }
    out.push({ line: text.slice(0, m.index).split("\n").length, tag: text.slice(m.index, i + 1) });
  }
  return out;
}

test("lobby links: no next/link of the lobby's own layer prefetches", () => {
  const bad: string[] = [];
  let n = 0;
  for (const f of readdirSync(MENU).filter((x) => x.endsWith(".tsx"))) {
    const text = readFileSync(join(MENU, f), "utf8");
    if (!/from "next\/link"/.test(text)) continue;
    for (const { line, tag } of linkTags(text)) {
      n++;
      if (!/\bprefetch=\{false\}/.test(tag)) bad.push(`${f}:${line}`);
    }
  }
  assert.ok(n >= 10, `found ${n} links — the scan lost them`);
  assert.deepEqual(bad, [], "add prefetch={false} (a click still loads the page)");
});

test("lobby links: the scan reads tags with arrows and braces inside", () => {
  const t = linkTags(`<Link href="/a" onClick={() => go(x > 1)} prefetch={false}>A</Link>\n<Link\n  href={\`/b\`}\n>B</Link>`);
  assert.equal(t.length, 2);
  assert.match(t[0]!.tag, /prefetch=\{false\}>$/);
  assert.equal(t[1]!.line, 2);
  assert.doesNotMatch(t[1]!.tag, /prefetch/);
});
