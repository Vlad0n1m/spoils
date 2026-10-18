// Cron registry check (HEX_WORLD_PLAN §0.3, WP-17): deploy/cron/schedule.json (the VPS `cron` service)
// and apps/web/vercel.json (Vercel Cron) list the same jobs on the same schedule, and every job has its
// route apps/web/src/app/<path>/route.ts. Packages that add a cron write one line in each file; this
// keeps the two from drifting apart. Deliberate differences are listed in EXCEPTIONS with the reason.
// The final reconciliation (WP-17) adds the other direction and the route itself:
//   - every route under apps/web/src/app/api/cron/ is a job of both files (a route nobody calls is a
//     cron that never runs);
//   - every route answers GET (both schedulers call GET) behind isCronAuthorized (Bearer CRON_SECRET):
//     a cron route without it is a public endpoint that writes;
//   - schedule.json gives every job a timeoutMs no shorter than the route's maxDuration (the VPS scheduler
//     would abort a run Vercel lets finish);
//   - the job table of knowledge/Сервисы/Cron.md names every job (the knowledge base is the map).
//
//   node scripts/ci/cron-registry.mjs          exit 0 ok, 1 mismatch (listed on stderr)
import { existsSync, readdirSync, readFileSync } from "node:fs";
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

/**
 * What a cron route's source says (pure; the text of route.ts): answers GET, checks isCronAuthorized, and
 * its maxDuration in seconds (null when it exports none).
 */
export function routeFacts(source) {
  const get = /export\s+(async\s+function\s+GET\b|const\s+GET\b|function\s+GET\b|\{[^}]*\bGET\b[^}]*\})/.test(source);
  const auth = /\bisCronAuthorized\s*\(/.test(source);
  const m = /export\s+const\s+maxDuration\s*=\s*(\d+)/.exec(source);
  return { get, auth, maxDuration: m ? Number(m[1]) : null };
}

/** Job names of the first table of knowledge/Сервисы/Cron.md (`| name | … |` rows). */
export function docJobs(markdown) {
  const out = new Set();
  for (const line of markdown.split("\n")) {
    const m = /^\|\s*`?([a-z][a-z0-9-]*)`?\s*\|/.exec(line.trim());
    if (m && m[1] !== "job") out.add(m[1]);
  }
  return out;
}

/**
 * @param {{ routeExists?: (p: string) => boolean, routes?: string[], routeSource?: (p: string) => string | null,
 *   docs?: string | null }} [opts]  routes: the cron route paths on disk (/api/cron/<dir>); routeSource: a
 *   route's route.ts text; docs: the text of knowledge/Сервисы/Cron.md. Each check runs only when given.
 * @returns {string[]} problems
 */
export function checkCronRegistry(schedule, vercel, { routeExists = () => true, routes = null, routeSource = null, docs = null } = {}) {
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
  if (routes) {
    for (const p of routes) {
      if (!vps.has(p) && !cloud.has(p)) problems.push(`${p}: a cron route in neither deploy/cron/schedule.json nor apps/web/vercel.json (it never runs)`);
    }
  }
  if (routeSource) {
    for (const j of schedule.jobs ?? []) {
      const src = routeSource(j.path);
      if (src == null) continue;
      const f = routeFacts(src);
      if (!f.get) problems.push(`${j.path}: the route exports no GET (both schedulers call GET)`);
      if (!f.auth) problems.push(`${j.path}: the route does not check isCronAuthorized (Bearer CRON_SECRET): a public endpoint`);
      if (!Number.isInteger(j.timeoutMs) || j.timeoutMs <= 0) problems.push(`${j.path}: schedule.json has no timeoutMs (the scheduler would default to 30 s)`);
      else if (f.maxDuration != null && j.timeoutMs < f.maxDuration * 1000) {
        problems.push(`${j.path}: schedule.json timeoutMs ${j.timeoutMs} is shorter than the route's maxDuration ${f.maxDuration} s (the VPS scheduler aborts a run Vercel lets finish)`);
      }
    }
  }
  if (docs != null) {
    const named = docJobs(docs);
    for (const p of vps.keys()) {
      const name = p.replace(/^\/api\/cron\//, "");
      if (!named.has(name)) problems.push(`${p}: not in the job table of knowledge/Сервисы/Cron.md`);
    }
    for (const name of named) {
      if (!vps.has(`/api/cron/${name}`)) problems.push(`knowledge/Сервисы/Cron.md lists ${name}, which is no job of deploy/cron/schedule.json`);
    }
  }
  return problems;
}

/** Cron route paths on disk: /api/cron/<dir> for every apps/web/src/app/api/cron/<dir>/route.ts. */
export function cronRoutesOnDisk(appDir) {
  const dir = path.join(appDir, "api/cron");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(path.join(dir, d.name, "route.ts")))
    .map((d) => `/api/cron/${d.name}`)
    .sort();
}

export const CRON_DOC = "knowledge/Сервисы/Cron.md";

function main() {
  const schedule = JSON.parse(readFileSync(path.join(root, "deploy/cron/schedule.json"), "utf8"));
  const vercel = JSON.parse(readFileSync(path.join(root, "apps/web/vercel.json"), "utf8"));
  const app = path.join(root, "apps/web/src/app");
  const docPath = path.join(root, CRON_DOC);
  const problems = checkCronRegistry(schedule, vercel, {
    routeExists: (p) => existsSync(path.join(app, p, "route.ts")),
    routes: cronRoutesOnDisk(app),
    routeSource: (p) => (existsSync(path.join(app, p, "route.ts")) ? readFileSync(path.join(app, p, "route.ts"), "utf8") : null),
    docs: existsSync(docPath) ? readFileSync(docPath, "utf8") : null,
  });
  if (problems.length > 0) {
    for (const p of problems) console.error(`[cron-registry] ${p}`);
    return 1;
  }
  console.log(`[cron-registry] ok: ${schedule.jobs.length} jobs, schedule.json = vercel.json = the cron routes (GET, CRON_SECRET, timeouts) = ${CRON_DOC}`);
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
