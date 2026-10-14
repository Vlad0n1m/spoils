/**
 * Safe schema push: `migrate` without --force (HEX_WORLD_PLAN §0.2, §3 phase B step 2; HW §15).
 *
 * Compares src/db/schema.ts with the live database (drizzle-kit's own push diff) and
 *   --mode check     applies nothing; exit 0 only when the diff is empty (after the SQL migrations of
 *                    deploy/scripts/migrate.sh, and in CI: scripts/db/schema-drift.sh);
 *   --mode additive  (default, MIGRATE_MODE) applies the diff only when every statement is additive
 *                    (new tables, columns, indexes, enum values...), in one transaction with
 *                    lock_timeout 2 s; any destructive statement (DROP, RENAME, a type change...) or a
 *                    table / column / enum the schema does not know → nothing is applied, exit 2.
 *   --mode rollback  applies nothing; exit 0 when the database has every table, column and enum value
 *                    of this schema.ts — an older build (deploy/scripts/bluegreen.sh web --rollback)
 *                    runs on a database that newer, additive migrations extended; the newer objects are
 *                    listed and kept. Exit 2 when the database lacks something the build needs.
 * There is no force mode: a destructive change is a hand-written, reviewed SQL migration.
 *
 *   DATABASE_URL=… tsx scripts/db-migrate.ts [--check | --mode check|additive|rollback] [--schema file.ts] [--json]
 *
 * Exit codes: 0 in sync / applied / compatible, 1 drift (check), 2 refused, 3 error (EXIT in db-migrate-lib.ts).
 * Never prints the database URL.
 */
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { config as loadEnv } from "dotenv";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  EXIT,
  classifyAll,
  hasUnknown,
  isNoopSetDefault,
  missingObjects,
  parseArgs,
  parseSetDefault,
  rollbackBlockers,
  unknownObjects,
  type DbObjects,
  type SnapshotLike,
} from "./db-migrate-lib";

type DrizzleKitApi = typeof import("drizzle-kit/api");

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");

// drizzle-kit's diff JSON.stringify-es snapshots that may hold BigInt defaults (same bridge as
// drizzle.config.ts): without it the diff throws on the live schema.
const origStringify = JSON.stringify;
JSON.stringify = ((value: unknown, replacer?: unknown, space?: string | number) => {
  const bridge = (key: string, val: unknown) => {
    let v = val;
    if (typeof replacer === "function") v = (replacer as (k: string, x: unknown) => unknown)(key, val);
    return typeof v === "bigint" ? v.toString() : v;
  };
  if (replacer === undefined || typeof replacer === "function") return origStringify(value, bridge, space);
  return origStringify(value, replacer as never, space);
}) as typeof JSON.stringify;

function log(msg: string): void {
  console.log(`[migrate] ${msg}`);
}
function fail(code: number, msg: string): never {
  console.error(`[migrate] ${msg}`);
  process.exit(code);
}

/**
 * drizzle-kit 0.28's pushSchema (the API behind `drizzle-kit push`) drops the bind parameters of its
 * introspection queries (`execute(sql.raw(query))`), so the one parameterized query — the name of a
 * composite primary key — fails with "there is no parameter $1" on any table with one. The CLI does
 * not have this bug. Load the CommonJS build (the ESM build's dynamic require of "fs" fails under tsx)
 * with that line sending the parameters to the pg pool. If drizzle-kit changes, refuse loudly.
 */
const PG_PUSH_QUERY = "const res = await drizzleInstance.execute(sql2.raw(query));\n      return res.rows;";
const PG_PUSH_QUERY_FIXED = "const res = await drizzleInstance.$client.query(query, params);\n      return res.rows;";
function loadDrizzleKitApi(): DrizzleKitApi {
  const req = createRequire(import.meta.url);
  const file = req.resolve("drizzle-kit/api");
  const src = readFileSync(file, "utf8");
  const at = src.indexOf(PG_PUSH_QUERY);
  if (at < 0 || src.indexOf(PG_PUSH_QUERY, at + 1) >= 0) {
    throw new Error("drizzle-kit/api changed (pushSchema's query wrapper): re-check scripts/db-migrate.ts against the new version");
  }
  const M = Module as unknown as {
    new (id: string): { filename: string; paths: string[]; exports: unknown; _compile(code: string, filename: string): void };
    _nodeModulePaths(dir: string): string[];
  };
  const m = new M(file);
  m.filename = file;
  m.paths = M._nodeModulePaths(path.dirname(file));
  m._compile(src.replace(PG_PUSH_QUERY, PG_PUSH_QUERY_FIXED), file);
  return m.exports as DrizzleKitApi;
}

async function dbObjects(pool: pg.Pool): Promise<DbObjects> {
  const tbl = await pool.query<{ table_name: string }>(
    `select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`,
  );
  const tables: Record<string, string[]> = {};
  for (const r of tbl.rows) tables[r.table_name] = [];
  const cols = await pool.query<{ table_name: string; column_name: string; required: boolean }>(
    `select table_name, column_name,
            (is_nullable = 'NO' and column_default is null and is_identity = 'NO' and is_generated = 'NEVER') as required
       from information_schema.columns where table_schema = 'public' order by table_name, ordinal_position`,
  );
  const required: string[] = [];
  for (const r of cols.rows) {
    if (!tables[r.table_name]) continue;
    tables[r.table_name]!.push(r.column_name);
    if (r.required) required.push(`${r.table_name}.${r.column_name}`);
  }
  const en = await pool.query<{ typname: string; enumlabel: string }>(
    `select t.typname, e.enumlabel
       from pg_type t
       join pg_enum e on e.enumtypid = t.oid
       join pg_namespace n on n.oid = t.typnamespace
      where n.nspname = 'public'
      order by t.typname, e.enumsortorder`,
  );
  const enums: Record<string, string[]> = {};
  for (const r of en.rows) (enums[r.typname] ??= []).push(r.enumlabel);
  return { tables, enums, required };
}

/** Drops the SET DEFAULT statements that set a column's default to the value it already has. */
async function withoutNoops(pool: pg.Pool, statements: string[]): Promise<{ kept: string[]; noops: string[] }> {
  const kept: string[] = [];
  const noops: string[] = [];
  for (const sql of statements) {
    const p = parseSetDefault(sql);
    if (p) {
      const r = await pool.query<{ d: string | null }>(
        `select pg_get_expr(d.adbin, d.adrelid) as d
           from pg_attrdef d
           join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
           join pg_class c on c.oid = d.adrelid
           join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relname = $1 and a.attname = $2`,
        [p.table, p.column],
      );
      if (isNoopSetDefault(sql, r.rows[0]?.d)) {
        noops.push(sql);
        continue;
      }
    }
    kept.push(sql);
  }
  return { kept, noops };
}

/** drizzle-kit draws a spinner on stdout while it reads the database; keep the deploy log clean. */
async function quietStdout<T>(fn: () => Promise<T>): Promise<T> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    const s = typeof chunk === "string" ? chunk : Buffer.isBuffer(chunk) ? chunk.toString("utf8") : "";
    if (/Pulling schema from database|^(\u001b\[[0-9;]*[A-Za-z])+$/.test(s)) return true;
    return (write as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stdout.write;
  try {
    return await fn();
  } finally {
    process.stdout.write = write;
  }
}

async function main(): Promise<void> {
  let args;
  try {
    args = parseArgs(process.argv.slice(2), process.env);
  } catch (e) {
    fail(EXIT.ERROR, (e as Error).message);
  }
  loadEnv({ path: path.join(repoRoot, ".env"), quiet: true });
  loadEnv({ path: path.join(repoRoot, ".env.local"), quiet: true });
  const url = process.env.DATABASE_URL?.trim();
  if (!url) fail(EXIT.ERROR, "DATABASE_URL is empty");

  const schemaFile = path.resolve(process.cwd(), args.schemaPath ?? path.join(here, "../src/db/schema.ts"));
  const imports = (await import(pathToFileURL(schemaFile).href)) as Record<string, unknown>;
  const { generateDrizzleJson, pushSchema } = loadDrizzleKitApi();

  const pool = new pg.Pool({ connectionString: url, max: 4, application_name: "spoils-migrate" });
  try {
    // 1. Objects the schema does not know: a push would drop them. Refuse before the diff, which
    //    would otherwise stop at drizzle-kit's interactive rename prompt.
    const snapshot = generateDrizzleJson(imports) as unknown as SnapshotLike;
    const objects = await dbObjects(pool);
    const unknown = unknownObjects(snapshot, objects);
    if (args.mode === "rollback") {
      // An older build on a newer database: never diff (the newer objects would show up as drops),
      // only make sure every object this build reads or writes exists.
      const missing = missingObjects(snapshot, objects);
      const blockers = rollbackBlockers(unknown, objects);
      if (args.json) {
        console.log(JSON.stringify({ ok: !hasUnknown(missing) && blockers.length === 0, mode: args.mode, missing, blockers, newer: unknown, statements: [] }));
      }
      if (blockers.length > 0) {
        console.error("[migrate] newer NOT NULL column(s) without a default on tables this build writes (its INSERTs leave them out and fail):");
        for (const c of blockers) console.error(`  ! column ${c}`);
        fail(EXIT.DESTRUCTIVE, "rollback refused: give them a default (or drop NOT NULL) in a SQL migration first; nothing applied");
      }
      if (hasUnknown(missing)) {
        console.error("[migrate] the database lacks objects of src/db/schema.ts (this build would fail on them):");
        for (const t of missing.tables) console.error(`  ! table ${t}`);
        for (const c of missing.columns) console.error(`  ! column ${c}`);
        for (const e of missing.enums) console.error(`  ! enum ${e}`);
        for (const v of missing.enumValues) console.error(`  ! enum value ${v}`);
        fail(EXIT.DESTRUCTIVE, "rollback refused: this build does not match the database; nothing applied");
      }
      const newer = unknown.tables.length + unknown.columns.length + unknown.enums.length + unknown.enumValues.length;
      log(`rollback: the database has every object of src/db/schema.ts (${newer} newer object(s) kept, nothing applied)`);
      return;
    }
    if (hasUnknown(unknown)) {
      if (args.json) console.log(JSON.stringify({ ok: false, mode: args.mode, unknown, statements: [] }));
      console.error("[migrate] the database has objects that src/db/schema.ts lacks (a push would drop them):");
      for (const t of unknown.tables) console.error(`  ! table ${t}`);
      for (const c of unknown.columns) console.error(`  ! column ${c}`);
      for (const e of unknown.enums) console.error(`  ! enum ${e}`);
      for (const v of unknown.enumValues) console.error(`  ! enum value ${v}`);
      fail(
        args.mode === "check" ? EXIT.DRIFT : EXIT.DESTRUCTIVE,
        "mirror them in schema.ts (the SQL migration's block) or drop them in a reviewed SQL migration; nothing applied",
      );
    }

    // 2. drizzle-kit's push diff (the statements `drizzle-kit push` would run).
    const { hasDataLoss, warnings, statementsToExecute } = await quietStdout(() => pushSchema(imports, drizzle(pool) as never));
    const { kept, noops } = await withoutNoops(pool, statementsToExecute);
    if (noops.length > 0) log(`ignored ${noops.length} no-op SET DEFAULT statement(s) (drizzle-kit re-emits them on every push)`);
    const classified = classifyAll(kept);
    const destructive = classified.filter((s) => s.kind === "destructive");
    if (args.json) console.log(JSON.stringify({ ok: classified.length === 0, mode: args.mode, hasDataLoss, statements: classified }));
    if (classified.length === 0) {
      log("schema is in sync with src/db/schema.ts (empty diff)");
      return;
    }
    for (const s of classified) {
      const line = `  ${s.kind === "additive" ? "+" : "!"} ${s.sql.replace(/\s+/g, " ").trim()}${s.reason ? `   -- ${s.reason}` : ""}`;
      if (s.kind === "additive") console.log(line);
      else console.error(line);
    }
    for (const w of warnings) console.error(`  warning: ${w}`);

    if (args.mode === "check") {
      fail(EXIT.DRIFT, `schema drift: ${classified.length} statement(s) between the database and src/db/schema.ts`);
    }
    if (hasDataLoss || destructive.length > 0) {
      fail(
        EXIT.DESTRUCTIVE,
        `refused: ${destructive.length} destructive statement(s)${hasDataLoss ? " and data loss" : ""}; nothing applied. ` +
          "Write a reviewed SQL migration (apps/web/migrations, deploy/scripts/migrate.sh); there is no --force",
      );
    }

    // 3. Additive only: one transaction, short lock wait (never queue behind a long raid transaction).
    log(`applying ${classified.length} additive statement(s) (lock_timeout 2s)`);
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '2s'");
      for (const s of classified) await client.query(s.sql);
      await client.query("commit");
    } catch (e) {
      await client.query("rollback").catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
    log("applied");
  } finally {
    await pool.end().catch(() => undefined);
  }
}

// A prompt that cannot be answered (no terminal) would leave the promise pending and let Node exit
// with code 0: never report success that way.
let finished = false;
const timeoutMs = Number(process.env.MIGRATE_TIMEOUT_MS) > 0 ? Number(process.env.MIGRATE_TIMEOUT_MS) : 300_000;
const timer = setTimeout(() => fail(EXIT.ERROR, `timed out after ${timeoutMs} ms`), timeoutMs);
timer.unref();
process.on("beforeExit", () => {
  if (!finished) fail(EXIT.ERROR, "stopped before finishing (an interactive prompt without a terminal?)");
});
main().then(
  () => {
    finished = true;
    clearTimeout(timer);
  },
  (e: unknown) => {
    const err = e as { message?: string; code?: string };
    fail(EXIT.ERROR, `failed: ${err.code ? `${err.code} ` : ""}${err.message ?? String(e)}`);
  },
);
