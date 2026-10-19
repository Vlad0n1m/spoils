// The iDos shell's pictures from data, in a browser, on a local build served the way iDos serves its test copy:
// under /v/<build>/ (ART-finish, docs/HEX_WORLD_PLAN.md §5 п. 711). The bundle's public paths must be relative
// (vite.config.ts relativePublicPaths, apps/web lib/hex-art.ts publicArt): an absolute "/sprites/…" asks the
// host's root, which is not the build. Checks, a guild leader at Lv 8 wearing the Iron Fortress look:
//   1. Guild · Base: the base's picture (the worn look: the guild DTO's path, publicArt) loads from the build;
//   2. the base-look slot's pictures (the shared catalog, guild-designs.ts) load from the build;
//   3. Shop · Traders: the kill-feed sprays (the shared catalog, economy.ts) load from the build;
//   4. nothing asked the host's root for a public file (/sprites, /lobby, /sfx).
// No iDos account, no network: the page is the built index.html on 127.0.0.1 under the Title's DEV host name
// (Chromium maps 8yechsd4-dev.idos.games there, so the shell's own Title check passes); every request that is not
// this server's is answered in the browser — the API (VITE_SPOILS_API_URL of the build) by made-up answers, anything
// else (the iDos SDK's hosts) aborted. The shell's sign-in (the iDos SDK) is skipped: once the shell has installed
// its API fetch and shows its sign-in card, the check mounts the game chunk itself, as the shell does after sign-in.
//
// CI (job lobby-e2e, after the art E2E) and locally, one command — it builds its own test copy first:
//   PLAYWRIGHT_CORE=<dir with node_modules/playwright-core> node scripts/ci/idos-shell-art.mjs --build [--out dir]
// --build: `npm ci` in deploy/idos-shell when it has no node_modules, then `vite build --outDir dist-art` with the test
// env (VITE_SPOILS_API_URL=https://api.spoils.test, VITE_SPOILS_GAME_SERVER_URL=ws://127.0.0.1:2567, the Title IDs of
// vite.config.ts), so the release build in dist/ (what gets zipped for iDos) is never a test build. Without --build it
// checks an existing build: dist-art/ when there is one, else dist/ (--dist <dir> to choose; it must have been built
// with VITE_SPOILS_API_URL=<--api>). Needs `pnpm install` and `pnpm shared:build` at the root first.
import { spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const shell = path.join(root, "deploy/idos-shell");
const args = process.argv.slice(2);
const opt = (k, d) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const API = opt("--api", "https://api.spoils.test").replace(/\/+$/, "");
const out = opt("--out", null);
const BUILD = "art-finish";
const HOST = "8yechsd4-dev.idos.games";
const TEST_DIST = path.join(shell, "dist-art");

if (args.includes("--build")) {
  const run = (what, cmd, cmdArgs, env = {}) => {
    const r = spawnSync(cmd, cmdArgs, { cwd: shell, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0) {
      console.error(`${what} failed (exit ${r.status}):\n${`${r.stdout ?? ""}${r.stderr ?? ""}`.slice(-4000)}`);
      process.exit(2);
    }
    console.log(`ok   ${what}`);
  };
  if (!existsSync(path.join(root, "packages/shared/dist/index.js"))) {
    console.error("packages/shared/dist missing: run pnpm shared:build first");
    process.exit(2);
  }
  if (!existsSync(path.join(shell, "node_modules"))) run("npm ci (deploy/idos-shell)", "npm", ["ci", "--no-audit", "--no-fund"]);
  // The test copy's env, never this machine's: the API is answered in the browser, the game server is never dialled.
  run(`vite build --outDir dist-art (API ${API})`, path.join(shell, "node_modules/.bin/vite"), ["build", "--outDir", "dist-art", "--emptyOutDir", "--logLevel", "warn"], {
    VITE_SPOILS_API_URL: API,
    VITE_SPOILS_GAME_SERVER_URL: "ws://127.0.0.1:2567",
    VITE_IDOS_TITLE_IDS: "",
  });
}
const dist = path.resolve(opt("--dist", existsSync(path.join(TEST_DIST, "index.html")) ? TEST_DIST : path.join(shell, "dist")));
if (!existsSync(path.join(dist, "index.html"))) {
  console.error(`no build in ${dist}: run with --build (see the header)`);
  process.exit(2);
}
console.log(`(the build checked: ${path.relative(root, dist)})`);
const assets = readdirSync(path.join(dist, "assets"));
const js = assets.filter((f) => f.endsWith(".js")).map((f) => readFileSync(path.join(dist, "assets", f), "utf8")).join("\n");
if (!js.includes(API)) {
  console.error(`the build's API is not ${API} (run with --build, or pass the --api it was built with)`);
  process.exit(2);
}

function loadPlaywright() {
  for (const from of [process.env.PLAYWRIGHT_CORE, process.cwd(), path.join(root, "apps/web")].filter(Boolean)) {
    try {
      return createRequire(path.join(from, "package.json"))("playwright-core");
    } catch {
      /* next */
    }
  }
  console.error("playwright-core not found: set PLAYWRIGHT_CORE to a directory with node_modules/playwright-core");
  process.exit(2);
}

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".webp": "image/webp", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".json": "application/json", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".webm": "video/webm", ".mp4": "video/mp4" };
/** Requests that reached this server outside /v/<build>/ (an absolute public path would land here). */
const strays = [];
const server = createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  const prefix = `/v/${BUILD}/`;
  if (!url.pathname.startsWith(prefix)) {
    strays.push(url.pathname);
    res.writeHead(404).end();
    return;
  }
  let rel;
  try {
    rel = decodeURIComponent(url.pathname.slice(prefix.length)) || "index.html";
  } catch {
    rel = null; // a malformed %-escape: a 404, not a crash of the check
  }
  const file = rel === null ? null : path.join(dist, rel);
  // Inside the build only (dist + separator: a sibling such as dist-art2/ is not inside dist-art/).
  if (!file || !file.startsWith(dist + path.sep) || !existsSync(file) || !statSync(file).isFile()) {
    res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const origin = `http://${HOST}:${port}`;

let failed = 0;
let checks = 0;
const check = (ok, what) => {
  checks++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failed++;
};

const shared = await import(pathToFileURL(path.join(root, "packages/shared/dist/index.js")).href);
const LOOK = "gd_base_fortress";
const user = { id: "00000000-0000-4000-8000-00000000a7a2", email: "", nickname: "E2E", balanceCents: "0", depositAddress: "", isGuest: false };
const NO_LOOK = { tagColor: null, tagFrame: null, emblem: null, flag: null, banner: null, extractAnim: null, baseLook: null };
// What the server sends (lib/guild/cosmetics.ts): the catalog's path as it is — absolute.
const look = (() => {
  const d = shared.guildDesign(LOOK);
  return { ...NO_LOOK, tagColor: "#ff7a50", baseLook: { name: d.name, icon: d.icon } };
})();
const level = 8;
const now = Date.now();
const members = [{ nickname: "E2E", level: 12, role: "leader", presence: "menu", party: null, partyRoom: false, you: true, joinedAt: now - 9 * 86_400_000, verified: true, recruit: null }];
const guildState = {
  serverTime: now,
  guild: {
    name: "Rust Rats", tag: "RUST", look, description: "", joinMode: "open", createdAt: now - 20 * 86_400_000, myRole: "leader",
    members, maxMembers: 20, invited: [], requests: [], unread: 0,
    seats: { main: 1, recruits: 0, label: shared.seatsLabel(1, 0) },
    baseLevel: level, baseLabel: shared.baseLevelLabel(level), officersLabel: shared.officersLabel(1, level), officerRoom: true, pending: [],
    season: { myPoints: 0, hasPoints: false, rosterLocked: false, final: false, leaveLabel: "", disbandLocked: false, leaveBlocked: null },
  },
  invites: [], requests: [], cooldownUntil: null, pendingCreate: null, verified: true,
  limits: { maxMembers: 20, maxRequests: 5, createUsdCents: 0, nameMax: 24, tagMax: 4, descriptionMax: 200 },
};
const store = shared.RESOURCE_KEYS.map((r, i) => ({ resource: r, name: shared.RESOURCE_NAME[r], bp: 500, label: shared.bpLabel(500), released: i < 4 }));
const slots = shared.guildSlots().map((slot) => ({
  slot,
  label: shared.BASE.UNLOCK_LABEL[shared.BASE.SLOT_UNLOCK[slot]] ?? slot,
  open: shared.slotOpen(slot, level),
  opensLabel: shared.slotOpen(slot, level) ? null : shared.slotOpensLabel(slot),
  worn: slot === "base_look" ? LOOK : null,
  designs: shared.slotDesigns(slot).map((d) => ({
    id: d.id, name: d.name, hex: d.hex, hex2: d.hex2 ?? null, pattern: d.pattern ?? null, style: d.style ?? null, glyph: d.glyph ?? null,
    owned: d.id === LOOK, worn: d.id === LOOK, usdCents: d.usdCents, off: d.id === LOOK ? null : shared.designOffLabel(d),
  })),
}));
const tier = shared.workshopTier(level);
const baseDto = {
  serverTime: now, tag: "RUST", level, levelLabel: shared.baseLevelLabel(level), maxLevel: shared.BASE.MAX_LEVEL, myRole: "leader",
  store, totalLabel: shared.bpLabel(3500), next: null,
  power: { asleep: false, label: shared.poweredLabel(2400, level), hint: null },
  ration: { claimable: true, deny: null, kits: [{ ammo: "light", label: "Light ammo × 60 · Bandage × 2" }] },
  storage: { label: shared.storageSlotsLabel(0, level), rows: [], takenLabel: null, canDeposit: true, depositDeny: null, mine: [] },
  cosmetics: {
    canManage: true, look, slots,
    workshop: { tier, label: shared.workshopLabel(tier), feeUsdCents: null, feeLabel: shared.printDenyLabel("fee"), skins: [], members: [{ nickname: "E2E", owns: [] }] },
    orders: [],
  },
  log: [],
};
const stash = { credits: 5000, xp: 0, level: 12, matchesPlayed: 9, starterClaimed: true, uniques: [], stacks: {}, active: null, draft: null, autosellMult: 1 };
const ANSWERS = {
  "/api/me": { user, restricted: false },
  "/api/me/world": { serverTime: now, activeEntry: null, lastRaid: null, firstRaidDue: false },
  "/api/stash": stash,
  "/api/guild": guildState,
  "/api/guild/base": baseDto,
  "/api/guild/chat": { serverTime: now, messages: [], canModerate: true },
  "/api/client-config": { features: { hex: false, chat: false, territory: false, events: [] }, rulesVersion: "e2e", protocolV: 2 },
};

const { chromium } = loadPlaywright();
const browser = await chromium.launch({
  ...(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {}),
  args: [`--host-resolver-rules=MAP ${HOST} 127.0.0.1`],
});
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
const outside = [];
// Everything that is not this server is answered here: nothing leaves the machine.
await ctx.route("**/*", (r) => {
  const u = new URL(r.request().url());
  if (u.origin === origin) return r.continue();
  if (`${u.protocol}//${u.host}` === API) {
    const body = ANSWERS[u.pathname];
    return body ? r.fulfill({ json: body }) : r.fulfill({ status: 404, json: { error: "not_found" } });
  }
  outside.push(u.host);
  return r.abort();
});
await ctx.addInitScript(() => {
  try {
    localStorage.setItem("spoils.coachDone", "1");
  } catch {
    /* no storage */
  }
});
const page = await ctx.newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
const index = `${origin}/v/${BUILD}/index.html`;

/** Open the shell at `query`, wait for its sign-in card, then mount the game chunk as play() does after sign-in. */
async function mount(query) {
  await page.goto(`${index}${query}`, { waitUntil: "domcontentloaded" });
  await page.getByText("Continue with iDos Games").waitFor({ timeout: 30_000 });
  // The shell's play() loads the chunk through Vite's preload helper, which adds its stylesheet; here both by hand.
  const chunk = assets.find((f) => /^app-[\w-]+\.js$/.test(f));
  const css = assets.filter((f) => /^app-[\w-]+\.css$/.test(f));
  return page.evaluate(
    async ({ src, styles }) => {
      await Promise.all(
        styles.map(
          (href) =>
            new Promise((res) => {
              const l = document.createElement("link");
              l.rel = "stylesheet";
              l.href = href;
              l.onload = l.onerror = () => res(null);
              document.head.appendChild(l);
            }),
        ),
      );
      const m = await import(src);
      if (typeof m.mountGame !== "function") return false;
      m.mountGame(document.getElementById("app"));
      return true;
    },
    { src: `./assets/${chunk}`, styles: css.map((f) => `./assets/${f}`) },
  );
}

const pics = (sel) => page.evaluate((s) => [...document.querySelectorAll(s)].map((i) => ({ src: i.getAttribute("src"), cur: i.currentSrc, w: i.naturalWidth })), sel);

// 1–2. Guild · Base.
check(await mount("?panel=guild&tab=base"), "the game chunk mounts after the sign-in card");
await page.waitForSelector('[aria-label="Base store"]', { state: "attached", timeout: 60_000 }).catch(() => null);
await page.waitForFunction(() => document.getElementById("b-level")?.parentElement?.querySelector("img")?.complete === true, null, { timeout: 20_000 }).catch(() => null);
const baseImg = await page.evaluate(() => {
  const img = document.getElementById("b-level")?.parentElement?.querySelector("img");
  return img ? { src: img.getAttribute("src"), cur: img.currentSrc, w: img.naturalWidth } : null;
});
check(
  !!baseImg && baseImg.src === "./sprites/guild/base_fortress.webp" && baseImg.cur.includes(`/v/${BUILD}/sprites/`) && baseImg.w > 0,
  `Base: the worn look's picture loads from the build (${baseImg?.src} → ${baseImg?.cur}, ${baseImg?.w} px)`,
);
if (out) await page.screenshot({ path: path.join(out, "idos-shell-base-l8-fortress.jpg"), type: "jpeg", quality: 80 });
const slot = page.locator('[aria-label="Base look slot designs"]');
for (let i = 0; i < 12; i++) {
  const onScreen = await slot
    .evaluate(
      (el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.left >= 0 && r.right <= innerWidth && r.top < innerHeight && r.bottom > 0;
      },
      null,
      { timeout: 3_000 },
    )
    .catch(() => false);
  if (onScreen) break;
  await page.getByRole("button", { name: "Next page" }).first().click().catch(() => null);
  await page.waitForTimeout(400);
}
await page.waitForFunction(() => [...document.querySelectorAll('[aria-label="Base look slot designs"] img')].every((i) => i.complete), null, { timeout: 15_000 }).catch(() => null);
const looks = await pics('[aria-label="Base look slot designs"] img');
check(
  looks.length === 2 && looks.every((t) => /^\.\/sprites\/guild\/base_[a-z]+\.webp$/.test(t.src) && t.cur.includes(`/v/${BUILD}/`) && t.w > 0),
  `Base: the look slot's pictures (shared catalog) load from the build (${looks.map((t) => `${t.src} ${t.w}px`).join(", ")})`,
);

// 3. Shop · Traders: the CR cosmetics, sprays among them.
check(await mount("?panel=shop&tab=traders"), "the game chunk mounts again (Shop · Traders)");
await page.waitForFunction(() => [...document.querySelectorAll("img")].some((i) => (i.getAttribute("src") ?? "").includes("sprites/sprays/")), null, { timeout: 30_000 }).catch(() => null);
await page.waitForFunction(() => [...document.querySelectorAll("img")].filter((i) => (i.getAttribute("src") ?? "").includes("sprites/sprays/")).every((i) => i.complete), null, { timeout: 15_000 }).catch(() => null);
const sprays = (await pics("img")).filter((t) => (t.src ?? "").includes("sprites/sprays/"));
const want = shared.crCosmetics().filter((c) => c.kind === "spray").length;
check(
  sprays.length === want && sprays.every((t) => t.src.startsWith("./sprites/sprays/") && t.cur.includes(`/v/${BUILD}/`) && t.w > 0),
  `Traders: every spray's picture (shared catalog) loads from the build (${sprays.length}/${want}: ${sprays.map((t) => t.w).join(", ")})`,
);
if (out) await page.screenshot({ path: path.join(out, "idos-shell-traders.jpg"), type: "jpeg", quality: 80 });

// 4. Nothing asked the host's root for a public file.
const rootAsks = strays.filter((p) => /^\/(sprites|lobby|sfx|landing)\//.test(p));
check(rootAsks.length === 0, `no request for a public file at the host's root (${rootAsks.length}${rootAsks.length ? `: ${[...new Set(rootAsks)].slice(0, 5).join(", ")}` : ""})`);
check(errors.length === 0, `no page errors${errors.length ? ` (${errors[0]})` : ""}`);
console.log(`(answered in the browser, never sent: ${[...new Set(outside)].join(", ") || "nothing"})`);

await browser.close();
server.close();
const EXPECTED = 7;
check(checks === EXPECTED, `the run made its ${EXPECTED} checks (${checks})`);
console.log(failed ? `\n${failed} of ${checks} check(s) failed` : `\nall ${checks} checks passed`);
process.exit(failed ? 1 : 0);
