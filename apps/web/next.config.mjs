import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { apkDownloadHeaders, securityHeaders } from "./src/lib/security-headers.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../..");
// Next.js only auto-loads apps/web/.env — load monorepo root .env so one file at repo root works
loadEnv({ path: path.join(repoRoot, ".env") });
loadEnv({ path: path.join(repoRoot, ".env.local"), override: true });
loadEnv({ path: path.join(here, ".env"), override: true });
loadEnv({ path: path.join(here, ".env.local"), override: true });

/**
 * One build for every client (spoils.gg, the Android APK, the iDos shell). iDos embedding (frame-ancestors,
 * CORS and Bearer sessions for the shell origins, /api/idos/*) is configured at RUNTIME from
 * IDOS_TITLE_IDS / IDOS_FRAME_ANCESTORS (middleware.ts, lib/edition-frame.mjs), never at build time.
 */
/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  /** Trace workspace deps into `.next/standalone` (required for Docker / monorepo). */
  outputFileTracingRoot: path.join(here, "../.."),
  reactStrictMode: true,
  /** pixi.js v8 uses async sub-chunks; transpiling avoids flaky dev chunk loads (pnpm/Next HMR). */
  transpilePackages: ["@extract/shared", "pixi.js"],
  experimental: {
    serverActions: {
      bodySizeLimit: "1mb",
    },
  },
  // The app never uses next/image: no optimizer endpoint to attack (security audit, sharp/AVIF advisories).
  images: { unoptimized: true },
  // `next dev` only (ignored by builds): the live local stands (scripts/load/hex-live.mts, docs/OPERATIONS.md) keep
  // every compiled route — by default dev drops a route idle for 60 s or past 5 entries, and the recompile stalls the
  // host's calls past their timeouts.
  ...(process.env.NEXT_DEV_KEEP_ROUTES === "1" ? { onDemandEntries: { maxInactiveAge: 4 * 3_600_000, pagesBufferLength: 500 } } : {}),
  async headers() {
    return [...securityHeaders(process.env), ...apkDownloadHeaders()];
  },
};

export default nextConfig;
