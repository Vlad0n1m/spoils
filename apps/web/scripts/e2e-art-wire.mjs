#!/usr/bin/env node
/**
 * ART-WIRE E2E and screenshots (docs/HEX_WORLD_PLAN.md, ART-WIRE): the hex world art in the lobby, in a headless
 * browser, desktop 1440×900 and a phone held sideways 844×390 (touch).
 *   1. the World panel's map on a fixed world (SEAL_T4: every T4 sealed, an event on every open T2+ hex):
 *      every open hex draws its tier's plate (lib/hex-art.ts HEX_PLATE, an SVG pattern), a sealed hex stays
 *      grey with no plate (HW §12.2), only the open tiers' plates are defined, the Camp draws its plate, the
 *      plates and the event / boss icons load (no broken picture), the lobby card's preview loads no plate and
 *      no boss (flat fills, event icons only), the tile sheet: Mill Creek's plate, an event line's resource
 *      icon, a sealed T4's grey thumbnail with no T4 plate fetched; no <form>;
 *   1b. the same map with a T4 open (SEAL_ONE_T4: 3,-2 open, -2,-1 sealed): the T4 plate draws and loads, all
 *      seven event kinds and the boss are pictures, the open T4's sheet shows the T4 plate, the sealed T4's sheet
 *      stays grey although its tier's plate is on the page;
 *   2. Guild · Base: the base's picture follows the level (Lv 3 → the stockade) and a worn base look replaces
 *      it (Lv 8 wearing Iron Fortress); a sleeping base (Lv 5, no oil) is dimmed, an awake one is not; the
 *      base-look slot shows each look's picture; no <form>;
 *   3. the raid's World tab (/dev/hex-raid?scene=world, the shared <HexMap>): open hexes on plates, sealed grey,
 *      every picture loads;
 *   4. the event yards at the raid's zoom (/dev/yard-art, each of the 7 kinds, a phone at 1.5×), drawn by the raid's
 *      own mount (yard-art.ts mountYardSprites): the pictures of yardScene() load, the ground draws at its middle and
 *      its round edge is clear, the decals draw (water, crash, convoy), oil: the pumpjack draws and nothing covers
 *      the fence line;
 *   5. the lobby at rest renders no frame each vsync (a phone; style recalcs a second against the frame rate, with a
 *      positive control: an IntersectionObserver on every link while the hero breathes must show one), nor with the
 *      World panel open.
 * The run checks its own count (EXPECTED): a scenario dropped or cut short is a FAIL, not a shorter green run.
 * The signed-in player, the guild, the base and the world map are made up in the browser (page.route on /api/me,
 * /api/guild, /api/guild/base, /api/world/* — labels from the rules book, @extract/shared): no account, no
 * password, no game server. Every check runs on every run (no time-of-day branch), so the count is fixed.
 * A page, context or browser closed under a scenario (a crash, the browser killed under memory pressure) is
 * retried once and logged as RETRY; a second close or any other throw is one FAIL naming the scenario, and the
 * run goes on. A kill from outside (SIGTERM, SIGINT, SIGHUP) prints STOP with the scenario it hit.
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

/**
 * `next dev` on a free port with the mock world; resolves with its base URL once /play answers. A port taken
 * between the probe and the listen (another run, another agent) is retried on a new port, twice at most.
 */
async function startServer() {
  if (!process.env.DATABASE_URL) {
    console.error("--serve needs DATABASE_URL (a local test database with the web schema pushed)");
    process.exit(2);
  }
  const env = {
    ...process.env,
    NEXT_PUBLIC_WORLD_API: "mock",
    // Made for this run only, never stored.
    SESSION_SECRET: process.env.SESSION_SECRET ?? randomBytes(32).toString("hex"),
    GAME_SERVER_HMAC_SECRET: process.env.GAME_SERVER_HMAC_SECRET ?? randomBytes(24).toString("hex"),
    NEXT_TELEMETRY_DISABLED: "1",
  };
  for (let attempt = 1; ; attempt++) {
    const port = await freePort();
    const child = spawn(join(webDir, "node_modules/.bin/next"), ["dev", "--port", String(port), "--hostname", "127.0.0.1"], { cwd: webDir, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    // `next dev` runs in its own process group: stop it on any exit, a kill during the first compile included.
    const stop = () => {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        /* gone */
      }
    };
    process.on("exit", stop);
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
    if (up) return { base, stop };
    process.off("exit", stop);
    console.log(`RETRY next dev: port ${port} was taken (EADDRINUSE), trying another`);
  }
}

let failed = 0;
let checks = 0;
let retried = 0;
/** The scenario running now (STOP and BROWSER DISCONNECTED name it); `closing` — the run is ending on purpose. */
let current = null;
let closing = false;
const check = (ok, what) => {
  checks++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
// A kill from outside (a `timeout` wrapper, Ctrl-C) says where it hit; the "exit" hook stops `next dev`.
for (const [sig, n] of [["SIGTERM", 15], ["SIGINT", 2], ["SIGHUP", 1]]) {
  process.on(sig, () => {
    closing = true;
    console.log(`STOP ${sig} during ${current ?? "setup"} (${checks} checks so far, ${failed} failed)`);
    process.exit(128 + n);
  });
}

const server = serve ? await startServer() : null;
const base = server?.base ?? args.find((a) => /^https?:\/\//.test(a)) ?? "http://localhost:3001";
const { chromium } = loadPlaywright();
async function launch() {
  const b = await chromium.launch({ ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  b.on("disconnected", () => {
    if (!closing) console.log(`BROWSER DISCONNECTED during ${current ?? "setup"}`);
  });
  return b;
}
let browser = await launch();
const shared = await import(pathToFileURL(join(webDir, "node_modules/@extract/shared/dist/index.js")).href);
const VIEWS = [
  { name: "desktop-1440x900", viewport: { width: 1440, height: 900 }, mobile: false },
  { name: "phone-844x390", viewport: { width: 844, height: 390 }, mobile: true },
];

/**
 * Runs one scenario. `fn(own)` makes its browser context and hands it to `own`, which closes it whatever happens.
 * A page, context or browser closed under it (a crash; the browser killed under memory pressure — other agents
 * share the Mac) is retried once on a fresh context, on a fresh browser when the old one is gone; the checks of
 * the closed attempt are dropped, so the count stays fixed, and RETRY says what happened. A second close or any
 * other throw is one FAIL naming the scenario; the run goes on to the next one.
 */
async function scenario(label, fn) {
  current = label;
  for (let attempt = 1; ; attempt++) {
    const mark = { checks, failed };
    let ctx = null;
    try {
      await fn((c) => (ctx = c));
      return;
    } catch (e) {
      const msg = String(e?.message ?? e).split("\n")[0];
      const closedUnder = !browser.isConnected() || /has been closed|Target closed|crash/i.test(msg);
      if (closedUnder && attempt === 1 && !closing) {
        retried++;
        checks = mark.checks;
        failed = mark.failed;
        console.log(`RETRY ${label}: ${msg}`);
        if (!browser.isConnected()) browser = await launch();
        continue;
      }
      check(false, `${label}: the scenario threw (${msg})`);
      return;
    } finally {
      await ctx?.close().catch(() => null);
    }
  }
}

/** components/menu/hex-map.tsx SEALED_FILL = lib/hex-art.ts SEALED_HEX.fill: a sealed hex's flat grey. */
const SEALED_FILL = "#1b1f27";
/** lib/hex-art.ts EVENT_ART and BOSS_ART: every event kind's map picture (hex-art.test.ts checks the files). */
const EVENT_ART = {
  oil: "/sprites/hex/event-oil.webp",
  water: "/sprites/hex/event-water.webp",
  convoy: "/sprites/hex/event-convoy.webp",
  scrap: "/sprites/hex/event-scrap.webp",
  crash: "/sprites/hex/event-electronics.webp",
  vault: "/sprites/hex/event-gold.webp",
  lab: "/sprites/hex/event-serum.webp",
};
const BOSS_ART = "/sprites/hex/event-boss.webp";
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

/** GET /api/guild/base of that guild (the rules book's labels; a store with some of every resource, no oil asleep). */
function baseDto(level, lookId, asleep = false) {
  const now = Date.now();
  const store = shared.RESOURCE_KEYS.map((r, i) => {
    const bp = asleep && r === "oil" ? 0 : ([2400, 900, 700, 1300, 650, 400, 300][i] ?? 0);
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
    power: { asleep, label: shared.poweredLabel(asleep ? 0 : 2400, level), hint: null },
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

/** The tier sealed whole on the first fixed world (a tier with no open tile): its plate is never fetched (HW §12.2). */
const SEALED_TIER = 4;
/** The fixed worlds: the first seals every T4; the second seals only -2,-1 of the two T4 the level-2 set opens, so
 *  3,-2 is an open T4 and -2,-1 a sealed one on the map (-1,3 touches no open tile, so the map leaves it out). */
const SEAL_T4 = (t) => t.tier === SEALED_TIER;
const SEAL_ONE_T4 = (t) => t.key === "-2,-1";

/**
 * GET /api/world/hex of a fixed world on layout TILE.LAYOUT_ID: the tiles open at level 2 and Mill Creek (1,0),
 * less the tiles `sealed(t)` seals, an event on every open T2+ hex (a
 * kind not yet on this map first, so a map with every tier open draws all seven; then the tier's kinds in turn;
 * active then planned), a live boss on every other one. The real tile schedule gives the wipes; nothing here
 * depends on the time of day.
 */
function artWorldHex(sealed) {
  const now = Date.now();
  const layout = shared.hexLayout(shared.TILE.LAYOUT_ID);
  const open = new Set([...shared.openTiles(2, now, layout), "1,0"]);
  const used = new Set();
  let n = 0;
  const tiles = layout.tiles.map((t) => {
    const c = shared.tileCycleNow(t.phase, now);
    const isOpen = open.has(t.key) && !sealed(t);
    const dto = { k: t.key, open: isOpen, closesAfterWipe: false, reopenEmpty: false, cyc: c.cycle, wipeAt: c.wipeAt, entry: t.tier === 1 ? (isOpen ? "open" : null) : null, load: isOpen ? 2 : 0, full: false, events: [] };
    if (isOpen && t.tier >= 2) {
      const kinds = Object.keys(shared.RES_EVENTS.KINDS).filter((k) => shared.RES_EVENTS.KINDS[k].tiers.includes(t.tier));
      const kind = kinds.find((k) => !used.has(k)) ?? kinds[n % kinds.length];
      used.add(kind);
      const active = n % 2 === 0;
      dto.events.push(active ? { kind, state: "active", startsAt: now - 5 * 60_000, endsAt: now + 10 * 60_000, left: 3 } : { kind, state: "planned", startsAt: now + 6 * 60_000, endsAt: now + 20 * 60_000 });
      if (n % 2 === 1) dto.boss = { kind: t.tier === 2 ? "warden" : "foreman", state: "alive" };
      n++;
    }
    return dto;
  });
  return { serverId: "eu1", layoutId: layout.id, protocolV: 2, serverTime: now, level: 2, players: 120, capacity: 500, tiles };
}

/** The live world API answered by artWorldHex(sealed) (the lobby asks for it with ?world=live). */
async function routeWorld(ctx, sealed) {
  await ctx.route("**/api/client-config", (r) => r.fulfill({ json: { features: { hex: true, chat: false, territory: false, events: [] }, rulesVersion: "e2e", protocolV: 2 } }));
  await ctx.route("**/api/world/servers", (r) => r.fulfill({ json: [{ id: "eu1", name: "EU-1", region: "Europe", players: 120, capacity: 500, status: "open" }] }));
  await ctx.route("**/api/world/servers/me", (r) => r.fulfill({ json: { selected: "eu1", recommended: "eu1", guildmates: {}, friends: {} } }));
  await ctx.route((u) => u.pathname === "/api/world/hex", (r) => r.fulfill({ json: artWorldHex(sealed) }));
  await ctx.route("**/api/world/hex/me", (r) => r.fulfill({ json: { party: [], guild: {} } }));
}

/**
 * A browser context of a signed-in player past the first raid; `guild` adds the guild and its base. `anon`: nobody
 * signed in (the server's own /api/me: no session) — the top bar shows its Register / Sign in links.
 */
async function contextFor(v, guild, anon = false) {
  const ctx = await browser.newContext({ viewport: v.viewport, deviceScaleFactor: v.mobile ? 2 : 1, isMobile: v.mobile, hasTouch: v.mobile });
  ctx.on("page", (p) => p.on("crash", () => console.log(`CRASH ${p.url()}`)));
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
  if (anon) return ctx;
  await ctx.route("**/api/me", (r) => r.fulfill({ json: { user, restricted: false } }));
  await ctx.route("**/api/me/world", (r) => r.fulfill({ json: { serverTime: Date.now(), activeEntry: null, lastRaid: null, firstRaidDue: false } }));
  const stash = { credits: 0, xp: 0, level: 12, matchesPlayed: 9, starterClaimed: true, uniques: [], stacks: {}, active: null, draft: null, autosellMult: 1 };
  await ctx.route("**/api/stash", (r) => r.fulfill({ json: stash }));
  if (guild) {
    await ctx.route("**/api/guild", (r) => r.fulfill({ json: guildState(guild.level, guild.look) }));
    await ctx.route("**/api/guild/base**", (r) => r.fulfill({ json: baseDto(guild.level, guild.look, guild.asleep === true) }));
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

/** Click hex `key` on the full map (its centre: the SVG <g> has no box of its own to click). */
async function selectHex(page, dialog, key) {
  const t = dialog.locator(`[data-hex="${key}"][role="button"]`);
  await t.scrollIntoViewIfNeeded().catch(() => null);
  const b = await t.boundingBox();
  if (b) await page.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await page.waitForTimeout(800);
}

/** Plates on a map SVG: patterns defined, open hexes plated, sealed hexes grey (as the World panel's check). */
async function plates(svg) {
  return svg.evaluate((el, grey) => {
    const pats = [...el.querySelectorAll("pattern[id^='hex-plate-'] image")].map((i) => i.getAttribute("href"));
    const plateOf = (h) => [...h.querySelectorAll("polygon")].map((p) => /url\(#hex-plate-t(\d)\)/.exec(p.getAttribute("fill") ?? "")?.[1]).find(Boolean);
    const hexes = [...el.querySelectorAll("[data-hex]")];
    const open = hexes.filter((h) => !h.hasAttribute("data-sealed"));
    const sealed = hexes.filter((h) => h.hasAttribute("data-sealed"));
    return {
      pats,
      hexes: hexes.length,
      open: open.length,
      openPlated: open.filter((h) => plateOf(h)).length,
      openTiers: [...new Set(open.map(plateOf).filter(Boolean))].sort(),
      sealed: sealed.length,
      sealedPlated: sealed.filter((h) => plateOf(h)).length,
      sealedGrey: sealed.filter((h) => h.querySelector(`polygon[fill="${grey}"]`)).length,
      events: [...el.querySelectorAll("image")].map((i) => i.getAttribute("href")).filter((h) => h && !h.includes("/hex-")),
      camp: [...el.querySelectorAll("polygon")].some((p) => p.getAttribute("fill") === "url(#hex-plate-camp)"),
    };
  }, SEALED_FILL);
}

/** Open the lobby on the fixed world `sealed` (SEAL_T4, SEAL_ONE_T4); `requested` collects every request's URL. */
async function lobbyMap(ctx, sealed) {
  await routeWorld(ctx, sealed);
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const requested = [];
  page.on("request", (r) => requested.push(r.url()));
  await page.goto(`${base}/play?world=live`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  await page.waitForSelector('svg[aria-label="World map preview"]', { state: "attached", timeout: 120_000 }).catch(() => null);
  await page.waitForTimeout(1500);
  return { page, errors, requested };
}

async function openFullMap(page) {
  const card = page.locator('section[aria-label="World"]:visible');
  await card.getByRole("button", { name: /Open map|World map/ }).first().click();
  const dialog = page.locator('[role="dialog"]');
  const svg = dialog.locator('svg[aria-label="World map"]');
  await svg.waitFor({ state: "attached", timeout: 30_000 });
  return { dialog, svg };
}

/** The selected tile sheet's thumbnail: "plate" with its picture, or "sealed". */
async function sheetThumb(dialog) {
  return dialog.locator("aside [data-sheet-thumb]").evaluateAll((els) => els.map((e) => ({ kind: e.getAttribute("data-sheet-thumb"), src: e.getAttribute("src"), w: e.naturalWidth ?? 0 })));
}

const T4_KEYS = shared.hexLayout(shared.TILE.LAYOUT_ID).tiles.filter((t) => t.tier === 4).map((t) => t.key);

for (const v of VIEWS) {
  // 1. The World panel's map, every T4 sealed.
  await scenario(`${v.name}: world map, T${SEALED_TIER} sealed`, async (own) => {
    const ctx = own(await contextFor(v, null));
    const { page, errors, requested } = await lobbyMap(ctx, SEAL_T4);
    const preview = requested.filter((u) => /\/sprites\/hex\//.test(u)).map((u) => new URL(u).pathname);
    check(
      preview.length >= 1 && preview.every((u) => /^\/sprites\/hex\/event-[a-z]+\.webp$/.test(u) && !u.includes("boss")),
      `${v.name}: the lobby card's preview loads no plate and no boss, only event icons (${[...new Set(preview)].join(", ")})`,
    );
    await shot(page, "lobby-world-card", v);

    const { dialog, svg } = await openFullMap(page);
    const g = await plates(svg);
    check(!g.openTiers.includes(String(SEALED_TIER)), `${v.name}: the fixed world has no open T${SEALED_TIER} (${g.openTiers.join(", ")})`);
    check(g.open > 0 && g.openPlated === g.open, `${v.name}: every open hex draws its plate (${g.openPlated}/${g.open})`);
    check(g.sealed > 0 && g.sealedPlated === 0 && g.sealedGrey === g.sealed, `${v.name}: every sealed hex is grey, no plate (${g.sealedGrey}/${g.sealed} grey, ${g.sealedPlated} plated)`);
    const wantPats = [...g.openTiers.map((t) => `/sprites/hex/hex-t${t}.webp`), "/sprites/hex/hex-camp.webp"];
    check(g.pats.length === wantPats.length && wantPats.every((u) => g.pats.includes(u)), `${v.name}: plate patterns only for the open tiers and the Camp: ${g.pats.join(", ")}`);
    check(g.camp, `${v.name}: the Camp draws its plate`);
    check(g.events.length >= 1 && g.events.every((h) => /^\/sprites\/hex\/event-[a-z]+\.webp$/.test(h)), `${v.name}: events and bosses are pictures (${g.events.length})`);
    const widths = await loaded(page, [...new Set([...g.pats, ...g.events])]);
    check(widths.every((w) => w > 0), `${v.name}: every map picture loads (${widths.join(", ")})`);
    // The selected tile's sheet: the plate thumbnail and the resource icons of its events.
    await selectHex(page, dialog, "1,0");
    const mill = await sheetThumb(dialog);
    check(mill.length === 1 && mill[0].kind === "plate" && /\/sprites\/hex\/hex-t1\.webp$/.test(mill[0].src) && mill[0].w > 0, `${v.name}: the tile sheet shows Mill Creek's T1 plate`);
    check((await page.locator("form").count()) === 0, `${v.name}: no <form>`);
    await shot(page, "world-map", v);
    if (!v.mobile && out) {
      // The map alone, closer: the plates, the scrim, the edges and the icons.
      await svg.screenshot({ path: join(out, `world-map-closeup-${v.name}.jpg`), type: "jpeg", quality: 88 }).catch(() => null);
    }
    // A tile with an event, selected: its sheet's event line shows the resource icon. The fixed world puts an
    // event on every open T2+ hex, so there always is one (a missing one fails, it is never skipped).
    const evKey = await svg.evaluate((el) => {
      for (const h of el.querySelectorAll("[data-hex][role=button]")) if (h.querySelector('image[href*="/sprites/hex/event-"]:not([href*="boss"])')) return h.getAttribute("data-hex");
      return null;
    });
    check(evKey !== null, `${v.name}: an open hex shows an event icon (${evKey})`);
    if (evKey) await selectHex(page, dialog, evKey);
    const res = await dialog.locator("aside li img").evaluateAll((els) => els.map((e) => ({ src: e.getAttribute("src"), w: e.naturalWidth })));
    check(res.length >= 1 && res.every((i) => /^\/sprites\/res_[a-z]+\.png$/.test(i.src) && i.w > 0), `${v.name}: the event line shows its resource (${res.map((i) => i.src).join(", ")})`);
    await shot(page, "world-map-event", v);
    // A sealed T4 (a tier with no open tile), selected: the sheet's thumbnail is the grey hex, the T4 plate is
    // never fetched — not by the map, not by the sheet.
    const sealedKey = await svg.evaluate(
      (el, keys) => [...el.querySelectorAll("[data-hex][data-sealed][role=button]")].map((h) => h.getAttribute("data-hex")).find((k) => keys.includes(k)) ?? null,
      T4_KEYS,
    );
    if (sealedKey) await selectHex(page, dialog, sealedKey);
    const thumb = await sheetThumb(dialog);
    check(sealedKey !== null && thumb.length === 1 && thumb[0].kind === "sealed", `${v.name}: a sealed T${SEALED_TIER}'s sheet shows the grey hex (${sealedKey}: ${thumb.map((t) => t.kind).join(", ")})`);
    const t4 = requested.filter((u) => u.includes(`/sprites/hex/hex-t${SEALED_TIER}.webp`));
    check(t4.length === 0, `${v.name}: the sealed tier's plate is never fetched (${t4.length})`);
    await shot(page, "world-map-sealed", v);
    check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
  });

  // 1b. The same map with a T4 open (SEAL_ONE_T4: 3,-2 open, -2,-1 sealed): the T4 plate, all seven event kinds
  // (lab is T4 only), the sheets of the open and of the sealed T4.
  await scenario(`${v.name}: world map, T4 open`, async (own) => {
    const ctx = own(await contextFor(v, null));
    const { page, errors } = await lobbyMap(ctx, SEAL_ONE_T4);
    const { dialog, svg } = await openFullMap(page);
    const g = await plates(svg);
    check(g.openTiers.includes("4"), `${v.name} T4 open: the world has an open T4 (${g.openTiers.join(", ")})`);
    check(g.open > 0 && g.openPlated === g.open, `${v.name} T4 open: every open hex draws its plate (${g.openPlated}/${g.open})`);
    check(g.sealed > 0 && g.sealedPlated === 0 && g.sealedGrey === g.sealed, `${v.name} T4 open: every sealed hex is grey, no plate (${g.sealedGrey}/${g.sealed})`);
    const wantPats = ["1", "2", "3", "4"].map((t) => `/sprites/hex/hex-t${t}.webp`).concat("/sprites/hex/hex-camp.webp");
    check(g.pats.length === wantPats.length && wantPats.every((u) => g.pats.includes(u)), `${v.name} T4 open: a plate pattern for every tier and the Camp (${g.pats.join(", ")})`);
    const wantEvents = [...Object.values(EVENT_ART), BOSS_ART];
    const drawn = new Set(g.events);
    check(wantEvents.every((u) => drawn.has(u)) && [...drawn].every((u) => wantEvents.includes(u)), `${v.name} T4 open: all seven event kinds and the boss are pictures (${drawn.size}/${wantEvents.length})`);
    const widths = await loaded(page, [...new Set([...g.pats, ...g.events])]);
    check(widths.length === wantPats.length + wantEvents.length && widths.every((w) => w > 0), `${v.name} T4 open: every map picture loads, the T4 plate too (${widths.join(", ")})`);
    // The open T4's sheet: its plate thumbnail.
    const openKey = await svg.evaluate(
      (el, keys) => [...el.querySelectorAll("[data-hex][role=button]:not([data-sealed])")].map((h) => h.getAttribute("data-hex")).find((k) => keys.includes(k)) ?? null,
      T4_KEYS,
    );
    if (openKey) await selectHex(page, dialog, openKey);
    const open4 = await sheetThumb(dialog);
    check(openKey !== null && open4.length === 1 && open4[0].kind === "plate" && /\/sprites\/hex\/hex-t4\.webp$/.test(open4[0].src) && open4[0].w > 0, `${v.name} T4 open: the open T4's sheet shows the T4 plate (${openKey}: ${open4.map((t) => t.src).join(", ")})`);
    await shot(page, "world-map-t4", v);
    // The sealed T4 next to it: grey, though its tier's plate is on the page.
    const sealedKey = await svg.evaluate(
      (el, keys) => [...el.querySelectorAll("[data-hex][data-sealed][role=button]")].map((h) => h.getAttribute("data-hex")).find((k) => keys.includes(k)) ?? null,
      T4_KEYS,
    );
    if (sealedKey) await selectHex(page, dialog, sealedKey);
    const sealed4 = await sheetThumb(dialog);
    check(sealedKey !== null && sealed4.length === 1 && sealed4[0].kind === "sealed", `${v.name} T4 open: the sealed T4's sheet stays grey (${sealedKey}: ${sealed4.map((t) => t.kind).join(", ")})`);
    check(errors.length === 0, `${v.name} T4 open: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
  });

  // 2. Guild · Base by level, and with a worn base look.
  for (const sc of [
    { level: 3, look: null, name: "base-l3", want: "/sprites/guild/base-l3.webp" },
    { level: 8, look: "gd_base_fortress", name: "base-l8-fortress", want: "/sprites/guild/base_fortress.webp" },
    { level: 5, look: null, asleep: true, name: "base-asleep", want: "/sprites/guild/base-l5.webp" },
  ]) {
    await scenario(`${v.name}: Base ${sc.name}`, async (own) => {
      const ctx = own(await contextFor(v, sc));
      const page = await ctx.newPage();
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${base}/play?panel=guild&tab=base&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      await page.waitForSelector('[aria-label="Base store"]', { state: "attached", timeout: 60_000 }).catch(() => null);
      await page.waitForTimeout(1200);
      // The base's picture, once it has loaded (the first request of a file compiles nothing, but may be slow).
      await page
        .waitForFunction(() => document.getElementById("b-level")?.parentElement?.querySelector("img")?.complete === true, null, { timeout: 15_000 })
        .catch(() => null);
      const art = await page.evaluate(() => {
        const h = document.getElementById("b-level");
        const img = h?.parentElement?.querySelector("img");
        return img ? { src: img.getAttribute("src"), w: img.naturalWidth, alt: img.getAttribute("alt"), shown: img.getBoundingClientRect().width, filter: getComputedStyle(img).filter } : null;
      });
      check(art?.src === sc.want && art.w > 0 && art.shown >= 80, `${v.name}: Lv ${sc.level}${sc.look ? " wearing a base look" : ""}${sc.asleep ? " asleep" : ""} draws ${sc.want} (${art?.src}, ${art?.shown}px)`);
      // Plan §5 п. 704: a sleeping base's picture is dimmed and washed out (BASE_ASLEEP_FILTER), an awake one is not.
      const dimmed = /brightness\(0\.75\)/.test(art?.filter ?? "") && /saturate\(0\.5\)/.test(art?.filter ?? "");
      check(sc.asleep ? dimmed : !dimmed && /^(none|)$/.test((art?.filter ?? "").replace(/\s+/g, "")), `${v.name}: Lv ${sc.level} ${sc.asleep ? "asleep is dimmed" : "awake is not dimmed"} (${art?.filter})`);
      check((await page.locator("form").count()) === 0, `${v.name}: Base tab has no <form>`);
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
    });
  }

  // 3. The raid's World tab (raid-world-map.tsx draws the same <HexMap>) on the dev bench, mock world.
  await scenario(`${v.name}: raid World tab`, async (own) => {
    const ctx = own(await contextFor(v, null));
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${base}/dev/hex-raid?scene=world&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    const ready = await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 }).then(() => true, () => false);
    check(ready, `${v.name}: raid bench — the tile is drawn`);
    await page.waitForTimeout(1200);
    await page.getByRole("tab", { name: "World" }).click().catch(() => null);
    const svg = page.locator('svg[aria-label="World map"]');
    await svg.waitFor({ state: "attached", timeout: 30_000 }).catch(() => null);
    await page.waitForTimeout(1200);
    const g = (await svg.count()) ? await plates(svg) : null;
    check(g !== null && g.open > 0 && g.openPlated === g.open, `${v.name}: raid World tab — every open hex draws its plate (${g?.openPlated}/${g?.open})`);
    check(g !== null && g.sealed > 0 && g.sealedPlated === 0 && g.sealedGrey === g.sealed, `${v.name}: raid World tab — every sealed hex is grey (${g?.sealedGrey}/${g?.sealed})`);
    const wantPats = g ? [...g.openTiers.map((t) => `/sprites/hex/hex-t${t}.webp`), "/sprites/hex/hex-camp.webp"] : [];
    check(g !== null && g.pats.length === wantPats.length && wantPats.every((u) => g.pats.includes(u)), `${v.name}: raid World tab — plates only for the open tiers and the Camp (${g?.pats.join(", ")})`);
    const widths = g ? await loaded(page, [...new Set([...g.pats, ...g.events])]) : [0];
    check(widths.every((w) => w > 0), `${v.name}: raid World tab — every map picture loads (${widths.join(", ")})`);
    check(errors.length === 0, `${v.name}: raid World tab — no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await shot(page, "raid-world", v);
  });
}

// 4. The event yards at the raid's zoom (/dev/yard-art: the real tile ground, the set's solids, yardScene() drawn by
// mountYardSprites as WP-10's YardLayer draws it), a phone held sideways at the renderer's 1.5×. Each yard's pictures
// load; its ground draws at its middle and leaves its round edge clear (the alpha); the decals draw (puddles, the
// crash trail, the tire tracks); oil: the pumpjack draws and nothing reaches the fence line. `probe` renders a world
// rect with the yard's layers and without them and returns their mean per-pixel difference (0–255).
const YARD_KINDS = ["oilfield", "waterworks", "scrapyard", "crash", "vault", "lab", "convoy"];
const YARD_VIEW = { name: "phone-844x390", viewport: { width: 844, height: 390 }, mobile: true };
/** A difference this big is a picture on the ground; under this, nothing is drawn there. */
const DRAWN = 8;
const CLEAR = 1;
for (const kind of YARD_KINDS) {
  await scenario(`yard ${kind}`, async (own) => {
    const ctx = own(await browser.newContext({ viewport: YARD_VIEW.viewport, deviceScaleFactor: 1.5, isMobile: true, hasTouch: true }));
    // The dev overlay's badge stays out of the screenshots (as in contextFor).
    await ctx.addInitScript(() => {
      const add = () => {
        const st = document.createElement("style");
        st.textContent = "nextjs-portal{display:none!important}";
        document.head.appendChild(st);
      };
      if (document.head) add();
      else document.addEventListener("DOMContentLoaded", add);
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${base}/dev/yard-art?kind=${kind}&mode=art&at=centre`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    const ready = await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 }).then(() => true, () => false);
    const d = await page.evaluate(() => {
      const el = document.querySelector("[data-bench-canvas]");
      const y = window.__yard;
      return { sprites: Number(el?.dataset.sprites ?? 0), loaded: Number(el?.dataset.loaded ?? 0), failed: Number(el?.dataset.failed ?? 0), list: y?.list ?? [] };
    });
    check(ready && d.sprites > 0 && d.loaded === d.sprites && d.failed === 0, `yard ${kind}: every picture loads (${d.loaded}/${d.sprites}, ${d.failed} failed)`);
    const probe = (r) => page.evaluate((rect) => window.__yard?.probe(rect) ?? { diff: -1 }, r);
    const g = d.list.find((a) => a.layer === "ground" && a.w >= 1024);
    const mid = g ? await probe({ x: g.x + g.w / 2 - 200, y: g.y + g.h / 2 - 200, w: 400, h: 400 }) : { diff: -1 };
    check(mid.diff > DRAWN, `yard ${kind}: the ground draws at its middle (diff ${mid.diff})`);
    // The decal's corner (inside its box, outside its round edge) is transparent: the generator's yard shows.
    const corner = g ? await probe({ x: g.x + 8, y: g.y + 8, w: 160, h: 160 }) : { diff: -1 };
    check(corner.diff >= 0 && corner.diff < CLEAR, `yard ${kind}: its corner is clear — the soft round edge (diff ${corner.diff})`);
    const decals = d.list.filter((a) => a !== g && a.layer === "ground");
    if (["waterworks", "crash", "convoy"].includes(kind)) {
      // The first decal's middle (a puddle, the trail's first piece, the road's first piece by its gate).
      const a = decals[0];
      const s = a ? Math.min(a.w, a.h) * 0.4 : 0;
      const dd = a ? await probe({ x: a.x + a.w / 2 - s / 2, y: a.y + a.h / 2 - s / 2, w: s, h: s }) : { diff: -1 };
      check(decals.length > 0 && dd.diff > DRAWN, `yard ${kind}: ${decals.length} decals, the first draws (diff ${dd.diff})`);
    }
    if (kind === "oilfield") {
      const prop = d.list.find((a) => a.layer === "prop");
      const pp = prop ? await probe({ x: prop.x + prop.w / 4, y: prop.y + prop.h / 4, w: prop.w / 2, h: prop.h / 2 }) : { diff: -1 };
      check(pp.diff > DRAWN, `yard ${kind}: the pumpjack draws on its silo (diff ${pp.diff})`);
      // The fence line (32 px in from the yard rect, map/hex/site.ts siteBase) along all four sides: the art never
      // covers it, so the generator's fence and its passes stay as they are.
      const r = await page.evaluate(() => window.__yard?.rect ?? null);
      const sides = r
        ? [
            { x: r.x, y: r.y + 16, w: r.w, h: 32 },
            { x: r.x, y: r.y + r.h - 48, w: r.w, h: 32 },
            { x: r.x + 16, y: r.y, w: 32, h: r.h },
            { x: r.x + r.w - 48, y: r.y, w: 32, h: r.h },
          ]
        : [];
      const fence = [];
      for (const sd of sides) fence.push((await probe(sd)).diff);
      check(fence.length === 4 && fence.every((x) => x >= 0 && x < CLEAR), `yard ${kind}: nothing drawn over the fence line (diffs ${fence.join(", ")})`);
    }
    check(errors.length === 0, `yard ${kind}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    if (out) await page.screenshot({ path: join(out, `yard-${kind}-${YARD_VIEW.name}.jpg`), type: "jpeg", quality: 80 });
  });
}

// 5. The lobby at rest renders no frame each vsync (plan §5 п. 715, 720), a phone held sideways, nobody signed in.
// While the hero breathes (a transform animation) any IntersectionObserver with a target — any element, even a hidden
// one — makes Chromium run a main frame each vsync and restyle the whole lobby (ART-finish: measured element by
// element). next/link's viewport prefetch is one: the lobby's own links do not prefetch (lobby-links.test.ts; on
// `next dev` Next never prefetches, so this run cannot see them — art-bench.mjs measures the production build) and
// the hero stands still under a panel. This catches every other observer (and any other cause of a frame each vsync)
// a change brings into the lobby at rest. Counted: the renderer's style recalculations a second (CDP Performance
// RecalcStyleCount) over IDLE_MS, against the display's frame rate (rAF frames in a second, measured first — 60 Hz on
// CI, 120 on a Mac). At rest ~10 a second (timers, React's second tick); a frame each vsync is ~1 per frame. Each run
// proves the probe can see one (the positive control): an observer on every link and button while the hero breathes
// must read near the frame rate — a machine that ran no frames would otherwise pass the budget for nothing. With the
// World panel open the hero stands still, so the same observers make no frame each vsync: the panels' links
// (menu/panels/) may prefetch.
const IDLE_MS = 3000;
/** At rest: under this share of the frame rate. The positive control: over IDLE_SEEN of it. */
const IDLE_BUDGET = 0.4;
const IDLE_SEEN = 0.6;
const IDLE_VIEW = VIEWS.find((v) => v.mobile);
await scenario(`${IDLE_VIEW.name}: lobby idle frames`, async (own) => {
  const v = IDLE_VIEW;
  // Nobody signed in: the top bar's Register / Sign in links are on screen (a player's bar has only the logo, hidden
  // on a phone) — the links that made the frames before ART-finish.
  const ctx = own(await contextFor(v, null, true));
  const { page, errors } = await lobbyMap(ctx, SEAL_T4);
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("Performance.enable");
  const recalcs = async () => {
    const count = async () => (await cdp.send("Performance.getMetrics")).metrics.find((m) => m.name === "RecalcStyleCount")?.value ?? 0;
    const a = await count();
    await page.waitForTimeout(IDLE_MS);
    return ((await count()) - a) / (IDLE_MS / 1000);
  };
  const observeAll = () =>
    page.evaluate(() => {
      window.__idleIo = new IntersectionObserver(() => {});
      for (const el of document.querySelectorAll("a, button")) window.__idleIo.observe(el);
    });
  const unobserve = () => page.evaluate(() => window.__idleIo?.disconnect());
  await page.waitForTimeout(2000);
  const hz = await page.evaluate(
    () =>
      new Promise((res) => {
        let n = 0;
        const t0 = performance.now();
        const f = (t) => {
          n++;
          if (t - t0 < 1000) requestAnimationFrame(f);
          else res(n);
        };
        requestAnimationFrame(f);
      }),
  );
  await page.waitForTimeout(1000);
  const rest = await recalcs();
  check(hz >= 20 && rest < IDLE_BUDGET * hz, `${v.name}: the lobby at rest renders no frame each vsync (${rest.toFixed(1)} style recalcs/s at ${hz} Hz, budget ${(IDLE_BUDGET * hz).toFixed(0)})`);
  await observeAll();
  const seen = await recalcs();
  await unobserve();
  check(seen > IDLE_SEEN * hz, `${v.name}: the probe sees a frame each vsync when one runs — an observer on every link while the hero breathes (${seen.toFixed(1)}/s at ${hz} Hz)`);
  // The World panel's full map over the lobby; the first tap wakes the audio engine, which bakes for a few seconds.
  await openFullMap(page);
  await page.waitForTimeout(8000);
  const open = await recalcs();
  await observeAll();
  const openSeen = await recalcs();
  await unobserve();
  check(
    open < IDLE_BUDGET * hz && openSeen < IDLE_BUDGET * hz,
    `${v.name}: the World panel open — the hero stands still, no frame each vsync, an observer on every link or not (${open.toFixed(1)} / ${openSeen.toFixed(1)} per s)`,
  );
  check(errors.length === 0, `${v.name}: lobby idle frames — no page errors${errors.length ? ` (${errors[0]})` : ""}`);
});

/**
 * The run's fixed count: per view 15 (world map, T4 sealed) + 9 (T4 open) + 4 + 5 + 4 (Base: Lv 3, Lv 8 with its
 * look, asleep) + 6 (raid World tab); the yards 7 × 4 + 3 (decals) + 2 (oil); the lobby's idle frames 4. A scenario
 * dropped or cut short shows as a FAIL here, not as a shorter green run.
 */
const EXPECTED = VIEWS.length * (15 + 9 + 4 + 5 + 4 + 6) + YARD_KINDS.length * 4 + 3 + 2 + 4;
closing = true;
current = null;
await browser.close();
server?.stop();
check(checks === EXPECTED, `the run made its ${EXPECTED} checks (${checks})`);
console.log(
  failed
    ? `\n${failed} of ${checks} check(s) failed${retried ? ` (${retried} scenario(s) retried after a closed page)` : ""}`
    : `\nall ${checks} checks passed${retried ? ` (${retried} scenario(s) retried after a closed page)` : ""}`,
);
process.exit(failed ? 1 : 0);
