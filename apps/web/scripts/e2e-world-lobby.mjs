#!/usr/bin/env node
/**
 * WP-9 E2E (docs/HEX_WORLD_PLAN.md WP-9 tests): the lobby world map in a headless browser — the map is
 * public (Vlad 14.10), only the drop choice is limited — with no <form> anywhere (iDos iframe rule).
 * Desktop 1440×900 and a phone held sideways 844×390 (touch). Checks:
 *   1. guest: /play shows the world card with its preview and `Open map`; `Open map` opens the World panel
 *      with every tile of the layout; a tap selects a hex (the sheet follows); key M reopens the panel;
 *      `Drop here` is NOT offered (the sheet says `Sign in to pick where you drop`); the Servers tab lists
 *      servers; no <form>; no page errors;
 *   2. signed-in newcomer (`firstRaidDue: true`): no `Drop here`, the sheet says `Extract once to pick…`;
 *   3. signed-in player past the first raid (`firstRaidDue: false`): `Drop here` is offered, pressing it
 *      makes PLAY read `PLAY · Mill Creek (T1)` on the world card line (`Drop`).
 * The signed-in cases replace /api/me and /api/me/world in the browser (page.route) — the test needs no
 * account, no password and no game server. The in-raid part (gates, `Crossing…`, Tile | World) needs a hex
 * room (WP-7 / WP-8) and is covered by unit tests until then (game/hex-client.test.ts).
 *
 * Usage:
 *   pnpm --filter web e2e:world                       # starts `next dev` itself (--serve), needs DATABASE_URL
 *   node apps/web/scripts/e2e-world-lobby.mjs http://localhost:3001 [--out docs/screens/wp-9]
 * playwright-core is not a dependency of web: PLAYWRIGHT_CORE=<dir with node_modules/playwright-core>
 * (CI installs it into a temp dir), else it is resolved from the working directory. CHROMIUM=<path> picks
 * the browser binary, else playwright-core's own (`playwright-core install chromium-headless-shell`).
 * --serve: a free port, `next dev` from apps/web with the mock world (NEXT_PUBLIC_WORLD_API=mock) and
 * throw-away SESSION_SECRET / GAME_SERVER_HMAC_SECRET made for this run; DATABASE_URL must name a local
 * test database with the schema pushed (the guest lobby reads it).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const serve = args.includes("--serve");
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : null;
const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadPlaywright() {
  for (const from of [process.env.PLAYWRIGHT_CORE, process.cwd(), webDir].filter(Boolean)) {
    try {
      return createRequire(join(from, "package.json"))("playwright-core");
    } catch {
      /* next */
    }
  }
  console.error("playwright-core not found: set PLAYWRIGHT_CORE to a directory with node_modules/playwright-core");
  process.exit(2);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** `next dev` on a free port; resolves with its base URL once /play answers. */
async function startServer() {
  if (!process.env.DATABASE_URL) {
    console.error("--serve needs DATABASE_URL (a local test database with the web schema pushed)");
    process.exit(2);
  }
  const port = await freePort();
  const env = {
    ...process.env,
    NEXT_PUBLIC_WORLD_API: "mock",
    // Made for this run only, never stored: the guest lobby signs nothing that outlives the process.
    SESSION_SECRET: process.env.SESSION_SECRET ?? randomBytes(32).toString("hex"),
    GAME_SERVER_HMAC_SECRET: process.env.GAME_SERVER_HMAC_SECRET ?? randomBytes(24).toString("hex"),
    NEXT_TELEMETRY_DISABLED: "1",
  };
  const child = spawn(join(webDir, "node_modules/.bin/next"), ["dev", "--port", String(port)], { cwd: webDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 240_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`next dev exited (${child.exitCode}):\n${log.slice(-2000)}`);
    try {
      const r = await fetch(`${base}/play`, { redirect: "manual" });
      if (r.status < 500) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`next dev did not answer /play in time:\n${log.slice(-2000)}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  const stop = () => {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      /* gone */
    }
  };
  process.on("exit", stop);
  return { base, stop };
}

const server = serve ? await startServer() : null;
const base = server?.base ?? args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3001";
const { chromium } = loadPlaywright();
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

/** A browser context, signed in through replaced /api/me and /api/me/world answers when `firstRaidDue` is set. */
async function contextFor(v, firstRaidDue) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.mobile ? 2 : 1, isMobile: v.mobile, hasTouch: v.mobile });
  if (firstRaidDue !== undefined) {
    const user = { id: "00000000-0000-4000-8000-00000000e2e9", email: "", nickname: "E2E", balanceCents: "0", depositAddress: "", isGuest: false };
    await ctx.route("**/api/me", (r) => r.fulfill({ json: { user, restricted: false } }));
    await ctx.route("**/api/me/world", (r) => r.fulfill({ json: { serverTime: Date.now(), activeEntry: null, lastRaid: null, firstRaidDue } }));
  }
  return ctx;
}

async function openMap(page) {
  await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
  const card = page.locator('section[aria-label="World"]:visible');
  await card.getByRole("button", { name: "Open map" }).click();
  const dialog = page.locator('[role="dialog"]');
  await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
  return { card, dialog };
}

async function selectMillCreek(page, dialog) {
  const target = dialog.locator('[data-hex="1,0"][role="button"]');
  const box = await target.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(400);
  return target;
}

for (const v of VIEWS) {
  // 1. A guest: the map is public, the drop choice is not offered.
  {
    const ctx = await contextFor(v);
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

    const target = await selectMillCreek(page, dialog);
    check((await target.getAttribute("aria-pressed")) === "true", `${v.name}: a tap on Mill Creek selects it`);
    const sheet = await dialog.locator("aside").innerText();
    check(sheet.includes("Mill Creek"), `${v.name}: the sheet shows Mill Creek`);
    check(sheet.includes("Next wipe at"), `${v.name}: the sheet names the next wipe`);
    check((await dialog.getByRole("button", { name: "Drop here" }).count()) === 0, `${v.name}: guest — no Drop here`);
    check(sheet.includes("Sign in to pick where you drop"), `${v.name}: guest — the sheet says why`);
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

  // 2. A signed-in newcomer (the server still counts a first raid): looks, does not choose.
  {
    const ctx = await contextFor(v, true);
    const page = await ctx.newPage();
    const { dialog } = await openMap(page);
    await selectMillCreek(page, dialog);
    const sheet = await dialog.locator("aside").innerText();
    check((await dialog.getByRole("button", { name: "Drop here" }).count()) === 0, `${v.name}: newcomer — no Drop here`);
    check(sheet.includes("Extract once to pick where you drop"), `${v.name}: newcomer — the sheet says why`);
    await ctx.close();
  }

  // 3. Past the first raid: Drop here, and PLAY's world line follows it.
  {
    const ctx = await contextFor(v, false);
    const page = await ctx.newPage();
    const { dialog } = await openMap(page);
    await selectMillCreek(page, dialog);
    const drop = dialog.getByRole("button", { name: "Drop here" });
    check((await drop.count()) === 1, `${v.name}: raided player — Drop here offered`);
    if ((await drop.count()) === 1) {
      await drop.click();
      await page.waitForTimeout(300);
      check((await dialog.locator("aside").innerText()).includes("PLAY drops you here"), `${v.name}: raided player — the sheet confirms the pick`);
      if (out) await page.screenshot({ path: join(out, `e2e-drop-${v.name}.png`) });
      await page.keyboard.press("Escape");
      await page.waitForTimeout(400);
      const line = await page.locator('section[aria-label="World"]:visible').innerText();
      check(/DROP\s*Mill Creek/i.test(line), `${v.name}: the world card line reads Drop Mill Creek`);
    }
    check((await page.locator("form").count()) === 0, `${v.name}: signed-in lobby has no <form>`);
    await ctx.close();
  }
}
await browser.close();
server?.stop();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
