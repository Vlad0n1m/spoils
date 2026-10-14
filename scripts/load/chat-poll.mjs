#!/usr/bin/env node
/**
 * Chat long-poll load test (WP-14, docs/HEX_WORLD.md §11.2; plan WP-14 «нагрузка»): two "web processes"
 * (chat-web.mts: the real lib/chat hub, ring, LISTEN bus and send behind a bare HTTP server) on one local
 * test database, N clients long-polling Global the way the dock does (a new poll ≥ CHAT.POLL.CLIENT_MIN_GAP_MS
 * after the previous start, cursors per channel), half on each process, and one sender writing `--rate` lines a
 * second, alternately through either process. Measured over `--seconds` after a warm-up: the delivery delay of
 * every (line, client) pair (line sent → client got it), each process's CPU as a share of one core.
 * Budget (plan): p95 delivery < 1.5 s, CPU < 30 % of a core per process.
 *
 *   node scripts/load/chat-poll.mjs --db postgresql://localhost:5432/extract_test_wp_14_chat_web \
 *     [--clients 500] [--seconds 60] [--warmup 10] [--rate 1] [--ports 4101,4102] [--world eu1]
 *
 * Only a local database whose name has "test" as a word: it deletes the Global lines of `--world` and its own
 * `chatload-*` users first. Exit 1 when the budget is missed.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { REPO, parseArgs, pct, sleep } from "./lib.mjs";

const args = parseArgs(process.argv.slice(2));
const dbUrl = String(args.db ?? process.env.DATABASE_URL ?? "");
const clients = Number(args.clients ?? 500);
const seconds = Number(args.seconds ?? 60);
const warmup = Number(args.warmup ?? 10);
const rate = Number(args.rate ?? 1);
const ports = String(args.ports ?? "4101,4102").split(",").map(Number);
const world = String(args.world ?? "eu1");
const G = `g:${world}`;
const BUDGET = { p95Ms: 1_500, cpuShare: 0.3 };
const MIN_GAP_MS = 1_000;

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
log(`${ids.length} clients + 1 sender (admin: no send limits) on ${G}`);

// ---- two web processes
const servers = ports.map((port) => {
  const p = spawn(process.execPath, ["--import", "tsx", path.join(REPO, "scripts/load/chat-web.mts")], {
    cwd: path.join(REPO, "apps/web"),
    env: { ...process.env, DATABASE_URL: dbUrl, PORT: String(port), NODE_ENV: "production" },
    stdio: ["ignore", "pipe", "pipe"],
  });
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
const stats = async (port) => (await fetch(`http://127.0.0.1:${port}/stats`)).json();
for (const s of servers) {
  for (let i = 0; ; i++) {
    try {
      if ((await stats(s.port)).listening) break;
    } catch {
      // not up yet
    }
    if (i > 300) throw new Error(`web ${s.port} did not come up`);
    await sleep(100);
  }
}
log(`web processes up: ${ports.join(", ")}`);

// ---- clients
let running = true;
let measuring = false;
let measureFrom = Infinity;
const latencies = [];
const counters = { polls: 0, errors: 0, superseded: 0, retries: 0, firstDone: 0 };

async function client(i) {
  const id = ids[i];
  const port = ports[i % ports.length];
  const cursors = new Map();
  let lastStart = 0;
  let first = true;
  while (running) {
    const wait = lastStart + MIN_GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    if (!running) break;
    lastStart = Date.now();
    const after = [...cursors].map(([k, v]) => `${k}@${v}`).join(",");
    try {
      const res = await fetch(`http://127.0.0.1:${port}/poll?u=${id}&wait=25000${after ? `&after=${encodeURIComponent(after)}` : ""}`);
      const body = await res.json();
      const now = Date.now();
      counters.polls++;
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
          if (m && measuring && Number(m[1]) >= measureFrom) latencies.push(now - Number(m[1]));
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
let senderRun = true;
const senderLoop = (async () => {
  let k = 0;
  while (senderRun) {
    const port = ports[k % ports.length];
    const t = Date.now();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/send?u=${sender}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ channel: G, text: `load t=${t} n${k}` }),
      });
      if (r.ok && measuring && t >= measureFrom) sent++;
    } catch {
      counters.errors++;
    }
    k++;
    await sleep(Math.max(0, 1000 / rate - (Date.now() - t)));
  }
})();

await sleep(warmup * 1000);
log(`warm-up done: ${counters.firstDone}/${ids.length} clients polling; measuring ${seconds} s`);
await Promise.all(ports.map((p) => fetch(`http://127.0.0.1:${p}/reset-stats`)));
measureFrom = Date.now();
measuring = true;
await sleep(seconds * 1000);
senderRun = false;
await senderLoop;
// Lines sent in the last seconds still arrive.
await sleep(3_000);
measuring = false;
const cpu = await Promise.all(ports.map(async (p) => ({ port: p, ...(await stats(p)) })));
running = false;
stopServers();
await Promise.race([Promise.allSettled(loops), sleep(3_000)]);

const expected = sent * ids.length;
const p50 = pct(latencies, 0.5);
const p95 = pct(latencies, 0.95);
const p99 = pct(latencies, 0.99);
const summary = {
  clients: ids.length,
  processes: ports.length,
  seconds,
  linesSent: sent,
  deliveries: latencies.length,
  delivered: expected ? latencies.length / expected : 0,
  delayMs: { p50, p95, p99, max: latencies.length ? Math.max(...latencies) : NaN },
  cpuShare: cpu.map((c) => ({ port: c.port, share: c.cpuMs / c.wallMs, waiting: c.waiting })),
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
