// CI step "idos shell" (WP-17): the iDos shell (deploy/idos-shell) lives outside the pnpm workspace (own npm,
// own lockfile), so `pnpm typecheck` and the package tests never see it. This step:
//   1. installs its dependencies from its lockfile (`npm ci`) when it has no node_modules yet;
//   2. typechecks it with the web code it bundles (tsconfig.check.json: `@/` → apps/web/src, React from the web);
//   3. checks that the build refuses a game server URL with a host path (wss://game.spoils.gg/h1, HW §5.4);
//   4. builds it as for iDos (the defaults of vite.config.ts) and checks the bundle: the maintenance banner and its
//      /api/maintenance poll are in, the game server base is the bare wss://game.spoils.gg (never with /hN), the
//      web-only public files are dropped, no public file is addressed absolutely (the test copy lives under /v/<build>/).
// Needs `pnpm install` at the root first (React, Pixi, Colyseus and @extract/shared come from apps/web) and a
// shared build (pnpm shared:build). Writes deploy/idos-shell/dist (gitignored), as `npm run build` does.
//
//   node scripts/ci/idos-shell.mjs          exit 0 = OK
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const dir = path.join(root, "deploy/idos-shell");
const bin = (name) => path.join(dir, "node_modules/.bin", name);

function fail(msg) {
  console.error(`idos shell: ${msg}`);
  process.exit(1);
}
function run(cmd, args, env = {}) {
  const r = spawnSync(cmd, args, { cwd: dir, encoding: "utf8", env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}
function must(what, r) {
  if (r.code !== 0) fail(`${what} failed (exit ${r.code}):\n${r.out.slice(-4000)}`);
  console.log(`ok   ${what}`);
}

if (!existsSync(path.join(root, "apps/web/node_modules"))) fail("apps/web/node_modules missing: run pnpm install at the repository root first");
if (!existsSync(path.join(root, "packages/shared/dist/index.js"))) fail("packages/shared/dist missing: run pnpm shared:build first");

// The release env of vite.config.ts comes from its own defaults, never from this machine.
const clean = { VITE_SPOILS_API_URL: "", VITE_SPOILS_GAME_SERVER_URL: "", VITE_IDOS_TITLE_IDS: "" };

if (!existsSync(path.join(dir, "node_modules"))) must("npm ci (deploy/idos-shell/package-lock.json)", run("npm", ["ci", "--no-audit", "--no-fund"]));
must("typecheck (tsconfig.check.json: the shell and the web code it bundles)", run(bin("tsc"), ["-p", "tsconfig.check.json", "--noEmit"]));

for (const bad of ["wss://game.spoils.gg/h1", "https://game.spoils.gg", "ws://game.spoils.gg"]) {
  const r = run(bin("vite"), ["build", "--logLevel", "error"], { ...clean, VITE_SPOILS_GAME_SERVER_URL: bad });
  if (r.code === 0) fail(`the build accepted VITE_SPOILS_GAME_SERVER_URL=${bad}`);
  if (!/VITE_SPOILS_GAME_SERVER_URL must/.test(r.out)) fail(`the build with ${bad} failed for another reason:\n${r.out.slice(-2000)}`);
  console.log(`ok   the build refuses VITE_SPOILS_GAME_SERVER_URL=${bad}`);
}

must("vite build (iDos defaults)", run(bin("vite"), ["build", "--logLevel", "warn"], clean));

const dist = path.join(dir, "dist");
if (!existsSync(path.join(dist, "index.html"))) fail("dist/index.html missing");
const js = readdirSync(path.join(dist, "assets"))
  .filter((f) => f.endsWith(".js"))
  .map((f) => readFileSync(path.join(dist, "assets", f), "utf8"))
  .join("\n");
const checks = [
  ["the maintenance banner polls /api/maintenance", js.includes("/api/maintenance")],
  ["the banner's deploying line is in", js.includes("The world is updating. Drops reopen soon.")],
  // process.env of the client (vite define): NEXT_PUBLIC_GAME_SERVER_URL:`wss://game.spoils.gg` (any quotes).
  ["the game server base is the bare wss://game.spoils.gg", /NEXT_PUBLIC_GAME_SERVER_URL["'`]?:["'`]wss:\/\/game\.spoils\.gg["'`]/.test(js)],
  ["no host path baked into the base (wss://game.spoils.gg/h…)", !/wss:\/\/game\.spoils\.gg\/h\d/.test(js)],
  ["the web-only public files are dropped (landing/, og.jpg)", !existsSync(path.join(dist, "landing")) && !existsSync(path.join(dist, "og.jpg"))],
  // The test copy is served under /v/<build>/: an absolute "/sprites/…" would miss there (vite.config.ts
  // relativePublicPaths; Tailwind's bg-[url('/…')] class names stay as written, their CSS is rewritten).
  ["no absolute public file path left in the JS", !/(?<!\[url\()["'`]\/(sprites|lobby|sfx|landing)\//.test(js)],
  ["the shared catalogs' pictures are relative (base looks, sprays)", js.includes("./sprites/guild/base_fortress.webp") && js.includes("./sprites/sprays/sp-cr-skull.png")],
];
for (const [what, ok] of checks) {
  if (!ok) fail(`bundle: ${what} — NOT`);
  console.log(`ok   bundle: ${what}`);
}
let bytes = 0;
const walk = (p) => {
  for (const f of readdirSync(p)) {
    const q = path.join(p, f);
    const s = statSync(q);
    if (s.isDirectory()) walk(q);
    else bytes += s.size;
  }
};
walk(dist);
console.log(`ok   dist ${(bytes / 1024 / 1024).toFixed(1)} MB`);
