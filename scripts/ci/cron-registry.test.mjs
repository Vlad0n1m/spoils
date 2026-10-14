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

test("whole hours: everyMinutes 60 is `0 * * * *` (WP-13 integrity-roots), longer ones on the hour", () => {
  assert.equal(jobToCron({ path: "/x", everyMinutes: 60 }), "0 * * * *");
  assert.equal(jobToCron({ path: "/x", everyMinutes: 120 }), "0 */2 * * *");
  assert.equal(jobToCron({ path: "/x", everyMinutes: 360 }), "0 */6 * * *");
  assert.equal(jobToCron({ path: "/x", everyMinutes: 1440 }), "0 0 * * *");
  assert.equal(normalizeCron("0 */1 * * *"), "0 * * * *");
  // The pair WP-13 added (schedule.json everyMinutes 60, vercel.json "0 * * * *") is one schedule.
  const schedule = { jobs: [{ path: "/api/cron/integrity-roots", everyMinutes: 60 }] };
  const own = (problems) => problems.filter((p) => !p.startsWith("stale exception")); // watch-deposits is not in these
  assert.deepEqual(own(checkCronRegistry(schedule, { crons: [{ path: "/api/cron/integrity-roots", schedule: "0 * * * *" }] })), []);
  assert.match(
    checkCronRegistry(schedule, { crons: [{ path: "/api/cron/integrity-roots", schedule: "30 * * * *" }] }).join("\n"),
    /integrity-roots: schedule.json runs "0 \* \* \* \*", vercel.json "30 \* \* \* \*"/,
  );
});

test("an interval cron cannot express is a problem, not a silent mismatch", () => {
  // scheduler.mjs runs on minute-of-day % n: 45 or 90 minutes drift against the hour, 7 against the day.
  for (const n of [7, 45, 90, 100, 300]) assert.equal(jobToCron({ path: "/x", everyMinutes: n }), null, String(n));
  const problems = checkCronRegistry({ jobs: [{ path: "/api/cron/a", everyMinutes: 45 }] }, { crons: [{ path: "/api/cron/a", schedule: "*/45 * * * *" }] });
  assert.deepEqual(problems.filter((p) => !p.startsWith("stale exception")), ["/api/cron/a: everyMinutes 45 has no cron expression (use a divisor of 60, or whole hours dividing 24)"]);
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
