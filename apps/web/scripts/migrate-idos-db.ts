/**
 * One-off: import the players of the iDos edition database into the main database.
 *
 *   SOURCE_DATABASE_URL=<idos db> DATABASE_URL=<main db> MASTER_SEED_HEX=<main seed> \
 *     apps/game-server/node_modules/.bin/tsx apps/web/scripts/migrate-idos-db.ts --dry-run
 *   (same without --dry-run to write)
 *
 * DATABASE_URL / MASTER_SEED_HEX may also come from the repo-root / apps/web .env files (like
 * seed-economy.ts); SOURCE_DATABASE_URL must be set explicitly. MASTER_SEED_HEX must be MAIN's seed:
 * deposit addresses are re-derived with it. Secrets are never printed (URLs are masked).
 *
 * Imported: users (same id, placeholder email, password hash, nickname — suffixed on a case-insensitive
 * clash —, xp/level/matches, cosmetics, idos_user_id, created_at; balance_cents forced to 0 and reported
 * if it was not), their CR as one credit_ledger row `idos_import` (ref = user id) so
 * credits = START + Σ credit_ledger holds, stash / listed / in-raid own items as in_stash (same ids,
 * item_events history + one `idos_import` row), stash_stacks, loadout_drafts, pass_*, quest_*,
 * alpha_survey, bug_reports, idos_orders, seeker_claims, friendships between imported players.
 * Dropped: pool / treasury / destroyed / onchain items, listings, raids, parties, ledgers of money,
 * economy params, chain events, replays … (counted in the summary).
 * Idempotent: users whose id / idos_user_id / email already exist in main are skipped and listed.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadEnv } from "dotenv";
import { deriveDepositPubkey } from "../src/lib/keypair";
import { formatSummary, runImport } from "./migrate-idos-db/run";
import { maskUrl } from "./migrate-idos-db/transform";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const repoRoot = path.resolve(webRoot, "../..");
for (const f of [path.join(repoRoot, ".env"), path.join(repoRoot, ".env.local"), path.join(webRoot, ".env"), path.join(webRoot, ".env.local")]) {
  loadEnv({ path: f, quiet: true });
}

const dryRun = process.argv.includes("--dry-run");
const source = process.env.SOURCE_DATABASE_URL?.trim();
const target = process.env.DATABASE_URL?.trim();
const seed = process.env.MASTER_SEED_HEX?.trim() ?? "";

function fail(msg: string): never {
  console.error(`[migrate-idos-db] ${msg}`);
  process.exit(1);
}

if (!source) fail("SOURCE_DATABASE_URL (the iDos edition database) is empty");
if (!target) fail("DATABASE_URL (the main database) is empty");
if (source === target) fail("SOURCE_DATABASE_URL equals DATABASE_URL — refusing");
// Without a seed lib/keypair silently falls back to a dev derivation: wrong addresses in main.
if (!/^[0-9a-fA-F]{64,}$/.test(seed)) fail("MASTER_SEED_HEX (main's) must be set: ≥ 32 bytes of hex");

console.log(`[migrate-idos-db] source: ${maskUrl(source)}`);
console.log(`[migrate-idos-db] target: ${maskUrl(target)}`);
console.log(`[migrate-idos-db] mode:   ${dryRun ? "dry run (rolled back)" : "WRITE"}`);

try {
  const summary = await runImport({ sourceUrl: source, targetUrl: target, dryRun, deriveDeposit: deriveDepositPubkey });
  console.log(formatSummary(summary));
} catch (e) {
  fail(`failed, nothing written: ${e instanceof Error ? e.message : String(e)}`);
}
