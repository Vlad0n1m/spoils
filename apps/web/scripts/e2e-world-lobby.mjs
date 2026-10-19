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
 *      makes PLAY read `PLAY · Mill Creek (T1)` on the world card line (`Drop`); on the phone the card keeps the
 *      tile's whole name and its Preview mark;
 *   The drop checks of 1–3 run on a T1 the sheet offers `Drop here` on — Mill Creek, or the next open T1 when the
 *   mock has Mill Creek's entry closed or the tile full in this cycle (selectDropT1);
 *   4. client-config `features.hex` off (HW §15, `?world=live` with a replaced /api/client-config): the Steppe
 *      card, no world API request, key M and `?panel=world` open nothing;
 *   5. a stale explicit pick (`?world=live`, a replaced world map with Mill Creek full): the card says
 *      `Mill Creek is full — PLAY uses Auto` and PLAY reads Auto;
 *   6. the in-raid hex UI on /dev/hex-raid (the real HUD, gates, wipe arrow, rim, Crossing…, Tile | World on a
 *      tile map with a forced room state — no hex room exists before WP-7 / WP-8): the texts each scene must show.
 * The signed-in cases replace /api/me and /api/me/world in the browser (page.route) — the test needs no
 * account, no password and no game server (/api/world/status passes through with `online: true`). The
 * in-raid part runs on the dev bench until a hex room exists (WP-7 / WP-8); its logic is in game/hex-client.test.ts.
 *
 * Usage:
 *   pnpm --filter web e2e:world                       # starts `next dev` itself (--serve), needs DATABASE_URL
 *   node apps/web/scripts/e2e-world-lobby.mjs http://localhost:3001 [--out docs/screens/wp-9]
 * --out writes the docs' screenshots there (JPEG): lobby-world-card, lobby-drop, lobby-flag-off, lobby-stale-pick,
 * world-map-guest, world-map-signed-in, world-servers, world-servers-signed-in, raid-<scene> — each for
 * desktop-1440x900 and phone-844x390.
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
import { fileURLToPath, pathToFileURL } from "node:url";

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

/**
 * A port free on every interface: the probe binds `::` (dual-stack; no IPv6: 0.0.0.0), so a port another
 * `next dev` holds on `::` is not offered. Ours binds 127.0.0.1 alone (--hostname, the address the run fetches):
 * a port taken there between the probe and the listen fails it (EADDRINUSE, retried), and the run counts the
 * server as up only once its own log says it listens.
 */
function freePort() {
  const probe = (host) =>
    new Promise((resolve, reject) => {
      const s = createServer();
      s.once("error", reject);
      s.listen(0, host, () => {
        const { port } = s.address();
        s.close(() => resolve(port));
      });
    });
  return probe("::").catch(() => probe("0.0.0.0"));
}

/** `next dev` on a free port; resolves with its base URL once /play answers. */
async function startServer() {
  if (!process.env.DATABASE_URL) {
    console.error("--serve needs DATABASE_URL (a local test database with the web schema pushed)");
    process.exit(2);
  }
  const env = {
    ...process.env,
    NEXT_PUBLIC_WORLD_API: "mock",
    // Made for this run only, never stored: the guest lobby signs nothing that outlives the process.
    SESSION_SECRET: process.env.SESSION_SECRET ?? randomBytes(32).toString("hex"),
    GAME_SERVER_HMAC_SECRET: process.env.GAME_SERVER_HMAC_SECRET ?? randomBytes(24).toString("hex"),
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const child = spawn(join(webDir, "node_modules/.bin/next"), ["dev", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: webDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    let log = "";
    child.stdout.on("data", (d) => (log += d));
    child.stderr.on("data", (d) => (log += d));
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 240_000;
    let up = false;
    for (;;) {
      if (child.exitCode !== null) {
        if (/EADDRINUSE/.test(log) && attempt < 3) break;
        throw new Error(`next dev exited (${child.exitCode}):\n${log.slice(-2000)}`);
      }
      try {
        // Ours only once this child says it listens (Next logs "Ready in" after its own listen, on 127.0.0.1 — the
        // address fetched): before that, a server that took the port between the probe and the listen (another
        // run, another agent's `next dev`) would answer /play and the run would test someone else's build.
        if (!/\bReady in\b/.test(log)) throw new Error("not listening yet");
        const r = await fetch(`${base}/play`, { redirect: "manual" });
        if (r.status < 500) {
          up = true;
          break;
        }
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
    if (up) return { base, stop };
    process.off("exit", stop);
    console.log(`RETRY next dev: port ${port} was taken (EADDRINUSE), trying another`);
  }
}

const server = serve ? await startServer() : null;
const base = server?.base ?? args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3001";
const { chromium } = loadPlaywright();
// SwiftShader WebGL: the raid bench draws its tile with Pixi in a headless browser.
const browser = await chromium.launch({ ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
const shared = await import(pathToFileURL(join(webDir, "node_modules/@extract/shared/dist/index.js")).href);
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
  // `next dev` draws its own badge (the "N" corner button) over the page: not part of the game, out of the shots.
  await ctx.addInitScript(() => {
    const add = () => {
      const st = document.createElement("style");
      st.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(st);
    };
    if (document.head) add();
    else document.addEventListener("DOMContentLoaded", add);
    // The first-visit tips (coach-marks.tsx) would cover the lobby in every shot: done on this device.
    try {
      localStorage.setItem("spoils.coachDone", "1");
    } catch {
      /* no storage: the tips show */
    }
  });
  // No game server runs under this test: /api/world/status reads `online: false` and PLAY says OFFLINE. The
  // answer is passed through with `online: true` so the lobby shows PLAY as a player sees it.
  await ctx.route("**/api/world/status", async (r) => {
    try {
      const res = await r.fetch();
      const body = await res.json().catch(() => null);
      await r.fulfill({ response: res, json: body && typeof body === "object" ? { ...body, online: true } : body });
    } catch {
      // The context closed while the request was in flight (the next case starts): nothing to answer.
    }
  });
  if (firstRaidDue !== undefined) {
    const user = { id: "00000000-0000-4000-8000-00000000e2e9", email: "", nickname: "E2E", balanceCents: "0", depositAddress: "", isGuest: false };
    await ctx.route("**/api/me", (r) => r.fulfill({ json: { user, restricted: false } }));
    await ctx.route("**/api/me/world", (r) => r.fulfill({ json: { serverTime: Date.now(), activeEntry: null, lastRaid: null, firstRaidDue } }));
    // The made-up account has no stash row: an empty stash instead of the gear strip's load error.
    const stash = { credits: 0, xp: 0, level: 3, matchesPlayed: firstRaidDue ? 0 : 4, starterClaimed: true, uniques: [], stacks: {}, active: null, draft: null, autosellMult: 1 };
    await ctx.route("**/api/stash", (r) => r.fulfill({ json: stash }));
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

/** A screenshot under docs/screens/wp-9 (JPEG, the names the docs link). */
async function shot(page, name, v) {
  if (out) await page.screenshot({ path: join(out, `${name}-${v.name}.jpg`), type: "jpeg", quality: 82 });
}

/** PLAY left its loading face (`…`): the session, the stash and the world answered. */
async function playReady(page) {
  await page
    .waitForFunction(() => [...document.querySelectorAll(".play-btn")].some((b) => b.getClientRects().length > 0 && !b.className.includes("opacity-70")), null, { timeout: 60_000 })
    .catch(() => null);
}

/** The visible PLAY button's text (label and sub-line). */
async function playText(page) {
  return page.evaluate(() => [...document.querySelectorAll(".play-btn")].find((b) => b.getClientRects().length > 0)?.textContent ?? "");
}

/**
 * The fitted map draws whole hexes only (the frame never cuts one), fills its frame's width when the frame is
 * short (a phone held sideways scrolls instead of shrinking) and keeps the hex names readable (≥ 10 CSS px).
 */
async function checkMapGeometry(dialog, v) {
  const g = await dialog.locator('svg[aria-label="World map"]').evaluate((svg) => {
    const r = svg.getBoundingClientRect();
    const frame = svg.parentElement.getBoundingClientRect();
    let cut = 0;
    let x0 = Infinity;
    let x1 = -Infinity;
    for (const p of svg.querySelectorAll("[data-hex] > polygon.hex-face")) {
      const b = p.getBoundingClientRect();
      if (b.left < r.left - 1 || b.right > r.right + 1 || b.top < r.top - 1 || b.bottom > r.bottom + 1) cut++;
      x0 = Math.min(x0, b.left);
      x1 = Math.max(x1, b.right);
    }
    const name = svg.querySelector('[data-hex="1,0"] text:nth-of-type(2)');
    return { cut, fill: (x1 - x0) / frame.width, nameH: name ? name.getBoundingClientRect().height : 0 };
  });
  check(g.cut === 0, `${v.name}: no hex is cut by the map frame (${g.cut})`);
  if (v.mobile) check(g.fill >= 0.85, `${v.name}: the map fills its frame's width (${Math.round(g.fill * 100)}%)`);
  check(g.nameH >= 10, `${v.name}: hex names are readable (${g.nameH.toFixed(1)} px tall)`);
}

/** A live-mode world map DTO of layout s1a on the tile schedule (every tile open), `over` per tile key. */
function liveWorldHex(over = {}) {
  const now = Date.now();
  const layout = shared.hexLayout("s1a");
  const tiles = layout.tiles.map((t) => {
    const c = shared.tileCycleNow(t.phase, now);
    return { k: t.key, open: true, closesAfterWipe: false, reopenEmpty: false, cyc: c.cycle, wipeAt: c.wipeAt, entry: t.tier === 1 ? "open" : null, load: 1, full: false, events: [], ...(over[t.key] ?? {}) };
  });
  return { serverId: "eu1", layoutId: "s1a", protocolV: 2, serverTime: now, level: 3, players: 120, capacity: 500, tiles };
}

const clientConfig = (hex) => ({ features: { hex, chat: false, territory: false, events: [] }, rulesVersion: "e2e", protocolV: 2 });

async function selectHex(page, dialog, key) {
  const target = dialog.locator(`[data-hex="${key}"][role="button"]`);
  await target.scrollIntoViewIfNeeded().catch(() => null);
  const box = await target.boundingBox();
  if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(400);
  return target;
}

const selectMillCreek = (page, dialog) => selectHex(page, dialog, "1,0");

/**
 * Select a T1 the sheet would offer `Drop here` on (open, entry open, not full — world-map.ts tileSheet
 * `dropable`), Mill Creek first; its { key, name } or null. The mock rolls a tile's state per cycle (hex-mock.ts:
 * a T1's entry closes 10 min before its wipe, a busy tile is `full` in ~10 % of cycles), so a fixed tile made
 * the drop checks depend on the time of day; the open T1s wipe 5 min apart, so one of them is always droppable.
 */
async function selectDropT1(page, dialog) {
  const t1 = await dialog.locator('[data-hex][role="button"]').evaluateAll((els) =>
    els
      .map((e) => ({ key: e.getAttribute("data-hex"), label: e.getAttribute("aria-label") ?? "" }))
      .filter((h) => /^[^,]+, T1, wipe in /.test(h.label))
      .map((h) => ({ key: h.key, name: h.label.split(", ")[0] })),
  );
  t1.sort((a, b) => (a.key === "1,0" ? -1 : b.key === "1,0" ? 1 : 0));
  for (const h of t1) {
    await selectHex(page, dialog, h.key);
    const sheet = await dialog.locator("aside").innerText();
    if (sheet.includes(h.name) && sheet.includes("Entry open") && !/·\s*full/i.test(sheet)) return h;
  }
  return null;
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

    await card.getByRole("button", { name: "Open map" }).click();
    const dialog = page.locator('[role="dialog"]');
    await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 30_000 });
    const hexes = await dialog.locator("[data-hex]").count();
    const open = await dialog.locator("[data-hex][role=button]").evaluateAll((els) => els.filter((e) => /wipe in/.test(e.getAttribute("aria-label") ?? "")).length);
    check(open >= 1 && hexes > open && hexes <= 27, `${v.name}: the World panel draws the open tiles (${open}) and the sealed ones touching them (${hexes} of s1a's 27)`);
    await checkMapGeometry(dialog, v);
    check(new URL(page.url()).searchParams.get("panel") === "world", `${v.name}: the URL says panel=world`);
    check((await page.locator("form").count()) === 0, `${v.name}: World panel has no <form>`);

    const target = await selectMillCreek(page, dialog);
    check((await target.getAttribute("aria-pressed")) === "true", `${v.name}: a tap on Mill Creek selects it`);
    const sheet = await dialog.locator("aside").innerText();
    check(sheet.includes("Mill Creek"), `${v.name}: the sheet shows Mill Creek`);
    check(sheet.includes("Next wipe at"), `${v.name}: the sheet names the next wipe`);
    // The reason line stands where `Drop here` would: on a droppable T1 (Mill Creek's entry may be closed now).
    const gPick = await selectDropT1(page, dialog);
    check(gPick !== null, `${v.name}: guest — an open T1 with its entry open and room (${gPick?.name ?? "none"})`);
    const gSheet = await dialog.locator("aside").innerText();
    check((await dialog.getByRole("button", { name: "Drop here" }).count()) === 0, `${v.name}: guest — no Drop here`);
    check(gSheet.includes("Sign in to pick where you drop"), `${v.name}: guest — the sheet says why`);
    await shot(page, "world-map-guest", v);

    if (!v.mobile) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await page.keyboard.press("KeyM");
      await dialog.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 10_000 }).catch(() => null);
      check((await dialog.locator("[data-hex]").count()) === hexes, `${v.name}: key M opens the World panel`);
    }

    await dialog.getByRole("tab", { name: "Servers" }).click();
    await page.waitForTimeout(500);
    const rows = await dialog.locator("ul > li > button").count();
    check(rows >= 1, `${v.name}: the Servers tab lists servers (${rows})`);
    check((await dialog.innerText()).includes("A new server opens when every server is"), `${v.name}: the Servers footer`);
    await shot(page, "world-servers", v);
    check((await page.locator("form").count()) === 0, `${v.name}: Servers tab has no <form>`);
    check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }

  // 2. A signed-in newcomer (the server still counts a first raid): looks, does not choose.
  {
    const ctx = await contextFor(v, true);
    const page = await ctx.newPage();
    const { dialog } = await openMap(page);
    const nPick = await selectDropT1(page, dialog);
    check(nPick !== null, `${v.name}: newcomer — an open T1 with its entry open and room (${nPick?.name ?? "none"})`);
    const sheet = await dialog.locator("aside").innerText();
    check((await dialog.getByRole("button", { name: "Drop here" }).count()) === 0, `${v.name}: newcomer — no Drop here`);
    check(sheet.includes("Extract once to pick where you drop"), `${v.name}: newcomer — the sheet says why`);
    await ctx.close();
  }

  // 3. Past the first raid: Drop here, and PLAY's world line follows it.
  {
    const ctx = await contextFor(v, false);
    const page = await ctx.newPage();
    // The lobby as this player first sees it: PLAY ready, the world card's line on Auto.
    await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
    await playReady(page);
    const autoLine = await page.locator('section[aria-label="World"]:visible').innerText();
    check(/AUTO/i.test(autoLine), `${v.name}: raided player — the world card line starts on Auto`);
    const playAuto = await playText(page);
    check(/^PLAY/.test(playAuto) && /Auto/.test(playAuto), `${v.name}: PLAY reads PLAY · Auto (${playAuto.replace(/\s+/g, " ")})`);
    await shot(page, "lobby-world-card", v);
    const { dialog } = await openMap(page);
    const pick = (await selectDropT1(page, dialog)) ?? { key: "1,0", name: "Mill Creek" };
    const drop = dialog.getByRole("button", { name: "Drop here" });
    check((await drop.count()) === 1, `${v.name}: raided player — Drop here offered (${pick.name})`);
    await shot(page, "world-map-signed-in", v);
    if ((await drop.count()) === 1) {
      await drop.click();
      await page.waitForTimeout(300);
      check((await dialog.locator("aside").innerText()).includes("PLAY drops you here"), `${v.name}: raided player — the sheet confirms the pick`);
      await page.keyboard.press("Escape");
      // The toast (`PLAY drops you on <tile>`) goes first: the shot shows the lobby itself.
      await page.waitForTimeout(3500);
      const line = await page.locator('section[aria-label="World"]:visible').innerText();
      check(new RegExp(`DROP\\s*${pick.name}`, "i").test(line), `${v.name}: the world card line reads Drop ${pick.name}`);
      await playReady(page);
      const playTile = await playText(page);
      check(playTile.includes(pick.name), `${v.name}: PLAY names the picked tile (${playTile.replace(/\s+/g, " ")})`);
      // The tile's whole name on the card (the phone's icon-only map button leaves room), and the Preview mark.
      const nm = await page.locator('section[aria-label="World"]:visible p span.truncate').first().evaluate((el) => ({ need: el.scrollWidth, has: el.clientWidth }));
      check(nm.need <= nm.has + 1, `${v.name}: the world card shows the whole tile name (${pick.name}: ${nm.need} of ${nm.has} px)`);
      check((await page.locator('section[aria-label="World"]:visible').getByText("Preview", { exact: true }).count()) === 1, `${v.name}: the world card marks preview data`);
      await shot(page, "lobby-drop", v);
    }
    // A registered player's server list: the Home hint is written out (a phone never hovers a tooltip).
    const panel = await openMap(page);
    await panel.dialog.getByRole("tab", { name: "Servers" }).click();
    await page.waitForTimeout(600);
    const servers = await panel.dialog.innerText();
    check(servers.includes("Event resources count for points only on your guild's home server"), `${v.name}: the Home hint is visible text`);
    await shot(page, "world-servers-signed-in", v);
    check((await page.locator("form").count()) === 0, `${v.name}: signed-in lobby has no <form>`);
    await ctx.close();
  }

  // 4. The hex world flag off (client-config, HW §15): the Steppe lobby, no world API traffic, no World panel.
  {
    const ctx = await contextFor(v);
    await ctx.route("**/api/client-config", (r) => r.fulfill({ json: clientConfig(false) }));
    const page = await ctx.newPage();
    const worldCalls = [];
    page.on("request", (r) => {
      if (/\/api\/(world\/(hex|servers)|party\/where)/.test(r.url())) worldCalls.push(r.url());
    });
    await page.goto(`${base}/play?world=live`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await playReady(page);
    await page.waitForTimeout(1500);
    check((await page.locator('section[aria-label="World"]').count()) === 0, `${v.name}: flag off — no hex world card`);
    check((await page.locator('svg[aria-label="World map preview"]').count()) === 0, `${v.name}: flag off — no world preview`);
    const steppe = await page.locator("section[aria-label]").evaluateAll((els) =>
      els.filter((e) => e.getClientRects().length > 0).map((e) => e.getAttribute("aria-label")).find((l) => /, (open|offline|entry closed|new map…)$/.test(l ?? "")) ?? null,
    );
    check(steppe !== null, `${v.name}: flag off — the Steppe card (${steppe})`);
    const play = await playText(page);
    check(!/Auto|Mill Creek/.test(play), `${v.name}: flag off — PLAY has no world line (${play.replace(/\s+/g, " ")})`);
    await shot(page, "lobby-flag-off", v);
    if (!v.mobile) {
      await page.keyboard.press("KeyM");
      await page.waitForTimeout(500);
      check((await page.locator('[role="dialog"]').count()) === 0, `${v.name}: flag off — key M opens nothing`);
    }
    await page.goto(`${base}/play?world=live&panel=world`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.waitForFunction(() => !new URL(location.href).searchParams.has("panel"), null, { timeout: 30_000 }).catch(() => null);
    check(!new URL(page.url()).searchParams.has("panel"), `${v.name}: flag off — ?panel=world closes`);
    check(worldCalls.length === 0, `${v.name}: flag off — no world API request${worldCalls.length ? ` (${worldCalls[0]})` : ""}`);
    await ctx.close();
  }

  // 5. A stale explicit pick: Mill Creek full on the live map → PLAY · Auto, said in amber on the card.
  {
    const ctx = await contextFor(v, false);
    await ctx.route("**/api/client-config", (r) => r.fulfill({ json: clientConfig(true) }));
    await ctx.route("**/api/world/servers", (r) => r.fulfill({ json: [{ id: "eu1", name: "EU-1", region: "Europe", players: 120, capacity: 500, status: "open" }] }));
    await ctx.route("**/api/world/servers/me", (r) => r.fulfill({ json: { selected: "eu1", recommended: "eu1", guildmates: {}, friends: {} } }));
    // A far wipe on Mill Creek: tilePickBlock says "closed" before "full" in the last TILE.LOBBY_ENTRY_CLOSE_MS of
    // a cycle, so the tile's real schedule made this check fail 10 min out of every 45.
    await ctx.route((u) => u.pathname === "/api/world/hex", (r) => r.fulfill({ json: liveWorldHex({ "1,0": { full: true, load: 4, wipeAt: Date.now() + 30 * 60_000 } }) }));
    await ctx.route("**/api/world/hex/me", (r) => r.fulfill({ json: { party: [], guild: {} } }));
    await ctx.addInitScript(() => {
      try {
        sessionStorage.setItem("spoils.drop", JSON.stringify({ server: null, tile: "1,0" }));
      } catch {
        /* no storage */
      }
    });
    const page = await ctx.newPage();
    await page.goto(`${base}/play?world=live`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
    await playReady(page);
    await page.waitForTimeout(800);
    const card = await page.locator('section[aria-label="World"]:visible').innerText();
    check(card.includes("Mill Creek is full — PLAY uses Auto"), `${v.name}: stale pick — the card says Mill Creek is full`);
    const play = await playText(page);
    check(/Auto/.test(play) && !/Mill Creek/.test(play), `${v.name}: stale pick — PLAY reads Auto (${play.replace(/\s+/g, " ")})`);
    await shot(page, "lobby-stale-pick", v);
    await ctx.close();
  }

  // 6. The in-raid hex UI on the dev bench (a tile map with a forced room state; no hex room before WP-7 / WP-8).
  {
    const scenes = {
      "gate-open": ["Shielded — hidden until you act", "First crossing", "Cross a gate to a T2 tile"],
      "gate-warn": [],
      "gate-closed": [],
      wipe: ["everything on you will be lost"],
      final: [],
      crossing: ["Crossing…", "Dustbowl · T2"],
      world: ["Tile", "World"],
      t2: ["Evac 2/4", "Come back to a T1 tile and extract"],
    };
    const ctx = await contextFor(v);
    for (const [scene, texts] of Object.entries(scenes)) {
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${base}/dev/hex-raid?scene=${scene}&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      const ready = await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 }).then(() => true, () => false);
      check(ready, `${v.name}: raid ${scene} — the tile is drawn`);
      await page.waitForTimeout(1500);
      if (scene === "world") {
        await page.getByRole("tab", { name: "World" }).click();
        await page.locator('svg[aria-label="World map"]').waitFor({ state: "attached", timeout: 20_000 }).catch(() => null);
        check((await page.locator('svg[aria-label="World map"] [data-hex]').count()) > 0, `${v.name}: raid World tab draws the world map`);
        await page.waitForTimeout(800);
      }
      const text = (await page.locator("body").innerText()).toLowerCase();
      for (const t of texts) check(text.includes(t.toLowerCase()), `${v.name}: raid ${scene} shows "${t}"`);
      if (scene === "gate-open" && !v.mobile) check(text.includes("cross to dustbowl"), `${v.name}: raid gate-open — the F hint names the gate`);
      if (scene === "final") check(/\b[1-9]\b/.test(await page.locator("body").innerText()), `${v.name}: raid final — the last-seconds count`);
      check(errors.length === 0, `${v.name}: raid ${scene} — no page errors${errors.length ? ` (${errors[0]})` : ""}`);
      await shot(page, `raid-${scene}`, v);
      await page.close();
    }
    await ctx.close();
  }
}
await browser.close();
server?.stop();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
