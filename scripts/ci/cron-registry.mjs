// Cron registry check (HEX_WORLD_PLAN §0.3, WP-17): deploy/cron/schedule.json (the VPS `cron` service)
// and apps/web/vercel.json (Vercel Cron) list the same jobs on the same schedule, and every job has its
// route apps/web/src/app/<path>/route.ts. Packages that add a cron write one line in each file; this
// keeps the two from drifting apart. Deliberate differences are listed in EXCEPTIONS with the reason.
//
//   node scripts/ci/cron-registry.mjs          exit 0 ok, 1 mismatch (listed on stderr)
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");

/** path → why the two schedules differ on purpose. */
export const EXCEPTIONS = {
  "/api/cron/watch-deposits": "a no-op stub while deposits are disabled: every 10 min on the VPS, every minute on Vercel (schedule.json $comment)",
};

/**
 * schedule.json job → the 5-field cron expression of the same run times, or null when cron has none.
 * deploy/cron/scheduler.mjs runs `everyMinutes: n` when the UTC minute of the day is divisible by n, so:
 * n < 60 dividing 60 → `*\/n * * * *`; n = 60 → `0 * * * *` (`*\/60` in the minute field is not hourly
 * in every cron and is not what Vercel's file says); n = 60·h with h dividing 24 → `0 *\/h * * *`
 * (h = 24: `0 0 * * *`). Any other n (7, 45, 90…) drifts against the hour or the day in cron: null.
 */
export function jobToCron(job) {
  if (job.dailyAt) {
    const [h, m] = job.dailyAt.split(":").map(Number);
    return `${m} ${h} * * *`;
  }
  const n = job.everyMinutes;
  if (!Number.isInteger(n) || n < 1) return null;
  if (n === 1) return "* * * * *";
  if (n < 60) return 60 % n === 0 ? `*/${n} * * * *` : null;
  if (n % 60 !== 0 || 24 % (n / 60) !== 0) return null;
  const h = n / 60;
  return h === 1 ? "0 * * * *" : h === 24 ? "0 0 * * *" : `0 */${h} * * *`;
}

/** Normalizes the forms Vercel accepts for the same schedule (`*\/1` = `*`, leading zeros). */
export function normalizeCron(expr) {
  return expr
    .trim()
    .split(/\s+/)
    .map((f) => (f === "*/1" ? "*" : /^\d+$/.test(f) ? String(Number(f)) : f))
    .join(" ");
}

/** @returns {string[]} problems */
export function checkCronRegistry(schedule, vercel, { routeExists = () => true } = {}) {
  const problems = [];
  const vps = new Map();
  for (const j of schedule.jobs ?? []) {
    if (vps.has(j.path)) problems.push(`schedule.json lists ${j.path} twice`);
    const cron = jobToCron(j);
    if (cron == null) problems.push(`${j.path}: everyMinutes ${j.everyMinutes} has no cron expression (use a divisor of 60, or whole hours dividing 24)`);
    vps.set(j.path, cron == null ? null : normalizeCron(cron));
  }
  const cloud = new Map();
  for (const c of vercel.crons ?? []) {
    if (cloud.has(c.path)) problems.push(`vercel.json lists ${c.path} twice`);
    cloud.set(c.path, normalizeCron(c.schedule));
  }
  for (const [p, cron] of vps) {
    if (!cloud.has(p)) problems.push(`${p} is in deploy/cron/schedule.json but not in apps/web/vercel.json`);
    else if (cron != null && cloud.get(p) !== cron && !EXCEPTIONS[p]) problems.push(`${p}: schedule.json runs "${cron}", vercel.json "${cloud.get(p)}"`);
  }
  for (const p of cloud.keys()) if (!vps.has(p)) problems.push(`${p} is in apps/web/vercel.json but not in deploy/cron/schedule.json`);
  for (const p of new Set([...vps.keys(), ...cloud.keys()])) {
    if (!p.startsWith("/api/cron/")) problems.push(`${p}: cron routes live under /api/cron/`);
    if (!routeExists(p)) problems.push(`${p}: no route apps/web/src/app${p}/route.ts`);
  }
  for (const p of Object.keys(EXCEPTIONS)) if (!vps.has(p)) problems.push(`stale exception ${p} (no such job)`);
  return problems;
}

function main() {
  const schedule = JSON.parse(readFileSync(path.join(root, "deploy/cron/schedule.json"), "utf8"));
  const vercel = JSON.parse(readFileSync(path.join(root, "apps/web/vercel.json"), "utf8"));
  const problems = checkCronRegistry(schedule, vercel, {
    routeExists: (p) => existsSync(path.join(root, "apps/web/src/app", p, "route.ts")),
  });
  if (problems.length > 0) {
    for (const p of problems) console.error(`[cron-registry] ${p}`);
    return 1;
  }
  console.log(`[cron-registry] ok: ${schedule.jobs.length} jobs, schedule.json = vercel.json`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
