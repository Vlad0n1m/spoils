#!/usr/bin/env node
/**
 * Chat long-poll load test (WP-14, docs/HEX_WORLD.md §11.2; plan WP-14 «нагрузка»): two web processes on one
 * local test database, N clients long-polling Global the way the dock does (a new poll ≥ CHAT.POLL.CLIENT_MIN_GAP_MS
 * after the previous start, cursors per channel), half on each process, and one sender writing `--rate` lines a
 * second, alternately through either process. `--folded F`: F of the N clients are folded PC docks (a new poll
 * ≥ CHAT.POLL.CLIENT_FOLDED_GAP_MS after the previous start); the rest are open docks. HW §11.2 counts ~250 open
 * docks per 500 players: `--clients 500 --folded 250` is that lobby with every player on PC (a phone polls only
 * with its drawer open). Measured over `--seconds` after a warm-up: the delivery delay of every (line, client)
 * pair (line sent → client got it), open and folded docks apart, each process's CPU as a share of one core and
 * the polls a second.
 * Budget (plan): p95 delivery < 1.5 s (open docks; a folded dock's line may be CLIENT_FOLDED_GAP_MS late by
 * design), CPU < 30 % of a core per process.
 *
 * Two kinds of web process:
 *  - default: chat-web.mts — the real lib/chat hub, ring, LISTEN bus and send behind a bare HTTP server;
 *  - `--next`: the production Next.js server (`next start` of apps/web/.next — run `pnpm --filter web build`
 *    first) with the real routes: middleware, the iron-session Bearer seal of every client (sealed here with this
 *    run's SESSION_SECRET), caller() and its session-epoch check in the database, GET /api/chat/poll and POST
 *    /api/chat/send. CPU is the process tree's (ps), sampled at the start and the end of the measurement.
 *
 *   node scripts/load/chat-poll.mjs --db postgresql://localhost:5432/extract_test_wp_14_chat_web \
 *     [--next] [--clients 500] [--folded 0] [--seconds 60] [--warmup 10] [--rate 1] [--ports 4101,4102] [--world eu1]
 *     [--prof <dir>]   # V8 CPU profiles of the web processes (written when they exit)
 *
 * Only a local database whose name has "test" as a word: it deletes the Global lines of `--world` and its own
 * `chatload-*` users first. Exit 1 when the budget is missed.
 */
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { REPO, parseArgs, pct, sleep } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const dbUrl = String(args.db ?? process.env.DATABASE_URL ?? "");
const clients = Number(args.clients ?? 500);
const folded = Math.max(0, Math.min(clients, Number(args.folded ?? 0)));
const PROF = args.prof ? path.resolve(String(args.prof)) : null;
const seconds = Number(args.seconds ?? 60);
const warmup = Number(args.warmup ?? 10);
const rate = Number(args.rate ?? 1);
const ports = String(args.ports ?? "4101,4102").split(",").map(Number);
const world = String(args.world ?? "eu1");
const NEXT = Boolean(args.next);
const G = `g:${world}`;
const BUDGET = { p95Ms: 1_500, cpuShare: 0.3 };
// CHAT.POLL.CLIENT_MIN_GAP_MS and CLIENT_FOLDED_GAP_MS (packages/shared/src/chat.ts; this script runs without a build).
const MIN_GAP_MS = 1_000;
const FOLDED_GAP_MS = 5_000;

const u = new URL(dbUrl);
if (!["localhost", "127.0.0.1", "::1", "[::1]", ""].includes(u.hostname) || !/(^|[_-])test([_-]|$)/i.test(u.pathname.slice(1))) {
  throw new Error("--db must be a local database whose name has 'test' as a word");
}
const log = (m) => console.log(`[chat-poll ${new Date().toISOString().slice(11, 19)}] ${m}`);

const req = createRequire(path.join(REPO, "apps/web/package.json"));
const pg = req("pg");
const pool = new pg.Pool({ connectionString: dbUrl, max: 4 });

// ---- fresh state: this world's Global and our own users
await pool.query("delete from chat_messages where channel = $1", [G]);
await pool.query("delete from chat_channel_settings where channel = $1", [G]);
await pool.query("delete from users where email like 'chatload-%@test.local'");
const ins = await pool.query(
  `insert into users (email, password_hash, nickname, deposit_address, level, created_at)
   select 'chatload-' || i || '@test.local', 'x', 'cl' || i, 'dep-chatload-' || i, 10, now() - interval '30 days'
   from generate_series(1, $1::int) i returning id`,
  [clients],
);
const ids = ins.rows.map((r) => r.id);
const snd = await pool.query(
  `insert into users (email, password_hash, nickname, deposit_address, level, role, created_at)
   values ('chatload-sender@test.local', 'x', 'clsender', 'dep-chatload-sender', 10, 'admin', now() - interval '30 days') returning id`,
);
const sender = snd.rows[0].id;
log(`${ids.length} clients (${folded} folded) + 1 sender (admin: no send limits) on ${G}${NEXT ? " — next start (real routes, Bearer sessions)" : ""}`);

// ---- sessions (--next): iron-session seals, as the iDos client sends them (Authorization: Bearer)
const SESSION_SECRET = randomBytes(24).toString("hex");
const seals = new Map();
if (NEXT) {
  const { sealData } = req("iron-session");
  const nicks = await pool.query("select id::text as id, nickname from users where email like 'chatload-%@test.local'");
  const now = Date.now();
  for (const r of nicks.rows) {
    seals.set(r.id, await sealData({ userId: r.id, nickname: r.nickname, epoch: 0, authAt: now }, { password: SESSION_SECRET, ttl: 3600 }));
  }
}

// ---- two web processes
if (NEXT && !existsSync(path.join(REPO, "apps/web/.next/BUILD_ID"))) throw new Error("--next: build apps/web first (pnpm --filter web build)");
const servers = ports.map((port) => {
  const env = NEXT
    ? {
        ...process.env,
        NODE_ENV: "production",
        DATABASE_URL: dbUrl,
        SESSION_SECRET,
        CRON_SECRET: randomBytes(16).toString("hex"),
        GAME_SERVER_HMAC_SECRET: process.env.GAME_SERVER_HMAC_SECRET ?? randomBytes(24).toString("hex"),
        SOLANA_RPC_URL: process.env.SOLANA_RPC_URL ?? "http://127.0.0.1:8899",
        SPOILS_WORLD_ID: world,
        NEXT_TELEMETRY_DISABLED: "1",
      }
    : { ...process.env, DATABASE_URL: dbUrl, PORT: String(port), NODE_ENV: "production" };
  const prof = PROF ? ["--cpu-prof", `--cpu-prof-dir=${PROF}`, `--cpu-prof-name=web-${port}.cpuprofile`] : [];
  const cmd = NEXT
    ? [...prof, path.join(REPO, "apps/web/node_modules/next/dist/bin/next"), "start", "--port", String(port), "--hostname", "127.0.0.1"]
    : [...prof, "--import", "tsx", path.join(REPO, "scripts/load/chat-web.mts")];
  const p = spawn(process.execPath, cmd, { cwd: path.join(REPO, "apps/web"), env, stdio: ["ignore", "pipe", "pipe"] });
  p.stdout.on("data", (d) => process.stdout.write(`  [web ${port}] ${d}`));
  p.stderr.on("data", (d) => process.stderr.write(`  [web ${port}] ${d}`));
  return { port, p };
});
const stopServers = () => {
  for (const s of servers) s.p.kill("SIGTERM");
};
process.on("SIGINT", () => {
  stopServers();
  process.exit(130);
});

/** CPU seconds of a process and its descendants (ps; `next start` may run its server in a child). */
function treeCpuMs(pid) {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,time="], { encoding: "utf8" });
  const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/));
  const kids = new Map();
  const cpu = new Map();
  for (const [p, pp, t] of rows) {
    (kids.get(pp) ?? kids.set(pp, []).get(pp)).push(p);
    const parts = t.split(":").map(Number); // [[hh:]mm:]ss.cc
    let sec = 0;
    for (const x of parts) sec = sec * 60 + x;
    cpu.set(p, sec * 1000);
  }
  let total = 0;
  const stack = [String(pid)];
  while (stack.length) {
    const p = stack.pop();
    total += cpu.get(p) ?? 0;
    stack.push(...(kids.get(p) ?? []));
  }
  return total;
}
const cpuMarks = new Map();
const resetStats = async (s) => {
  if (!NEXT) return void (await fetch(`http://127.0.0.1:${s.port}/reset-stats`));
  cpuMarks.set(s.port, { cpu: treeCpuMs(s.p.pid), wall: Date.now() });
};
const stats = async (s) => {
  if (!NEXT) return (await fetch(`http://127.0.0.1:${s.port}/stats`)).json();
  const m = cpuMarks.get(s.port) ?? { cpu: 0, wall: Date.now() };
  return { cpuMs: treeCpuMs(s.p.pid) - m.cpu, wallMs: Date.now() - m.wall, waiting: null };
};
const auth = (userId) => (NEXT ? { authorization: `Bearer ${seals.get(userId)}` } : {});
const pollUrl = (port, userId, after) =>
  NEXT
    ? `http://127.0.0.1:${port}/api/chat/poll?wait=25000${after ? `&after=${encodeURIComponent(after)}` : ""}`
    : `http://127.0.0.1:${port}/poll?u=${userId}&wait=25000${after ? `&after=${encodeURIComponent(after)}` : ""}`;
const sendUrl = (port, userId) => (NEXT ? `http://127.0.0.1:${port}/api/chat/send` : `http://127.0.0.1:${port}/send?u=${userId}`);

for (const s of servers) {
  for (let i = 0; ; i++) {
    try {
      if (NEXT) {
        // The first request also compiles nothing (a production build) but opens the hub's LISTEN.
        const r = await fetch(`http://127.0.0.1:${s.port}/api/chat/poll?wait=0`, { headers: auth(sender) });
        if (r.ok) break;
      } else if ((await stats(s)).listening) break;
    } catch {
      // not up yet
    }
    if (i > 600) throw new Error(`web ${s.port} did not come up`);
    await sleep(100);
  }
}
if (NEXT) await sleep(1_000); // the hubs' LISTEN connections
log(`web processes up: ${ports.join(", ")}`);

// ---- clients
let running = true;
let measuring = false;
/** Polls are counted while the sender runs (polls a second). */
let pollWindow = false;
let measureFrom = Infinity;
const latencies = [];
const foldedLatencies = [];
const counters = { polls: 0, measuredPolls: 0, errors: 0, superseded: 0, retries: 0, firstDone: 0 };

async function client(i) {
  const id = ids[i];
  const port = ports[i % ports.length];
  // Every other client folded until `folded` are (both processes get their share of each kind).
  const isFolded = i % 2 === 0 ? i / 2 < Math.ceil(folded / 2) : (i - 1) / 2 < Math.floor(folded / 2);
  const gap = isFolded ? FOLDED_GAP_MS : MIN_GAP_MS;
  const sink = isFolded ? foldedLatencies : latencies;
  const cursors = new Map();
  let lastStart = 0;
  let first = true;
  while (running) {
    const wait = lastStart + gap - Date.now();
    if (wait > 0) await sleep(wait);
    if (!running) break;
    lastStart = Date.now();
    const after = [...cursors].map(([k, v]) => `${k}@${v}`).join(",");
    try {
      const res = await fetch(pollUrl(port, id, after), { headers: auth(id) });
      if (!res.ok) throw new Error(String(res.status));
      const body = await res.json();
      const now = Date.now();
      counters.polls++;
      if (pollWindow) counters.measuredPolls++;
      if (body.superseded) {
        counters.superseded++;
        continue;
      }
      if (body.retryInMs) {
        counters.retries++;
        await sleep(body.retryInMs);
        continue;
      }
      for (const [ch, page] of Object.entries(body.channels ?? {})) {
        cursors.set(ch, page.cursor);
        if (first) continue;
        for (const l of page.lines) {
          const m = /t=(\d+)/.exec(l.text);
          if (m && measuring && Number(m[1]) >= measureFrom) sink.push(now - Number(m[1]));
        }
      }
      if (first) {
        first = false;
        counters.firstDone++;
      }
    } catch {
      if (!running) break;
      counters.errors++;
      await sleep(2_000);
    }
  }
}
// Spread the clients' first polls over a second (a lobby does not open all at once).
const loops = ids.map((_, i) => sleep((i * 1000) / ids.length).then(() => client(i)));

// ---- sender
let sent = 0;
const sendMs = [];
let senderRun = true;
const senderLoop = (async () => {
  let k = 0;
  while (senderRun) {
    const port = ports[k % ports.length];
    const t = Date.now();
    try {
      const r = await fetch(sendUrl(port, sender), {
        method: "POST",
        headers: { "content-type": "application/json", origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin", ...auth(sender) },
        body: JSON.stringify({ channel: G, text: `load t=${t} n${k}` }),
      });
      if (r.ok && measuring && t >= measureFrom) {
        sent++;
        sendMs.push(Date.now() - t);
      }
    } catch {
      counters.errors++;
    }
    k++;
    await sleep(Math.max(0, 1000 / rate - (Date.now() - t)));
  }
})();

await sleep(warmup * 1000);
log(`warm-up done: ${counters.firstDone}/${ids.length} clients polling; measuring ${seconds} s`);
await Promise.all(servers.map((s) => resetStats(s)));
measureFrom = Date.now();
measuring = true;
pollWindow = true;
await sleep(seconds * 1000);
// CPU and polls a second over the sending window only (the tail below is quiet).
const cpu = await Promise.all(servers.map(async (s) => ({ port: s.port, ...(await stats(s)) })));
pollWindow = false;
senderRun = false;
await senderLoop;
// Lines sent in the last seconds still arrive (a folded dock polls only every FOLDED_GAP_MS).
await sleep(folded ? FOLDED_GAP_MS + 3_000 : 3_000);
measuring = false;
running = false;
stopServers();
await Promise.race([Promise.allSettled(loops), sleep(3_000)]);

const openN = ids.length - folded;
const delays = (xs) => ({ p50: pct(xs, 0.5), p95: pct(xs, 0.95), p99: pct(xs, 0.99), max: xs.length ? Math.max(...xs) : NaN });
const p95 = openN > 0 ? pct(latencies, 0.95) : pct(foldedLatencies, 0.95);
const deliveries = latencies.length + foldedLatencies.length;
const expected = sent * ids.length;
const summary = {
  mode: NEXT ? "next start (real routes)" : "chat-web.mts (hub only)",
  clients: ids.length,
  open: openN,
  folded,
  processes: ports.length,
  seconds,
  linesSent: sent,
  deliveries,
  delivered: expected ? deliveries / expected : 0,
  delayMs: delays(latencies),
  foldedDelayMs: folded ? delays(foldedLatencies) : null,
  sendMs: { p50: pct(sendMs, 0.5), p95: pct(sendMs, 0.95) },
  cpuShare: cpu.map((c) => ({ port: c.port, share: c.cpuMs / c.wallMs, waiting: c.waiting })),
  pollsPerSec: counters.measuredPolls / seconds,
  polls: counters.polls,
  errors: counters.errors,
  superseded: counters.superseded,
  retries: counters.retries,
};
console.log(JSON.stringify(summary, null, 2));
const ok = p95 < BUDGET.p95Ms && summary.cpuShare.every((c) => c.share < BUDGET.cpuShare) && summary.delivered > 0.99;
log(ok ? `PASS: p95 ${Math.round(p95)} ms < ${BUDGET.p95Ms}, CPU ≤ ${Math.max(...summary.cpuShare.map((c) => c.share)).toFixed(3)} core` : "FAIL: over budget");

await pool.query("delete from chat_messages where channel = $1", [G]);
await pool.query("delete from chat_channel_settings where channel = $1", [G]);
await pool.query("delete from users where email like 'chatload-%@test.local'");
await pool.end();
process.exit(ok ? 0 : 1);
