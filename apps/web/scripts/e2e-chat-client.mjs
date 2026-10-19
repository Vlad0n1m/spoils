#!/usr/bin/env node
/**
 * WP-14 client E2E (docs/HEX_WORLD_PLAN.md WP-14; HW §11.1 «Лента в рейде», §11.6 UI чата): the raid ticker and the
 * Guild panel's chat in a headless browser — PC 1440×900 and a phone held sideways 844×390 (touch; upright the game
 * asks to rotate the phone).
 *   1. Guild panel → Chat (signed in, a member; /api/me, /api/guild and /api/chat/poll answered in the browser): the
 *      Guild channel in place with its lines and the input, no <form>; the polls report the Guild channel as read
 *      (`seen=guild:…`), its new lines too; on PC the dock left open on Global stays in view beside the panel, so its
 *      new Global line is read as well (no badge); on a phone Global (not on screen) is not. On PC the audio popover
 *      outside a raid (the site top bar's, on /alpha) has no `World feed in raid` row — that is the raid HUD's.
 *   2. Just joined: the first answers have no guild channel (the server's cached context) and the next poll hangs —
 *      the pane says `Loading guild chat…`, never `Join a guild…`, and asks again at once: the guild lines show long
 *      before the hanging poll would end.
 *   3. Phone, the keyboard up (visualViewport shrunk in the page, a grey block drawn where the keyboard would be): the
 *      pane becomes a sheet over the visible part, the input above the keyboard.
 *   4. The raid ticker on /dev/hex-raid (the real HUD; lines put on the ticker through the dev hook
 *      `window.__spoilsTicker`): 3 lines on PC, 1 on a phone, small and translucent, in the top part of the screen;
 *      W's merged revision («×2», same id) replaces its line; the in-raid settings popover holds `World feed in raid`,
 *      and Off takes the feed line away while the room's own line stays.
 * The made-up account needs no password and no game server. Screenshots (--out, JPEG): guild-chat, guild-chat-joining,
 * guild-chat-keyboard (phones), raid-ticker, raid-ticker-switch — each with the view's name.
 *
 * Usage:
 *   DATABASE_URL=postgresql://localhost:5432/<test db with the web schema> node apps/web/scripts/e2e-chat-client.mjs --serve [--out docs/screens/wp-14]
 *   node apps/web/scripts/e2e-chat-client.mjs http://localhost:3001 [--out docs/screens/wp-14]
 * playwright-core is not a dependency of web: PLAYWRIGHT_CORE=<dir with node_modules/playwright-core>, CHROMIUM=<path>
 * picks the browser binary (as in e2e-world-lobby.mjs).
 */
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

/** `next dev` on a free port; resolves with its base URL once /play answers. */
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
const browser = await chromium.launch({ ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}), args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
// Phones only sideways: upright the game asks to rotate (components/rotate-overlay.tsx).
const VIEWS = [
  { name: "desktop-1440x900", viewport: { width: 1440, height: 900 }, mobile: false, kb: 0 },
  { name: "phone-844x390", viewport: { width: 844, height: 390 }, mobile: true, kb: 170 },
];
let failed = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};
async function shot(page, name, v) {
  if (out) await page.screenshot({ path: join(out, `${name}-${v.name}.jpg`), type: "jpeg", quality: 82 });
}

// ---------------------------------------------------------------------------- the made-up member and their chat

const NOW = Date.now();
const G = "g:eu1";
const GUILD_ID = "00000000-0000-4000-8000-0000000c4a71";
const GK = `guild:${GUILD_ID}`;
const FEED = "sys:eu1";
const msg = (id, nick, text, agoS, extra = {}) => ({ id, rev: id, kind: "msg", nick, tag: "RKS", text, at: NOW - agoS * 1000, ...extra });
const GUILD_LINES = [
  { id: 101, rev: 101, kind: "system", nick: "", tag: null, text: "E2E joined", at: NOW - 900_000 },
  msg(102, "Vexa", "anyone up for Red Mesa? oil pump at :05", 600, { verified: true }),
  msg(103, "Brick", "in. bring meds, standings at spoils.gg/season", 540),
  msg(104, "E2E", "omw, 2 min", 420, { mine: true }),
  msg(105, "Vexa", "pump is contested, come from the north gate", 120, { verified: true }),
];
const GLOBAL_LINES = [msg(201, "Rook", "gg on Ridgeback", 300, { tag: null }), msg(202, "Nyx", "lf2m T3", 60, { tag: "ABC" })];
const FEED_LINES = [{ id: 301, rev: 301, kind: "feed", nick: "", tag: "RKS", text: "[RKS] base reached level 3", at: NOW - 200_000, feed: "base_level" }];
const write = { ok: true };
const info = (withGuild) => ({
  channels: [
    { key: G, kind: "global", write, slow: null },
    ...(withGuild ? [{ key: GK, kind: "guild", write, slow: null, mod: true }] : []),
    { key: FEED, kind: "feed", write: { ok: false, why: "feed" }, slow: null },
  ],
  feedHideName: false,
  guest: false,
});
const LINES = { [G]: GLOBAL_LINES, [GK]: GUILD_LINES, [FEED]: FEED_LINES };

const member = (nickname, role, presence, extra = {}) => ({ nickname, level: 12, role, presence, party: null, partyRoom: false, you: false, joinedAt: NOW - 86_400_000 * 9, verified: false, ...extra });
const GUILD_STATE = {
  serverTime: NOW,
  guild: {
    name: "Rust Kings",
    tag: "RKS",
    look: { tagColor: null, tagFrame: null, emblem: null, flag: null, banner: null, extractAnim: null, baseLook: null },
    description: "Oil, then home.",
    joinMode: "open",
    createdAt: NOW - 86_400_000 * 20,
    myRole: "member",
    members: [member("Vexa", "leader", "menu", { verified: true }), member("Brick", "officer", "raid"), member("E2E", "member", "menu", { you: true })],
    maxMembers: 30,
    invited: [],
    requests: [],
    unread: 0,
    seats: { main: 3, recruits: 0, label: "3/30" },
    baseLevel: 3,
    baseLabel: "Level 3",
    officersLabel: "1/3 officers",
    officerRoom: true,
    pending: [],
    season: { myPoints: 0, hasPoints: false, rosterLocked: false, final: false, leaveLabel: "Leave", disbandLocked: false, leaveBlocked: null },
  },
  invites: [],
  requests: [],
  cooldownUntil: null,
  pendingCreate: null,
  verified: false,
  limits: { maxMembers: 30, maxRequests: 5, createUsdCents: 1000, nameMax: 24, tagMax: 4, descriptionMax: 200 },
};

/**
 * A signed-in member's context. `guildFrom` — the first poll request whose answer lists the guild channel (2 and up:
 * the server's cached context still has none before it, and the poll before it hangs `hangMs`, as a long-poll does).
 */
async function memberContext(v, { guildFrom = 1, hangMs = 20_000 } = {}) {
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
    // The on-screen keyboard, simulated: visualViewport shrinks by `px` and a grey block stands where the keys would be.
    const real = window.visualViewport;
    if (real) {
      const fake = new EventTarget();
      let kb = 0;
      Object.defineProperty(fake, "height", { get: () => real.height - kb });
      Object.defineProperty(fake, "width", { get: () => real.width });
      Object.defineProperty(fake, "offsetTop", { get: () => 0 });
      Object.defineProperty(fake, "offsetLeft", { get: () => 0 });
      Object.defineProperty(fake, "scale", { get: () => 1 });
      Object.defineProperty(window, "visualViewport", { get: () => fake, configurable: true });
      window.__kb = (px) => {
        kb = px;
        let el = document.getElementById("e2e-kb");
        if (!el) {
          el = document.createElement("div");
          el.id = "e2e-kb";
          el.style.cssText = "position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#4b4f58;color:#d7dae0;font:600 14px sans-serif;display:flex;align-items:center;justify-content:center;pointer-events:none";
          el.textContent = "on-screen keyboard";
          document.body.appendChild(el);
        }
        el.style.height = `${px}px`;
        el.style.display = px > 0 ? "flex" : "none";
        fake.dispatchEvent(new Event("resize"));
      };
    }
  });
  await ctx.route("**/api/world/status", async (r) => {
    try {
      const res = await r.fetch();
      const body = await res.json().catch(() => null);
      await r.fulfill({ response: res, json: body && typeof body === "object" ? { ...body, online: true } : body });
    } catch {
      /* the context closed meanwhile */
    }
  });
  const user = { id: "00000000-0000-4000-8000-00000000e214", email: "", nickname: "E2E", balanceCents: "0", depositAddress: "", isGuest: false };
  await ctx.route("**/api/me", (r) => r.fulfill({ json: { user, restricted: false } }));
  await ctx.route("**/api/me/world", (r) => r.fulfill({ json: { serverTime: Date.now(), activeEntry: null, lastRaid: null, firstRaidDue: false } }));
  const stash = { credits: 0, xp: 0, level: 12, matchesPlayed: 9, starterClaimed: true, uniques: [], stacks: {}, active: null, draft: null, autosellMult: 1 };
  await ctx.route("**/api/stash", (r) => r.fulfill({ json: stash }));
  await ctx.route((u) => u.pathname === "/api/guild", (r) => r.fulfill({ json: { ...GUILD_STATE, serverTime: Date.now() } }));
  const polls = [];
  const lines = Object.fromEntries(Object.entries(LINES).map(([k, ls]) => [k, [...ls]]));
  await ctx.route((u) => u.pathname === "/api/chat/poll", async (r) => {
    const url = new URL(r.request().url());
    const n = polls.length + 1;
    const after = new Map(
      (url.searchParams.get("after") ?? "")
        .split(",")
        .filter(Boolean)
        .map((p) => {
          const at = p.lastIndexOf("@");
          return [p.slice(0, at), Number(p.slice(at + 1))];
        }),
    );
    polls.push({ n, at: Date.now(), seen: url.searchParams.get("seen"), after: url.searchParams.get("after") });
    const withGuild = n >= guildFrom;
    const keys = info(withGuild).channels.map((c) => c.key);
    const channels = {};
    let news = false;
    for (const k of keys) {
      const all = lines[k] ?? [];
      const top = all.length ? all[all.length - 1].rev : 0;
      const a = after.has(k) ? after.get(k) : -1;
      const page = a < 0 ? all : all.filter((l) => l.rev > a);
      channels[k] = { lines: page, cursor: Math.max(a, top) };
      if (a < 0 || page.length > 0) news = true;
    }
    const answer = { serverTime: Date.now(), channels, info: info(withGuild) };
    // Nothing new: a long-poll waits (until the client aborts it); the stale list before the guild came hangs longest.
    const wait = news ? 0 : n < guildFrom ? hangMs : 3_000;
    if (wait) await new Promise((res) => setTimeout(res, wait));
    try {
      await r.fulfill({ json: answer });
    } catch {
      /* aborted by the client (repoll, stop) */
    }
  });
  /** A new line in channel `k` (the next poll brings it). */
  const say = (k, line) => lines[k].push(line);
  return { ctx, polls, say };
}

/** Opens the Guild panel on its Chat tab (`inPlace` — from the menu, no page load); resolves with the pane. */
async function openGuildChat(page, inPlace = false) {
  if (inPlace) {
    await page.getByRole("button", { name: "Guild", exact: true }).first().click();
    await page.getByRole("tab", { name: /^Chat$/i }).first().click();
  } else {
    await page.goto(`${base}/play?panel=guild&tab=chat`, { waitUntil: "domcontentloaded", timeout: 180_000 });
  }
  const pane = page.locator('section[aria-label="Guild chat"]');
  await pane.waitFor({ state: "visible", timeout: 120_000 });
  return pane;
}

for (const v of VIEWS) {
  // 1. The Guild panel's Chat tab: the Guild channel in place.
  {
    const { ctx, polls, say } = await memberContext(v);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    if (!v.mobile) {
      // Outside a raid the site's top bar (components/top-bar.tsx) mounts the same audio popover as the raid HUD:
      // `World feed in raid` is a raid row only (in the lobby the dock's Chat settings hold the switch).
      await page.goto(`${base}/alpha`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      const siteButton = page.locator('button[aria-label="Audio settings"]:visible').first();
      await siteButton.waitFor({ state: "visible", timeout: 120_000 });
      const siteAudio = page.locator('[role="dialog"][aria-label="Audio settings"]');
      // The page is server-rendered: a click before React hydrates the top bar does nothing — click until it opens.
      let siteOpen = false;
      for (let i = 0; i < 60 && !siteOpen; i++) {
        if ((await siteButton.getAttribute("aria-expanded")) !== "true") await siteButton.click();
        siteOpen = await siteAudio.waitFor({ state: "visible", timeout: 1_000 }).then(() => true, () => false);
      }
      check(siteOpen && (await siteAudio.getByLabel("Master").count()) > 0, `${v.name}: outside a raid — the audio popover opens`);
      check(siteOpen && (await siteAudio.getByLabel("World feed in raid").count()) === 0, `${v.name}: outside a raid — the audio popover has no World feed in raid row`);
      // The PC dock open on Global first, then the panel over it (the dock stays open under the panel's dim).
      await page.goto(`${base}/play`, { waitUntil: "domcontentloaded", timeout: 180_000 });
      const open = page.getByRole("button", { name: "Open chat" });
      await open.waitFor({ state: "visible", timeout: 120_000 });
      await open.click();
      await page.getByRole("tab", { name: /Global/ }).first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(1_500);
    }
    const pane = await openGuildChat(page, !v.mobile);
    await pane.getByText("pump is contested, come from the north gate").waitFor({ state: "visible", timeout: 30_000 });
    const text = await pane.innerText();
    check(text.includes("anyone up for Red Mesa") && text.includes("bring meds"), `${v.name}: Guild chat shows the guild's lines`);
    check(!text.includes("gg on Ridgeback"), `${v.name}: Guild chat shows only the Guild channel`);
    // In-app links are the dock's buttons here too (the pane sits outside the dock's OpenLink provider: chat-dock.tsx).
    check((await pane.getByRole("button", { name: "Season", exact: true }).count()) === 1, `${v.name}: Guild chat draws spoils.gg/season as an in-app button`);
    check((await pane.locator("input").count()) === 1, `${v.name}: Guild chat has its input`);
    check((await page.locator("form").count()) === 0, `${v.name}: no <form>`);
    const box = await pane.boundingBox();
    check(!!box && box.height >= 200, `${v.name}: the pane has room for the lines (${Math.round(box?.height ?? 0)} px)`);
    await page.waitForTimeout(2_500);
    check(polls.some((p) => p.seen?.includes(`${GK}@105`)), `${v.name}: polls report the Guild channel as read (seen=${GK}@105)`);
    // New lines in Global and Guild while the pane is up.
    say(G, msg(203, "Rook", "anyone selling oil?", 1, { tag: null }));
    say(GK, msg(106, "Brick", "at the gate", 1));
    await pane.getByText("at the gate").waitFor({ state: "visible", timeout: 15_000 });
    await page.waitForTimeout(2_500);
    const seenAll = polls.map((p) => p.seen ?? "").join(" ");
    check(seenAll.includes(`${GK}@106`), `${v.name}: the Guild line that came while the pane was up is reported read`);
    if (!v.mobile) {
      // PC: the open dock stays in view at the bottom left beside the panel — its Global tab is read too, no badge.
      check(seenAll.includes(`${G}@203`), `${v.name}: the open dock's Global, in view beside the panel, is reported read`);
      const badge = await page.locator('section[aria-label="Chat"] [role="tab"]', { hasText: "Global" }).innerText();
      check(!/\d/.test(badge), `${v.name}: no unread badge on the Global tab in view (${badge.replace(/\s+/g, " ")})`);
    } else {
      // A phone: the drawer is closed, Global is not on screen — not reported read.
      check(!seenAll.includes(`${G}@203`), `${v.name}: Global, not on screen, is not reported read`);
    }
    await shot(page, "guild-chat", v);
    check(errors.length === 0, `${v.name}: no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }

  // 2. Just joined, and no NOTIFY reached this web process (the fallback; with it the waiting poll answers at once —
  //    chat-db.test.ts): no guild channel in the first answers, the next long-poll hangs on the stale list (as long as
  //    CHAT.POLL.WAIT_MAX_MS). The pane asks again every CHAT.CACHE.CHANNELS_MS (10 s) while it waits.
  {
    const HANG = 25_000;
    const { ctx, polls } = await memberContext(v, { guildFrom: 3, hangMs: HANG });
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const t0 = Date.now();
    const pane = await openGuildChat(page);
    const loading = await page
      .waitForFunction(() => document.querySelector('section[aria-label="Guild chat"]')?.textContent?.includes("Loading guild chat"), null, { timeout: 20_000 })
      .then(() => true, () => false);
    check(loading, `${v.name}: joining — the pane says Loading guild chat…`);
    check(!(await pane.innerText()).includes("Join a guild"), `${v.name}: joining — never «Join a guild»`);
    // Timed from the pane waiting (not from t0: the dev server's first compile of /play can take seconds on a busy Mac).
    const t1 = Date.now();
    await shot(page, "guild-chat-joining", v);
    const came = await pane
      .getByText("pump is contested")
      .waitFor({ state: "visible", timeout: HANG + 5_000 })
      .then(() => true, () => false);
    const dt = Date.now() - t1;
    check(
      came && dt < 14_000,
      `${v.name}: joining — the guild's lines show ${Math.round(dt / 1000)} s after the pane waits (${Math.round((Date.now() - t0) / 1000)} s after opening), not after the ${HANG / 1000} s poll`,
    );
    check(polls.length >= 3, `${v.name}: joining — the client asked again (${polls.length} polls)`);
    check(errors.length === 0, `${v.name}: joining — no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }

  // 3. A phone with the keyboard up: the pane follows the visible viewport, the input above the keys.
  if (v.mobile) {
    const { ctx } = await memberContext(v);
    const page = await ctx.newPage();
    const pane = await openGuildChat(page);
    await pane.getByText("pump is contested").waitFor({ state: "visible", timeout: 30_000 });
    const input = pane.locator("input");
    await input.focus();
    await page.evaluate((px) => window.__kb(px), v.kb);
    await page.waitForTimeout(400);
    const visibleH = v.viewport.height - v.kb;
    const ib = await input.boundingBox();
    const pb = await pane.boundingBox();
    check(!!ib && ib.y + ib.height <= visibleH + 1, `${v.name}: keyboard up — the input sits above the keyboard (bottom ${Math.round((ib?.y ?? 0) + (ib?.height ?? 0))} ≤ ${visibleH})`);
    check(!!pb && Math.abs(pb.height - visibleH) <= 2 && pb.y <= 1, `${v.name}: keyboard up — the pane fills the visible part (${Math.round(pb?.height ?? 0)} px of ${visibleH})`);
    check(await input.evaluate((el) => el === document.activeElement), `${v.name}: keyboard up — the input keeps the focus`);
    await input.fill("on my way");
    await shot(page, "guild-chat-keyboard", v);
    await page.evaluate(() => window.__kb(0));
    await page.waitForTimeout(300);
    const back = await pane.evaluate((el) => getComputedStyle(el).position);
    check(back !== "fixed", `${v.name}: keyboard down — the pane is back in the panel`);
    await ctx.close();
  }

  // 4. The raid ticker on the dev bench.
  {
    const { ctx } = await memberContext(v);
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${base}/dev/hex-raid?scene=t2&world=mock`, { waitUntil: "domcontentloaded", timeout: 180_000 });
    const ready = await page.waitForSelector("[data-bench-canvas][data-ready='1']", { state: "attached", timeout: 120_000 }).then(() => true, () => false);
    check(ready, `${v.name}: raid bench drawn`);
    await page.waitForTimeout(1_200);
    await page.waitForFunction(() => Boolean(window.__spoilsTicker), null, { timeout: 20_000 });
    await page.evaluate(() =>
      window.__spoilsTicker.push([
        { k: "boss_killed", t: "[RKS] Vexa killed the Warden on Ridgeback (T2)", i: 501 },
        { k: "base_level", t: "[ABC] base reached level 3", i: 502 },
        { k: "airdrop", t: "Supply drop incoming" },
      ]),
    );
    await page.waitForTimeout(300);
    const lines = page.locator('[aria-label="World feed"] p');
    const n = await lines.count();
    check(n === (v.mobile ? 1 : 3), `${v.name}: ticker shows ${v.mobile ? "one line" : "three lines"} (${n})`);
    // W merged a second kill into the first line: the same line, its text replaced.
    await page.evaluate(() => window.__spoilsTicker.push([{ k: "boss_killed", t: "[RKS] Vexa killed the Warden on Ridgeback (T2) ×2", i: 501 }]));
    await page.waitForTimeout(200);
    const texts = await lines.allInnerTexts();
    check(texts[0]?.endsWith("×2") && texts.filter((t) => t.includes("killed the Warden")).length === 1, `${v.name}: the merged «×2» replaces its line (${texts.join(" | ")})`);
    const look = await lines.first().evaluate((el) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      // The rendered size: the computed font-size ignores the ancestors' transforms (hud.tsx scales the stack on touch);
      // the width ratio gives their scale (offsetWidth is whole pixels, so the wide side keeps the error small).
      const scale = el.offsetWidth > 0 ? r.width / el.offsetWidth : 1;
      return { bottom: r.bottom, h: r.height, w: r.width, font: parseFloat(cs.fontSize) * scale, lh: cs.lineHeight, bg: cs.backgroundColor, border: cs.borderTopWidth, pe: cs.pointerEvents };
    });
    const vh = v.viewport.height;
    check(look.bottom < vh * 0.42, `${v.name}: the ticker stays in the top part, off the raider in the middle (bottom ${Math.round(look.bottom)} of ${vh})`);
    check(look.pe === "none", `${v.name}: the ticker takes no taps`);
    const alpha = Number(/rgba?\([^)]*,\s*([\d.]+)\)/.exec(look.bg)?.[1] ?? 1);
    check(alpha <= 0.4 && (look.border === "0px" || look.border === ""), `${v.name}: translucent, no frame (bg ${look.bg})`);
    if (v.mobile)
      check(
        look.font >= 11.5 && look.font <= 13.5 && look.h >= 13 && look.h <= 17,
        `${v.name}: phone — a small line, HW §11.7 (${look.font.toFixed(1)} px text and ${look.h.toFixed(1)} px tall as rendered; CSS line-height ${look.lh})`,
      );
    await shot(page, "raid-ticker", v);
    // The in-raid settings popover: `World feed in raid`; Off takes the feed line away, the room's line stays.
    await page.evaluate(() => window.__spoilsTicker.clear());
    await page.evaluate(() =>
      window.__spoilsTicker.push([
        { k: "season_top3", t: "[XYZ] moved to #2 in Season 1", i: 503 },
        { k: "boss_awake", t: "Boss is awake" },
      ]),
    );
    await page.locator('button[aria-label="Audio settings"]:visible').first().click();
    const sw = page.getByLabel("World feed in raid");
    const has = await sw.waitFor({ state: "visible", timeout: 10_000 }).then(() => true, () => false);
    check(has, `${v.name}: the in-raid settings popover holds World feed in raid`);
    // The popover fits the screen (a phone held sideways is shorter than it: it scrolls inside, the page does not).
    const pop = await page.locator('[role="dialog"][aria-label="Audio settings"]').boundingBox();
    check(!!pop && pop.y >= 0 && pop.y + pop.height <= v.viewport.height + 1, `${v.name}: the settings popover stays on screen (${Math.round(pop?.y ?? 0)}–${Math.round((pop?.y ?? 0) + (pop?.height ?? 0))} of ${v.viewport.height})`);
    if (has) {
      check(await sw.isChecked(), `${v.name}: World feed in raid is On by default`);
      await sw.uncheck();
      await page.waitForTimeout(200);
      check(await page.evaluate(() => window.scrollY === 0 && document.scrollingElement.scrollTop === 0), `${v.name}: reaching the switch does not scroll the raid screen`);
      const left = await lines.allInnerTexts();
      check(!left.some((t) => t.includes("moved to #2")), `${v.name}: Off — the feed line leaves the ticker`);
      check(left.includes("Boss is awake"), `${v.name}: Off — the room's own line stays`);
      await shot(page, "raid-ticker-switch", v);
      await sw.check();
    }
    check(errors.length === 0, `${v.name}: raid — no page errors${errors.length ? ` (${errors[0]})` : ""}`);
    await ctx.close();
  }
}
await browser.close();
server?.stop();
console.log(failed ? `${failed} check(s) failed` : "all checks passed");
process.exit(failed ? 1 : 0);
