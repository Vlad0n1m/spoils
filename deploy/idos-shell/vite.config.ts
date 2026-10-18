import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vite";
import webTailwind from "../../apps/web/tailwind.config";
import { shellGameServerUrl } from "./game-server-url";

/**
 * SPOILS iDos Games client (docs/IDOS_EDITION.md §3.2): the same lobby and PixiJS client as spoils.gg
 * (apps/web), built as a static bundle that iDos hosts on the Title host (https://<titleid>.idos.games;
 * the test copy under /v/<build>/). One product: it talks to the main server, the API at
 * VITE_SPOILS_API_URL (default https://spoils.gg) and the game server at VITE_SPOILS_GAME_SERVER_URL
 * (default wss://game.spoils.gg). The main server must list the Title in IDOS_TITLE_IDS (CORS, Bearer
 * sessions, /api/idos/*), and the Title's Blockchain.IframeConnectHosts must allow both hosts.
 * Hex world (HW §5.4): VITE_SPOILS_GAME_SERVER_URL is the bare origin of the world server's hosts, never a
 * host path — the client joins `${origin}/h1` … `/h4b` from the join answer (game-server-url.ts; the build
 * refuses a path, a non-ws URL and ws:// to a public host). One hostname for all hosts of a world server, so
 * IframeConnectHosts does not change when hosts or colours do; a second world server has its own hostname, which
 * the client gets from /api/game-server?world= (GAME_SERVER_URL_BY_WORLD) — this value is eu1's fallback.
 *
 *   npm run build:zip            # dist/ + build.zip for spoils.gg / game.spoils.gg, Titles 8YECHSD4(-DEV)
 *   VITE_SPOILS_API_URL=http://localhost:3001 VITE_SPOILS_GAME_SERVER_URL=ws://localhost:2567 npm run build
 *
 * Not part of the pnpm workspace (own npm, own lockfile); React, Pixi, Colyseus and @extract/shared
 * resolve from apps/web/node_modules, so run `pnpm install` at the repo root first.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "../../apps/web");
const webSrc = path.join(web, "src");
/** @extract/shared as the bundle reads it (the workspace link resolves to its real path: dist/, or src/ in dev). */
const shared = path.resolve(here, "../../packages/shared") + path.sep;
const webRequire = createRequire(path.join(web, "package.json"));

const env = (k: string, fallback = "") => process.env[k]?.trim() || fallback;
const apiUrl = env("VITE_SPOILS_API_URL", "https://spoils.gg");
const gameServerUrlRaw = env("VITE_SPOILS_GAME_SERVER_URL", "wss://game.spoils.gg");
const titleIds = env("VITE_IDOS_TITLE_IDS", "8YECHSD4 8YECHSD4-DEV").split(/\s+/).filter(Boolean);

/**
 * process.env of the web app's client code: the public game server and site URLs, plus the client
 * context NEXT_PUBLIC_SPOILS_SHELL=idos (apps/web lib/edition.ts inIdosClient: wallet connect becomes
 * a link to spoils.gg, iDos blocks wallet hosts). Not a product switch. Anything else reads as unset.
 */
const clientEnv = (gameServerUrl: string): Record<string, string> => ({
  NODE_ENV: "production",
  NEXT_PUBLIC_SPOILS_SHELL: "idos",
  NEXT_PUBLIC_GAME_SERVER_URL: gameServerUrl,
  NEXT_PUBLIC_SITE_URL: apiUrl,
});

/**
 * The app addresses its public files absolutely ("/sprites/x.png"); the iDos test copy is served
 * under /v/<build>/, so they become relative, which also works at the live root:
 * - JS string literals and inline-style url(/…) → "./sprites/x.png" (resolved against the page) — in the web's
 *   source and in @extract/shared, whose catalogs name files too (guild-designs.ts base looks, economy.ts sprays;
 *   ART-finish, plan §5 п. 711). A path that reaches the client at run time from an API answer (a guild's worn
 *   base look) is made relative by apps/web lib/hex-art.ts publicArt; scripts/ci/idos-shell.mjs checks that the
 *   bundle keeps no absolute literal;
 * - Tailwind classes like bg-[url('/lobby/bg.webp')] stay as written in the source (Tailwind builds
 *   their CSS from the files on disk, so the class name must not change); in the emitted CSS, which
 *   sits in assets/, their url(/lobby/…) becomes url(../lobby/…).
 */
function relativePublicPaths(): Plugin {
  const dirs = "sprites|lobby|sfx|landing";
  const literal = new RegExp(`(?<!\\[url\\()(["'\`])\\/(${dirs})\\/`, "g");
  const inlineUrl = new RegExp(`(?<!\\[)url\\(\\/(${dirs})\\/`, "g");
  const cssUrl = new RegExp(`url\\((["']?)\\/(${dirs})\\/`, "g");
  return {
    name: "spoils-relative-public-paths",
    enforce: "pre",
    transform(code, id) {
      if (!(id.startsWith(webSrc) || id.startsWith(shared)) || !/\.(tsx?|jsx?|mjs)$/.test(id.split("?")[0]!)) return null;
      const out = code.replace(literal, "$1./$2/").replace(inlineUrl, "url(./$1/");
      return out === code ? null : { code: out, map: null };
    },
    generateBundle(_options, bundle) {
      for (const file of Object.values(bundle)) {
        if (file.type === "asset" && file.fileName.endsWith(".css") && typeof file.source === "string") {
          file.source = file.source.replace(cssUrl, "url($1../$2/");
        }
      }
    },
  };
}

/**
 * The web's public/ also holds files only its Next pages use (the landing video loop and poster, the
 * Open Graph images). The shell never shows them, and iDos counts every version's bytes against the
 * publisher's storage quota, so they are dropped from the bundle (about 7 MB of 26).
 */
function dropWebOnlyPublicFiles(): Plugin {
  // The build's own outDir (`vite build --outDir dist-art`: the browser check's test build, scripts/ci/idos-shell-art.mjs).
  let outDir = path.join(here, "dist");
  return {
    name: "spoils-drop-web-only-public-files",
    apply: "build",
    configResolved(c) {
      outDir = path.resolve(c.root, c.build.outDir);
    },
    closeBundle() {
      for (const p of ["landing", "og.jpg", "feature-extract.png"]) rmSync(path.join(outDir, p), { recursive: true, force: true });
    },
  };
}

export default defineConfig(({ command }) => {
  if (command === "build" && (!apiUrl || !gameServerUrlRaw || titleIds.length === 0)) {
    throw new Error("Set VITE_SPOILS_API_URL, VITE_SPOILS_GAME_SERVER_URL and VITE_IDOS_TITLE_IDS (see vite.config.ts).");
  }
  const game = shellGameServerUrl(gameServerUrlRaw, command === "build");
  if ("problem" in game) throw new Error(game.problem);
  const gameServerUrl = game.url;
  return {
    base: "./",
    publicDir: path.join(web, "public"),
    resolve: {
      alias: [
        { find: /^@\//, replacement: `${webSrc}/` },
        { find: /^next\/link$/, replacement: path.join(here, "src/shims/next-link.tsx") },
        { find: /^next\/navigation$/, replacement: path.join(here, "src/shims/next-navigation.ts") },
        // One React for the shell and the app's components.
        { find: /^react$/, replacement: path.dirname(webRequire.resolve("react/package.json")) },
        { find: /^react\/(.*)$/, replacement: `${path.dirname(webRequire.resolve("react/package.json"))}/$1` },
        { find: /^react-dom$/, replacement: path.dirname(webRequire.resolve("react-dom/package.json")) },
        { find: /^react-dom\/(.*)$/, replacement: `${path.dirname(webRequire.resolve("react-dom/package.json"))}/$1` },
      ],
    },
    define: {
      "process.env": JSON.stringify(clientEnv(gameServerUrl)),
      __SPOILS_API_URL__: JSON.stringify(apiUrl),
      __SPOILS_TITLE_IDS__: JSON.stringify(titleIds),
    },
    oxc: { jsx: { runtime: "automatic", importSource: "react" } },
    css: {
      postcss: {
        plugins: [
          webRequire("tailwindcss")({ ...webTailwind, content: [`${webSrc}/**/*.{js,ts,jsx,tsx,mdx}`] }),
          webRequire("autoprefixer"),
        ],
      },
    },
    plugins: [relativePublicPaths(), dropWebOnlyPublicFiles()],
    // The map worker (game/map-worker.worker.ts) is its own bundle with its own plugins: it carries @extract/shared too.
    worker: { plugins: () => [relativePublicPaths()] },
    server: { fs: { allow: [here, web, path.resolve(here, "../../packages")] } },
    build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 4096 },
  };
});
