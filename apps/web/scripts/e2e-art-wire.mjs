#!/usr/bin/env node
/**
 * ART-WIRE E2E and screenshots (docs/HEX_WORLD_PLAN.md, ART-WIRE): the hex world art in the lobby, in a headless
 * browser, desktop 1440×900 and a phone held sideways 844×390 (touch).
 *   1. the World panel's map: every open hex draws its tier's plate (lib/hex-art.ts HEX_PLATE, an SVG pattern),
 *      a sealed hex stays grey with no plate (HW §12.2), only the open tiers' plates are defined, the Camp
 *      draws its plate, the plates and the event / boss icons load (no broken picture), the lobby card's
 *      preview loads no plate (flat fills: the lobby's first load stays light), no <form>;
 *   2. Guild · Base: the base's picture follows the level (Lv 3 → the stockade) and a worn base look replaces
 *      it (Lv 8 wearing Iron Fortress); the base-look slot shows each look's picture; no <form>.
 * The signed-in player, the guild and the base are made up in the browser (page.route on /api/me, /api/guild,
 * /api/guild/base — labels from the rules book, @extract/shared): no account, no password, no game server.
 *
 * Usage:
 *   node apps/web/scripts/e2e-art-wire.mjs --serve [--out docs/screens/art-wire]   # starts `next dev`, needs DATABASE_URL
 *   node apps/web/scripts/e2e-art-wire.mjs http://localhost:3001 [--out docs/screens/art-wire]
 * PLAYWRIGHT_CORE=<dir with node_modules/playwright-core>, CHROMIUM=<browser binary> as in e2e-world-lobby.mjs.
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const serve = args.includes("--serve");
const outIdx = args.indexOf("--out");
const out = outIdx >= 0 ? args[outIdx + 1] : null;
const webDir = join(dirname(fileURLToPath(import.meta.url)), "..");
if (out) mkdirSync(out, { recursive: true });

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

/** `next dev` on a free port with the mock world; resolves with its base URL once /play answers. */
async function startServer() {
  if (!process.env.DATABASE_URL) {
    console.error("--serve needs DATABASE_URL (a local test database with the web schema pushed)");
    process.exit(2);
  }
  const port = await freePort();
  const env = {
    ...process.env,
    NEXT_PUBLIC_WORLD_API: "mock",
    // Made for this run only, never stored.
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

const TAG = "RUST";
const user = { id: "00000000-0000-4000-8000-00000000a7a1", email: "", nickname: "E2E", balanceCents: "0", depositAddress: "", isGuest: false };
const NO_LOOK = { tagColor: null, tagFrame: null, emblem: null, flag: null, banner: null, extractAnim: null, baseLook: null };

/** The guild's look wearing `lookId` in the base-look slot (as lib/guild/cosmetics.ts builds it). */
function lookOf(lookId) {
  const d = lookId ? shared.guildDesign(lookId) : null;
  return { ...NO_LOOK, tagColor: "#ff7a50", baseLook: d ? { name: d.name, icon: d.art === false ? null : (d.icon ?? null) } : null };
}

/** GET /api/guild for a leader of [RUST] at `level`. */
function guildState(level, lookId) {
  const now = Date.now();
  const members = ["E2E", "Kestrel", "ozzy_b"].map((nickname, i) => ({
    nickname, level: 12 - i * 3, role: i === 0 ? "leader" : i === 1 ? "officer" : "member", presence: "menu", party: null, partyRoom: false,
    you: i === 0, joinedAt: now - 9 * 86_400_000, verified: i < 2, recruit: null,
  }));
  return {
    serverTime: now,
    guild: {
      name: "Rust Rats", tag: TAG, look: lookOf(lookId), description: "", joinMode: "open", createdAt: now - 20 * 86_400_000, myRole: "leader",
      members, maxMembers: 20, invited: [], requests: [], unread: 0,
      seats: { main: members.length, recruits: 0, label: shared.seatsLabel(members.length, 0) },
      baseLevel: level, baseLabel: shared.baseLevelLabel(level), officersLabel: shared.officersLabel(1, level), officerRoom: true, pending: [],
      season: { myPoints: 0, hasPoints: false, rosterLocked: false, final: false, leaveLabel: "", disbandLocked: false, leaveBlocked: null },
    },
    invites: [], requests: [], cooldownUntil: null, pendingCreate: null, verified: true,
    limits: { maxMembers: 20, maxRequests: 5, createUsdCents: 0, nameMax: 24, tagMax: 4, descriptionMax: 200 },
  };
}

/** GET /api/guild/base of that guild (the rules book's labels; a store with some of every resource). */
function baseDto(level, lookId) {
  const now = Date.now();
  const store = shared.RESOURCE_KEYS.map((r, i) => {
    const bp = [2400, 900, 700, 1300, 650, 400, 300][i] ?? 0;
    return { resource: r, name: shared.RESOURCE_NAME[r], bp, label: shared.bpLabel(bp), released: i < 4 };
  });
  const total = store.reduce((s, r) => s + r.bp, 0);
  const to = Math.min(shared.BASE.MAX_LEVEL, level + 1);
  const owned = new Set(lookId ? [lookId] : []);
  const slots = shared.guildSlots().map((slot) => ({
    slot,
    label: shared.BASE.UNLOCK_LABEL[shared.BASE.SLOT_UNLOCK[slot]] ?? slot,
    open: shared.slotOpen(slot, level),
    opensLabel: shared.slotOpen(slot, level) ? null : shared.slotOpensLabel(slot),
    worn: slot === "base_look" ? (lookId ?? null) : null,
    designs: shared.slotDesigns(slot).map((d) => ({
      id: d.id, name: d.name, hex: d.hex, hex2: d.hex2 ?? null, pattern: d.pattern ?? null, style: d.style ?? null, glyph: d.glyph ?? null,
      owned: owned.has(d.id), worn: lookId === d.id, usdCents: d.usdCents, off: owned.has(d.id) ? null : shared.designOffLabel(d),
    })),
  }));
  const tier = shared.workshopTier(level);
  return {
    serverTime: now, tag: TAG, level, levelLabel: shared.baseLevelLabel(level), maxLevel: shared.BASE.MAX_LEVEL, myRole: "leader",
    store, totalLabel: shared.bpLabel(total),
    next: level >= shared.BASE.MAX_LEVEL ? null : { to, label: shared.upgradeCostLabel(to, shared.BASE.LEVELS[to - 1].stepBp), gates: [], canUpgrade: false, deny: shared.upgradeDenyLabel("bp"), keepOilLabel: shared.bpLabel(42) },
    power: { asleep: false, label: shared.poweredLabel(2400, level), hint: null },
    ration: { claimable: true, deny: null, kits: [{ ammo: "light", label: "Light ammo × 60 · Bandage × 2" }] },
    storage: { label: shared.storageSlotsLabel(0, level), rows: [], takenLabel: null, canDeposit: true, depositDeny: null, mine: [] },
    cosmetics: {
      canManage: true, look: lookOf(lookId), slots,
      workshop: { tier, label: shared.workshopLabel(tier), feeUsdCents: null, feeLabel: shared.printDenyLabel("fee"), skins: [], members: [{ nickname: "E2E", owns: [] }] },
      orders: [],
    },
    log: [],
  };
}

/** A browser context of a signed-in player past the first raid; `guild` adds the guild and its base. */
async function contextFor(v, guild) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.mobile ? 2 : 1, isMobile: v.mobile, hasTouch: v.mobile });
  await ctx.addInitScript(() => {
    const add = () => {
      const st = document.createElement("style");
      st.textContent = "nextjs-portal{display:none!important}";
      document.head.appendChild(st);
    };
    if (document.head) add();
    else document.addEventListener("DOMContentLoaded", add);
    try {
      localStorage.setItem("spoils.coachDone", "1");
    } catch {
      /* no storage */
    }
  });
  await ctx.route("**/api/world/status", async (r) => {
    try {
      const res = await r.fetch();
      const body = await res.json().catch(() => null);
      await r.fulfill({ response: res, json: body && typeof body === "object" ? { ...body, online: true } : body });
    } catch {
      /* the context closed */
    }
  });
  await ctx.route("**/api/me", (r) => r.fulfill({ json: { user, restricted: false } }));
  await ctx.route("**/api/me/world", (r) => r.fulfill({ json: { serverTime: Date.now(), activeEntry: null, lastRaid: null, firstRaidDue: false } }));
  const stash = { credits: 0, xp: 0, level: 12, matchesPlayed: 9, starterClaimed: true, uniques: [], stacks: {}, active: null, draft: null, autosellMult: 1 };
  await ctx.route("**/api/stash", (r) => r.fulfill({ json: stash }));
  if (guild) {
    await ctx.route("**/api/guild", (r) => r.fulfill({ json: guildState(guild.level, guild.look) }));
    await ctx.route("**/api/guild/base**", (r) => r.fulfill({ json: baseDto(guild.level, guild.look) }));
    await ctx.route("**/api/guild/chat**", (r) => r.fulfill({ json: { serverTime: Date.now(), messages: [], canModerate: true } }));
  }
  return ctx;
}

async function shot(page, name, v) {
  if (out) await page.screenshot({ path: join(out, `${name}-${v.name}.jpg`), type: "jpeg", quality: 84 });
}

/** Natural widths of these pictures as the page loads them (0 = broken). */
async function loaded(page, urls) {
  return page.evaluate(
    (list) =>
      Promise.all(
        list.map(
          (u) =>
            new Promise((res) => {
              const i = new Image();
              i.onload = () => res(i.naturalWidth);
              i.onerror = () => res(0);
              i.src = u;
            }),
        ),
      ),
    urls,
  );
}

for (const v of VIEWS) {
  // 1. The World panel's map.
  {
    const ctx = await contextFor(v, null);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const requested = [];
    page.on("request", (r) => requested.push(r.url()));
    await page.goto(`${base}/play?world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
    await page.waitForTimeout(1500);
    check(!requested.some((u) => /\/sprites\/hex\/hex-(t\d|camp)\.webp/.test(u)), `${v.name}: the lobby card's preview loads no plate`);
    await shot(page, "lobby-world-card", v);

    const card = page.locator('section[aria-label="World"]:visible');
    await card.getByRole("button", { name: /Open map|World map/ }).first().click();
    const dialog = page.locator('[role="dialog"]');
    const svg = dialog.locator('svg[aria-label="World map"]');
    await svg.waitFor({ state: "attached", timeout: 30_000 });
    const g = await svg.evaluate((el) => {
      const pats = [...el.querySelectorAll("pattern[id^='hex-plate-'] image")].map((i) => i.getAttribute("href"));
      const plateOf = (h) => [...h.querySelectorAll("polygon")].map((p) => /url\(#hex-plate-t(\d)\)/.exec(p.getAttribute("fill") ?? "")?.[1]).find(Boolean);
      const isOpen = (h) => !h.hasAttribute("data-sealed");
      const hexes = [...el.querySelectorAll("[data-hex]")];
      const open = hexes.filter(isOpen);
      const sealed = hexes.filter((h) => !isOpen(h));
      const openTiers = [...new Set(open.map(plateOf).filter(Boolean))].sort();
      const events = [...el.querySelectorAll("image")].map((i) => i.getAttribute("href")).filter((h) => h && !h.includes("/hex-"));
      const camp = [...el.querySelectorAll("polygon")].some((p) => p.getAttribute("fill") === "url(#hex-plate-camp)");
      return {
        pats,
        hexes: hexes.length,
        open: open.length,
        openPlated: open.filter((h) => plateOf(h)).length,
        openTiers,
        sealed: sealed.length,
        sealedPlated: sealed.filter((h) => plateOf(h)).length,
        sealedGrey: sealed.filter((h) => h.querySelector('polygon[fill="#1b1f27"]')).length,
        events,
        camp,
      };
    });
    check(g.open > 0 && g.openPlated === g.open, `${v.name}: every open hex draws its plate (${g.openPlated}/${g.open})`);
    check(g.sealed > 0 && g.sealedPlated === 0 && g.sealedGrey === g.sealed, `${v.name}: every sealed hex is grey, no plate (${g.sealedGrey}/${g.sealed} grey, ${g.sealedPlated} plated)`);
    const wantPats = [...g.openTiers.map((t) => `/sprites/hex/hex-t${t}.webp`), "/sprites/hex/hex-camp.webp"];
    check(g.pats.length === wantPats.length && wantPats.every((u) => g.pats.includes(u)), `${v.name}: plate patterns only for the open tiers and the Camp: ${g.pats.join(", ")}`);
    check(g.camp, `${v.name}: the Camp draws its plate`);
    check(g.events.length >= 1 && g.events.every((h) => /^\/sprites\/hex\/event-[a-z]+\.webp$/.test(h)), `${v.name}: events and bosses are pictures (${g.events.length})`);
    const widths = await loaded(page, [...new Set([...g.pats, ...g.events])]);
    check(widths.every((w) => w > 0), `${v.name}: every map picture loads (${widths.join(", ")})`);
    // The selected tile's sheet: the plate thumbnail and the resource icons of its events.
    const target = dialog.locator('[data-hex="1,0"][role="button"]');
    await target.scrollIntoViewIfNeeded().catch(() => null);
    const box = await target.boundingBox();
    if (box) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(800);
    const sheetImgs = await dialog.locator("aside img").evaluateAll((els) => els.map((e) => ({ src: e.getAttribute("src"), w: e.naturalWidth })));
    check(sheetImgs.some((i) => /\/sprites\/hex\/hex-t1\.webp$/.test(i.src) && i.w > 0), `${v.name}: the tile sheet shows Mill Creek's T1 plate`);
    check((await page.locator("form").count()) === 0, `${v.name}: no <form>`);
    await shot(page, "world-map", v);
    if (!v.mobile) {
      // The map alone, closer: the plates, the scrim, the edges and the icons.
      await svg.screenshot({ path: out ? join(out, `world-map-closeup-${v.name}.jpg`) : undefined, type: "jpeg", quality: 88 }).catch(() => null);
    }
    // A tile with an event and a boss, selected: its sheet's event lines show the resource icon.
    const evKey = await svg.evaluate((el) => {
      for (const h of el.querySelectorAll("[data-hex][role=button]")) if (h.querySelector('image[href*="/sprites/hex/event-"]:not([href*="boss"])')) return h.getAttribute("data-hex");
      return null;
    });
    if (evKey) {
      const t = dialog.locator(`[data-hex="${evKey}"][role="button"]`);
      await t.scrollIntoViewIfNeeded().catch(() => null);
      const b = await t.boundingBox();
      if (b) await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
      await page.waitForTimeout(800);
      const res = await dialog.locator("aside li img").evaluateAll((els) => els.map((e) => ({ src: e.getAttribute("src"), w: e.naturalWidth })));
      check(res.length >= 1 && res.every((i) => /^\/sprites\/res_[a-z]+\.png$/.test(i.src) && i.w > 0), `${v.name}: the event line shows its resource (${res.map((i) => i.src).join(", ")})`);
      await shot(page, "world-map-event", v);
    }
    check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }

  // 2. Guild · Base by level, and with a worn base look.
  for (const sc of [
    { level: 3, look: null, name: "base-l3", want: "/sprites/guild/base-l3.webp" },
    { level: 8, look: "gd_base_fortress", name: "base-l8-fortress", want: "/sprites/guild/base_fortress.webp" },
  ]) {
    const ctx = await contextFor(v, sc);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${base}/play?panel=guild&tab=base&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    const sec = page.locator('section[aria-labelledby="b-level"]');
    await page.waitForSelector('[aria-label="Base store"]', { state: "attached", timeout: 60_000 }).catch(() => null);
    await page.waitForTimeout(1200);
    // The base's picture, once it has loaded (the first request of a file compiles nothing, but may be slow).
    await page
      .waitForFunction(() => document.getElementById("b-level")?.parentElement?.querySelector("img")?.complete === true, null, { timeout: 15_000 })
      .catch(() => null);
    const art = await page.evaluate(() => {
      const h = document.getElementById("b-level");
      const img = h?.parentElement?.querySelector("img");
      return img ? { src: img.getAttribute("src"), w: img.naturalWidth, alt: img.getAttribute("alt"), shown: img.getBoundingClientRect().width } : null;
    });
    check(art?.src === sc.want && art.w > 0 && art.shown >= 80, `${v.name}: Lv ${sc.level}${sc.look ? " wearing a base look" : ""} draws ${sc.want} (${art?.src}, ${art?.shown}px)`);
    check((await page.locator("form").count()) === 0, `${v.name}: Base tab has no <form>`);
    void sec;
    await shot(page, sc.name, v);
    if (sc.look) {
      // The looks slot (turn the Base pages until it is on screen: its pictures load lazily).
      const slot = page.locator('[aria-label="Base look slot designs"]');
      for (let i = 0; i < 12; i++) {
        const onScreen = await slot.evaluate((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top < innerHeight && r.bottom > 0;
        });
        if (onScreen) break;
        await page.getByRole("button", { name: "Next page" }).first().click().catch(() => null);
        await page.waitForTimeout(450);
      }
      await page
        .waitForFunction(() => [...document.querySelectorAll('[aria-label="Base look slot designs"] img')].every((i) => i.complete && i.naturalWidth > 0), null, { timeout: 15_000 })
        .catch(() => null);
      const thumbs = await page.evaluate(() =>
        [...document.querySelectorAll('[aria-label="Base look slot designs"] img')].map((i) => ({ src: i.getAttribute("src"), w: i.naturalWidth })),
      );
      check(thumbs.length === 2 && thumbs.every((t) => /\/sprites\/guild\/base_[a-z]+\.webp$/.test(t.src) && t.w > 0), `${v.name}: the base-look slot shows both looks' pictures (${thumbs.map((t) => t.w).join(", ")})`);
      await shot(page, "base-looks", v);
    }
    check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }
}

await browser.close();
server?.stop();
console.log(failed ? `\n${failed} check(s) failed` : "\nall checks passed");
process.exit(failed ? 1 : 0);
