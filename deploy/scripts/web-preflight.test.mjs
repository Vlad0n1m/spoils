// deploy/web-preflight.mjs, the web container's boot check (apps/web/Dockerfile): the replay disk of WP-13
// (REPLAY_DIR only with a valid REPLAY_DISK_BUDGET_GB, a writable directory) and the form of
// DATABASE_DIRECT_URL, next to the secrets it already refused. Runs the script as the container does.
//
//   apps/game-server/node_modules/.bin/tsx --test deploy/scripts/web-preflight.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PREFLIGHT = path.resolve(here, "../web-preflight.mjs");

/** A production env that passes, plus `extra` (undefined deletes a key). */
function preflight(extra = {}) {
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: "production",
    DATABASE_URL: "postgres://postgres:s3cret@postgres:5432/extract",
    SESSION_SECRET: "x".repeat(64),
    GAME_SERVER_HMAC_SECRET: "h".repeat(32),
    CRON_SECRET: "c".repeat(32),
    MASTER_SEED_HEX: "ab".repeat(32),
    SIWS_ALLOWED_HOSTS: "spoils.test",
  };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const r = spawnSync(process.execPath, [PREFLIGHT], { env, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "spoils-preflight-"));

test("replays on disk with a budget: ok; without compose's pair the replays stay in the database (a warning)", () => {
  const dir = tmp();
  try {
    const ok = preflight({ REPLAY_DIR: path.join(dir, "replays"), REPLAY_DISK_BUDGET_GB: "200" });
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /\[preflight\] env ok/);
    assert.doesNotMatch(ok.out, /REPLAY/);
    // docker-compose.yml without REPLAY_DISK_BUDGET_GB: REPLAY_DIR="" — chunks in the database, as before.
    const none = preflight({ REPLAY_DIR: "", REPLAY_DISK_BUDGET_GB: "" });
    assert.equal(none.code, 0, none.out);
    assert.match(none.out, /warning: REPLAY_DIR is unset: replay chunks are kept in the database/);
    const budgetOnly = preflight({ REPLAY_DISK_BUDGET_GB: "200" });
    assert.equal(budgetOnly.code, 0, budgetOnly.out);
    assert.match(budgetOnly.out, /REPLAY_DISK_BUDGET_GB is set but REPLAY_DIR is not/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production refuses REPLAY_DIR without a valid budget (no emergency purge, WP-13); dev only warns", () => {
  const dir = tmp();
  try {
    for (const budget of [undefined, "", "0", "-5", "abc", "Infinity"]) {
      const r = preflight({ REPLAY_DIR: dir, REPLAY_DISK_BUDGET_GB: budget });
      assert.equal(r.code, 1, `${budget}: ${r.out}`);
      assert.match(r.out, budget ? /REPLAY_DISK_BUDGET_GB is not a positive number of GB/ : /REPLAY_DIR is set without REPLAY_DISK_BUDGET_GB/);
      assert.match(r.out, /the web refuses to start/);
    }
    const dev = preflight({ NODE_ENV: "development", CRON_SECRET: undefined, REPLAY_DIR: dir });
    assert.equal(dev.code, 0, dev.out);
    assert.match(dev.out, /warning: REPLAY_DIR is set without REPLAY_DISK_BUDGET_GB/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("production refuses a REPLAY_DIR the web cannot write (a host path not chowned to the web's uid)", { skip: process.getuid?.() === 0 ? "root writes anywhere" : false }, () => {
  const dir = tmp();
  try {
    chmodSync(dir, 0o555);
    const r = preflight({ REPLAY_DIR: path.join(dir, "replays"), REPLAY_DISK_BUDGET_GB: "200" });
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /REPLAY_DIR is not a writable directory/);
    const ro = preflight({ REPLAY_DIR: dir, REPLAY_DISK_BUDGET_GB: "200" });
    assert.equal(ro.code, 1, ro.out);
  } finally {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DATABASE_DIRECT_URL: unset is fine (no reader yet, WP-14); set, it must be a postgres URL", () => {
  assert.equal(preflight({ DATABASE_DIRECT_URL: undefined }).code, 0);
  assert.equal(preflight({ DATABASE_DIRECT_URL: "postgres://postgres:s3cret@postgres:5432/extract" }).code, 0);
  const bad = preflight({ DATABASE_DIRECT_URL: "postgres:5432/extract" });
  assert.equal(bad.code, 1, bad.out);
  assert.match(bad.out, /DATABASE_DIRECT_URL is not a postgres:\/\/ URL/);
  assert.doesNotMatch(bad.out, /postgres:5432\/extract/, "names only, never values");
});

test("the secrets it already checked still refuse a production boot", () => {
  const r = preflight({ CRON_SECRET: undefined, SESSION_SECRET: "short" });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /CRON_SECRET is required in production/);
  assert.match(r.out, /SESSION_SECRET must be at least 32 characters/);
});
