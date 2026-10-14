#!/usr/bin/env node
/**
 * WP-9 E2E (docs/HEX_WORLD_PLAN.md WP-9 tests): the lobby world map in a headless browser, as a signed-out
 * guest — the map must be public (Vlad 14.10) — with no <form> anywhere (iDos iframe rule). Checks:
 *   1. /play shows the world card with its map preview and `Open map`;
 *   2. `Open map` opens the World panel: the SVG map with every tile of the layout, the tile sheet;
 *   3. a tap on a hex selects it (the sheet follows); key M closes and reopens the panel;
 *   4. the Servers tab lists servers and the "new server" footer;
 *   5. no <form> on any of these screens; no page errors.
 * Desktop 1440×900 and a phone held sideways 844×390 (touch). Screenshots go to `--out <dir>` if given.
 *
 * Usage (a dev server with the mock world: `?world=mock` is added by the script):
 *   PLAYWRIGHT_CORE=<dir with node_modules/playwright-core> CHROMIUM=<chrome-headless-shell path> \
 *     node apps/web/scripts/e2e-world-lobby.mjs http://localhost:3001 [--out docs/screens/wp-9]
 * playwright-core is not a dependency of web: point PLAYWRIGHT_CORE at any install of it.
 */
import { createRequire } from "node:module";
import { join } from "node:path";

const args = process.argv.slice(2);
const base = args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3001";
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : null;
const from = process.env.PLAYWRIGHT_CORE ?? process.cwd();
const require = createRequire(join(from, "package.json"));
const { chromium } = require("playwright-core");

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {});
const VIEWS = [
  { name: "desktop-1440x900", viewport: { width: 1440, height: 900 }, mobile: false },
  { name: "phone-844x390", viewport: { width: 844, height: 390 }, mobile: true },
];
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

for (const v of VIEWS) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.mobile ? 2 : 1, isMobile: v.mobile, hasTouch: v.mobile });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
  const card = page.locator('section[aria-label="World"]:visible');
  check((await card.count()) === 1, `${v.name}: one visible world card`);
  check((await page.locator("form").count()) === 0, `${v.name}: lobby has no <form>`);
  if (out) await page.screenshot({ path: join(out, `e2e-lobby-${v.name}.png`) });

  await card.getByRole("button", { name: "Open map" }).click();
  const dialog = page.locator('[role="dialog"]');
  await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
  const hexes = await dialog.locator("[data-hex]").count();
  check(hexes === 27, `${v.name}: the World panel draws the 27 tiles of s1a (got ${hexes})`);
  check(new URL(page.url()).searchParams.get("panel") === "world", `${v.name}: the URL says panel=world`);
  check((await page.locator("form").count()) === 0, `${v.name}: World panel has no <form>`);

  const target = dialog.locator('[data-hex="1,0"][role="button"]');
  const box = await target.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(400);
  check((await target.getAttribute("aria-pressed")) === "true", `${v.name}: a tap on Mill Creek selects it`);
  check((await dialog.locator("aside").innerText()).includes("Mill Creek"), `${v.name}: the sheet shows Mill Creek`);
  if (out) await page.screenshot({ path: join(out, `e2e-map-${v.name}.png`) });

  if (!v.mobile) {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    await page.keyboard.press("KeyM");
    await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 10_000 }).catch(() => null);
    check((await dialog.locator("[data-hex]").count()) === 27, `${v.name}: key M opens the World panel`);
  }

  await dialog.getByRole("tab", { name: "Servers" }).click();
  await page.waitForTimeout(500);
  const rows = await dialog.locator("ul > li > button").count();
  check(rows >= 1, `${v.name}: the Servers tab lists servers (${rows})`);
  check((await dialog.innerText()).includes("A new server opens when every server is"), `${v.name}: the Servers footer`);
  check((await page.locator("form").count()) === 0, `${v.name}: Servers tab has no <form>`);
  check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
  await ctx.close();
}
await browser.close();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
