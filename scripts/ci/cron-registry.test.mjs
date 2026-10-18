// scripts/ci/cron-registry.mjs: schedule.json and vercel.json stay one registry (WP-17).
//   apps/game-server/node_modules/.bin/tsx --test scripts/ci/cron-registry.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCronRegistry, CRON_DOC, cronRoutesOnDisk, docJobs, jobToCron, normalizeCron, routeFacts } from "./cron-registry.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p) => JSON.parse(readFileSync(path.join(root, p), "utf8"));

test("the repository's two cron registries agree, every job has a route and every route is a job (the final reconciliation)", () => {
  const app = path.join(root, "apps/web/src/app");
  const routes = cronRoutesOnDisk(app);
  const schedule = read("deploy/cron/schedule.json");
  const problems = checkCronRegistry(schedule, read("apps/web/vercel.json"), {
    routeExists: (p) => existsSync(path.join(app, p, "route.ts")),
    routes,
    routeSource: (p) => readFileSync(path.join(app, p, "route.ts"), "utf8"),
    docs: readFileSync(path.join(root, CRON_DOC), "utf8"),
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(routes, schedule.jobs.map((j) => j.path).sort(), "one route per job, no route without a job");
});

test("the other direction and the route itself: a route without a job, no GET, no CRON_SECRET check, a short timeout", () => {
  const schedule = { jobs: [{ path: "/api/cron/a", everyMinutes: 5, timeoutMs: 30_000 }, { path: "/api/cron/b", everyMinutes: 5 }, { path: "/api/cron/c", everyMinutes: 5, timeoutMs: 10_000 }] };
  const vercel = { crons: schedule.jobs.map((j) => ({ path: j.path, schedule: "*/5 * * * *" })) };
  const sources = {
    "/api/cron/a": 'export const maxDuration = 30;\nexport async function GET(req: Request) { if (!isCronAuthorized(req)) return x; }',
    "/api/cron/b": "export const maxDuration = 30;\nexport async function POST(req: Request) { return x; }",
    "/api/cron/c": 'export const maxDuration = 60;\nexport async function GET(req: Request) { if (!isCronAuthorized(req)) return x; }',
  };
  const own = (problems) => problems.filter((p) => !p.startsWith("stale exception"));
  const problems = own(checkCronRegistry(schedule, vercel, { routes: ["/api/cron/a", "/api/cron/b", "/api/cron/c", "/api/cron/orphan"], routeSource: (p) => sources[p] ?? null })).join("\n");
  assert.match(problems, /\/api\/cron\/orphan: a cron route in neither deploy\/cron\/schedule.json nor apps\/web\/vercel.json \(it never runs\)/);
  assert.match(problems, /\/api\/cron\/b: the route exports no GET/);
  assert.match(problems, /\/api\/cron\/b: the route does not check isCronAuthorized/);
  assert.match(problems, /\/api\/cron\/b: schedule.json has no timeoutMs/);
  assert.match(problems, /\/api\/cron\/c: schedule.json timeoutMs 10000 is shorter than the route's maxDuration 60 s/);
  assert.doesNotMatch(problems, /\/api\/cron\/a:/);
  assert.deepEqual(routeFacts("export { handler as GET };\nconst ok = isCronAuthorized (req);"), { get: true, auth: true, maxDuration: null });
});

test("the job table of knowledge/Сервисы/Cron.md names every job, and nothing else", () => {
  const md = "| Job | Когда | Что |\n|---|---|---|\n| a | 5 мин | x |\n| `b` | 00:10 | y |\n| gone | 1 мин | z |\n";
  assert.deepEqual([...docJobs(md)].sort(), ["a", "b", "gone"]);
  const schedule = { jobs: [{ path: "/api/cron/a", everyMinutes: 5 }, { path: "/api/cron/b", dailyAt: "00:10" }, { path: "/api/cron/c", everyMinutes: 1 }] };
  const vercel = { crons: [{ path: "/api/cron/a", schedule: "*/5 * * * *" }, { path: "/api/cron/b", schedule: "10 0 * * *" }, { path: "/api/cron/c", schedule: "* * * * *" }] };
  const problems = checkCronRegistry(schedule, vercel, { docs: md }).filter((p) => !p.startsWith("stale exception"));
  assert.deepEqual(problems, ["/api/cron/c: not in the job table of knowledge/Сервисы/Cron.md", "knowledge/Сервисы/Cron.md lists gone, which is no job of deploy/cron/schedule.json"]);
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
