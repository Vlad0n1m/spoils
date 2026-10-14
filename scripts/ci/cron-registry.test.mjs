// scripts/ci/cron-registry.mjs: schedule.json and vercel.json stay one registry (WP-17).
//   apps/game-server/node_modules/.bin/tsx --test scripts/ci/cron-registry.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCronRegistry, jobToCron, normalizeCron } from "./cron-registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => JSON.parse(readFileSync(path.join(root, p), "utf8"));

test("the repository's two cron registries agree and every job has a route", () => {
  const problems = checkCronRegistry(read("deploy/cron/schedule.json"), read("apps/web/vercel.json"), {
    routeExists: (p) => existsSync(path.join(root, "apps/web/src/app", p, "route.ts")),
  });
  assert.deepEqual(problems, []);
});

test("schedule.json jobs as cron expressions", () => {
  assert.equal(jobToCron({ path: "/x", everyMinutes: 5 }), "*/5 * * * *");
  assert.equal(jobToCron({ path: "/x", everyMinutes: 1 }), "* * * * *");
  assert.equal(jobToCron({ path: "/x", dailyAt: "00:05" }), "5 0 * * *");
  assert.equal(normalizeCron("*/1 * * * *"), "* * * * *");
  assert.equal(normalizeCron("05 00 * * *"), "5 0 * * *");
});

test("a job in one registry only, a different schedule, a missing route", () => {
  const schedule = { jobs: [{ path: "/api/cron/a", everyMinutes: 5 }, { path: "/api/cron/b", dailyAt: "03:30" }] };
  const vercel = { crons: [{ path: "/api/cron/a", schedule: "*/10 * * * *" }, { path: "/api/cron/c", schedule: "0 1 * * *" }] };
  const problems = checkCronRegistry(schedule, vercel, { routeExists: (p) => p !== "/api/cron/c" }).join("\n");
  assert.match(problems, /\/api\/cron\/a: schedule.json runs "\*\/5 \* \* \* \*", vercel.json "\*\/10 \* \* \* \*"/);
  assert.match(problems, /\/api\/cron\/b is in deploy\/cron\/schedule.json but not in apps\/web\/vercel.json/);
  assert.match(problems, /\/api\/cron\/c is in apps\/web\/vercel.json but not in deploy\/cron\/schedule.json/);
  assert.match(problems, /\/api\/cron\/c: no route/);
});
