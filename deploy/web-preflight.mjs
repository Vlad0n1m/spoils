// Boot check of the web container (apps/web/Dockerfile runs it before `node apps/web/server.js`).
// Mirrors productionEnvProblems + the core schema of apps/web/src/lib/env.ts: keep them in sync. Also the
// deploy's own contracts: the replay disk (WP-13), the chat's direct DSN (WP-14) and the game server base
// URLs of the hex world (host paths, HW §5.4).
// Prints variable names only, never values. Exit 1 makes the container refuse to start.
// Tests: deploy/scripts/web-preflight.test.mjs.
import { accessSync, constants, mkdirSync } from "node:fs";

const env = process.env;
const production = env.NODE_ENV === "production";
const set = (k) => typeof env[k] === "string" && env[k].trim() !== "";
const problems = [];
const warnings = [];

if (!set("DATABASE_URL")) problems.push("DATABASE_URL is required");
if (!set("SESSION_SECRET")) problems.push("SESSION_SECRET is required");
else if (env.SESSION_SECRET.trim().length < 32) {
  // lib/session-secret.ts refuses it at runtime too: a short secret makes sessions forgeable.
  (production ? problems : warnings).push("SESSION_SECRET must be at least 32 characters (openssl rand -hex 32)");
}
if ((env.GAME_SERVER_HMAC_SECRET ?? "").length < 16) {
  problems.push("GAME_SERVER_HMAC_SECRET (16+ characters, same as the game server) is required");
}
if (set("SOLANA_RPC_URL")) {
  try {
    new URL(env.SOLANA_RPC_URL);
  } catch {
    problems.push("SOLANA_RPC_URL is not a URL");
  }
}

// Replay chunks on disk (HW §13, WP-13; lib/admin/replay-disk.ts). docker-compose.yml sets REPLAY_DIR only
// together with REPLAY_DISK_BUDGET_GB; a deploy without compose may set it alone.
const replayDir = (env.REPLAY_DIR ?? "").trim();
const budgetRaw = (env.REPLAY_DISK_BUDGET_GB ?? "").trim();
const budgetGb = Number(budgetRaw);
const budgetOk = budgetRaw !== "" && Number.isFinite(budgetGb) && budgetGb > 0; // replayBudgetBytes()
if (replayDir) {
  if (!budgetOk) {
    // Without a budget the emergency purge of unpinned replays (85 %) never runs: only an alert while
    // the disk fills (lib/integrity/replay-pins.ts). WP-13: required in production.
    (production ? problems : warnings).push(
      budgetRaw
        ? "REPLAY_DISK_BUDGET_GB is not a positive number of GB (REPLAY_DIR is set)"
        : "REPLAY_DIR is set without REPLAY_DISK_BUDGET_GB: replays on disk would have no emergency purge (set the budget in GB, or unset REPLAY_DIR to keep chunks in the database)",
    );
  }
  try {
    mkdirSync(replayDir, { recursive: true });
    accessSync(replayDir, constants.W_OK);
  } catch {
    // A host-path volume not chowned to the web's uid: every replay chunk would fail with a 500.
    (production ? problems : warnings).push("REPLAY_DIR is not a writable directory for the web's user (chown the volume to 1001:1001)");
  }
} else if (budgetRaw) {
  warnings.push("REPLAY_DISK_BUDGET_GB is set but REPLAY_DIR is not: replay chunks stay in the database, the budget is not used");
}

// Direct DSN of the chat's LISTEN client (HW §11.2; lib/chat/bus.ts, WP-14): LISTEN does not work through
// PgBouncer in transaction mode. docker-compose.yml always sets it; production requires it, so a deploy
// without compose cannot silently LISTEN over a pooled DATABASE_URL (the chat would stop pushing lines).
if (set("DATABASE_DIRECT_URL")) {
  if (!/^postgres(ql)?:\/\/\S+$/.test(env.DATABASE_DIRECT_URL.trim())) problems.push("DATABASE_DIRECT_URL is not a postgres:// URL");
} else if (production) {
  problems.push("DATABASE_DIRECT_URL is required in production (the chat's LISTEN connection, never through PgBouncer; docker-compose.yml sets it)");
}

/**
 * A Colyseus base URL of /api/game-server (lib/game-server-pick.ts): the client joins `${base}${hostPath}`
 * (lib/colyseus.ts hostUrl; hostPath /h1 … /h4b from raids.host_path, HW §5.4), so the base is a bare
 * ws(s):// origin. A path in it doubles (…/h1/h2) and reaches no host: deploy/nginx/spoils.conf serves
 * the hosts at /hN/ of game.<domain>. Returns the problem, or null.
 */
function gameBaseProblem(name, raw) {
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return `${name} is not a URL`;
  }
  if (u.protocol !== "ws:" && u.protocol !== "wss:") return `${name} must be a ws:// or wss:// URL`;
  if (u.pathname !== "/" && u.pathname !== "") return `${name} must be the bare game server origin (wss://game.<domain>): the client adds the host path /h1…/h4b itself`;
  if (u.search || u.hash || u.username || u.password) return `${name} must be the bare game server origin (no query, fragment or credentials)`;
  return null;
}
const localHost = (raw) => /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(raw.trim());
const gameBases = [];
if (set("NEXT_PUBLIC_GAME_SERVER_URL")) gameBases.push(["NEXT_PUBLIC_GAME_SERVER_URL", env.NEXT_PUBLIC_GAME_SERVER_URL]);
for (const name of ["GAME_SERVER_URL_BY_WORLD", "GAME_SERVER_URL_BY_COUNTRY"]) {
  if (!set(name)) continue;
  let map;
  try {
    map = JSON.parse(env[name]);
  } catch {
    map = null;
  }
  if (!map || typeof map !== "object" || Array.isArray(map)) {
    // /api/game-server reads a broken map as empty: every player would get the default address.
    (production ? problems : warnings).push(`${name} is not a JSON object {"<key>": "wss://…"}`);
    continue;
  }
  for (const [k, v] of Object.entries(map)) {
    if (typeof v === "string") gameBases.push([`${name}.${k}`, v]);
  }
}
if (production && !set("NEXT_PUBLIC_GAME_SERVER_URL")) {
  warnings.push("NEXT_PUBLIC_GAME_SERVER_URL is unset: unless the image was built with it, clients connect to ws://localhost:2567 (set wss://game.<domain> and rebuild)");
}
for (const [name, raw] of gameBases) {
  const p = gameBaseProblem(name, raw);
  if (p) (production ? problems : warnings).push(p);
  else if (production && raw.trim().startsWith("ws://") && !localHost(raw)) {
    warnings.push(`${name} is ws:// on a public host: a page served over https cannot open it (use wss://)`);
  }
}

if (production) {
  if (!replayDir) {
    warnings.push("REPLAY_DIR is unset: replay chunks are kept in the database (HW §13 keeps them on disk; set REPLAY_DISK_BUDGET_GB, docker-compose.yml then sets REPLAY_DIR)");
  }
  const cron = (env.CRON_SECRET ?? "").trim();
  if (!cron) problems.push("CRON_SECRET is required in production (Bearer token of /api/cron/**)");
  else if (cron.length < 16) problems.push("CRON_SECRET must be at least 16 characters in production");
  // keypair.ts throws on the first registration without it; say so at boot already.
  if (!/^[0-9a-fA-F]{64,}$/.test((env.MASTER_SEED_HEX ?? "").trim())) {
    warnings.push("MASTER_SEED_HEX (64+ hex chars) is missing or malformed: wallet registration will fail");
  }
  // lib/wallet-dev-topup-server.ts: the dev top-up mints balance. Production allows it only on purpose
  // (a demo stack: WALLET_DEV_TOPUP_PRODUCTION=1) and never on mainnet.
  const flagOn = (v) => v === "1" || (v ?? "").toLowerCase() === "true";
  if (flagOn(env.NEXT_PUBLIC_WALLET_DEV_TOPUP)) {
    const mainnet = (env.SOLANA_CLUSTER ?? "").trim() === "mainnet-beta" || (env.NEXT_PUBLIC_SOLANA_CLUSTER ?? "").trim() === "mainnet-beta";
    if (!flagOn(env.WALLET_DEV_TOPUP_PRODUCTION)) {
      problems.push("NEXT_PUBLIC_WALLET_DEV_TOPUP is on in production: set it to 0 and rebuild (or WALLET_DEV_TOPUP_PRODUCTION=1 for a devnet demo)");
    } else if (mainnet) {
      problems.push("the dev top-up can never run on mainnet-beta: set NEXT_PUBLIC_WALLET_DEV_TOPUP=0 and rebuild");
    } else {
      warnings.push("dev top-up is ON (demo stack): every account can mint balance");
    }
  }
  // docker-compose.yml: an unset POSTGRES_PASSWORD falls back to "postgres".
  if (/^postgres(ql)?:\/\/postgres:postgres@/.test((env.DATABASE_URL ?? "").trim())) {
    warnings.push("DATABASE_URL uses the default password 'postgres': set POSTGRES_PASSWORD in .env");
  }
  // lib/wallet/request.ts: the Sign-In with Solana domain is pinned to these hosts; unset → localhost only.
  if (!set("SIWS_ALLOWED_HOSTS")) {
    warnings.push("SIWS_ALLOWED_HOSTS is unset: linking a Solana wallet only works on localhost (list the public host)");
  }
}

for (const w of warnings) console.warn(`[preflight] warning: ${w}`);
if (problems.length > 0) {
  for (const p of problems) console.error(`[preflight] ${p}`);
  console.error("[preflight] the web refuses to start; fix .env and restart the container");
  process.exit(1);
}
console.log("[preflight] env ok");
