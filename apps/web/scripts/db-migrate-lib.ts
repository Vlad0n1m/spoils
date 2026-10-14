/**
 * Pure helpers of the safe schema push (scripts/db-migrate.ts, HEX_WORLD_PLAN §0.2, WP-17):
 * which statements of a drizzle-kit push are additive (safe on a live database) and which DB objects
 * the schema does not know (a push would drop them). No database, no drizzle-kit here: unit-tested.
 */

export type StatementKind = "additive" | "destructive";

export interface ClassifiedStatement {
  sql: string;
  kind: StatementKind;
  /** Why it is destructive (empty for additive). */
  reason: string;
}

/** Collapses whitespace and strips `--` line comments; the statement text drizzle-kit generates. */
function normalize(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ID = String.raw`(?:"(?:[^"]|"")+"|[A-Za-z_][\w$]*)`;
const QUALIFIED = String.raw`${ID}(?:\.${ID})?`;

/**
 * Additive = cannot lose or rewrite data and keeps the previous web build working: new tables,
 * indexes, types, sequences, schemas, new enum values, new columns, new constraints (they may fail on
 * existing rows, which loses nothing), a new column default. Everything else — DROP, RENAME, TRUNCATE,
 * a column type change, SET/DROP NOT NULL, DROP DEFAULT, DELETE/UPDATE — is destructive: such a change
 * goes into a hand-written SQL migration (deploy/scripts/migrate.sh), never through migrate.
 */
const ADDITIVE: RegExp[] = [
  new RegExp(String.raw`^CREATE TABLE (?:IF NOT EXISTS )?${QUALIFIED} ?\(`, "i"),
  new RegExp(String.raw`^CREATE (?:UNIQUE )?INDEX (?:CONCURRENTLY )?(?:IF NOT EXISTS )?${ID} ON `, "i"),
  new RegExp(String.raw`^CREATE TYPE ${QUALIFIED} AS ENUM ?\(`, "i"),
  new RegExp(String.raw`^CREATE SEQUENCE (?:IF NOT EXISTS )?${QUALIFIED}`, "i"),
  new RegExp(String.raw`^CREATE SCHEMA (?:IF NOT EXISTS )?${ID};?$`, "i"),
  new RegExp(String.raw`^ALTER TYPE ${QUALIFIED} ADD VALUE `, "i"),
  new RegExp(String.raw`^ALTER TABLE (?:ONLY )?${QUALIFIED} ADD COLUMN `, "i"),
  new RegExp(String.raw`^ALTER TABLE (?:ONLY )?${QUALIFIED} ADD CONSTRAINT `, "i"),
  new RegExp(String.raw`^ALTER TABLE (?:ONLY )?${QUALIFIED} ALTER COLUMN ${ID} SET DEFAULT `, "i"),
];

/** drizzle-kit wraps a new foreign key in this block (idempotent ADD CONSTRAINT). */
const FK_BLOCK = new RegExp(
  String.raw`^DO \$\$ BEGIN ALTER TABLE (?:ONLY )?${QUALIFIED} ADD CONSTRAINT [^;]+; EXCEPTION WHEN duplicate_object THEN null; END \$\$;?$`,
  "i",
);

const DESTRUCTIVE_HINTS: [RegExp, string][] = [
  [/\bDROP\s+(TABLE|COLUMN|SCHEMA|TYPE|VIEW|MATERIALIZED VIEW|SEQUENCE|FUNCTION|POLICY|ROLE)\b/i, "drops data or an object"],
  [/\bDROP\s+(INDEX|CONSTRAINT)\b/i, "drops an index or a constraint (a hand-written migration must say so)"],
  [/\bTRUNCATE\b/i, "truncates a table"],
  [/\bDELETE\s+FROM\b/i, "deletes rows"],
  [/\bUPDATE\s+\S+\s+SET\b/i, "rewrites rows"],
  [/\bRENAME\b/i, "renames (the running build still uses the old name)"],
  [/\b(SET DATA TYPE|TYPE\s+\S+\s+USING)\b|\bALTER COLUMN \S+ (SET DATA )?TYPE\b/i, "changes a column type"],
  [/\bSET NOT NULL\b/i, "tightens a column to NOT NULL"],
  [/\bDROP NOT NULL\b/i, "loosens NOT NULL (hand-written migration)"],
  [/\bDROP DEFAULT\b/i, "drops a default the running build may rely on"],
];

/** The statement without its string literals and quoted identifiers (their text never counts). */
function withoutQuoted(s: string): string {
  return s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
}

/**
 * `ADD COLUMN ... NOT NULL` (or PRIMARY KEY) without a default: the running build does not know the
 * column, so every INSERT it makes into the table fails (and on a table with rows the statement itself
 * fails). An identity, generated or serial column fills itself. Per ADD COLUMN of a multi-column ALTER.
 */
function addsRequiredColumn(s: string): boolean {
  if (!/^ALTER TABLE/i.test(s)) return false;
  const parts = withoutQuoted(s).split(/\bADD\s+COLUMN\b/i).slice(1);
  return parts.some(
    (p) => /\bNOT\s+NULL\b|\bPRIMARY\s+KEY\b/i.test(p) && !/\bDEFAULT\b|\bGENERATED\b|\b(SMALL|BIG)?SERIAL\d?\b/i.test(p),
  );
}

export function classifyStatement(sql: string): ClassifiedStatement {
  const s = normalize(sql);
  // Several statements in one string: only the first would be judged by the allowlist below.
  if (!FK_BLOCK.test(s) && /;\s*\S/.test(withoutQuoted(s))) {
    return { sql, kind: "destructive", reason: "several statements in one (each must be judged on its own)" };
  }
  if (addsRequiredColumn(s)) {
    return { sql, kind: "destructive", reason: "a NOT NULL column without a default: the running build's INSERTs fail" };
  }
  // ADD COLUMN that also drops or retypes something in the same ALTER is not additive.
  const multiAction = /^ALTER TABLE/i.test(s) && /,\s*(DROP|ALTER|RENAME)\b/i.test(s);
  if (!multiAction && (ADDITIVE.some((re) => re.test(s)) || FK_BLOCK.test(s))) {
    return { sql, kind: "additive", reason: "" };
  }
  const hint = DESTRUCTIVE_HINTS.find(([re]) => re.test(s));
  return { sql, kind: "destructive", reason: hint ? hint[1] : "not on the additive allowlist" };
}

export function classifyAll(statements: readonly string[]): ClassifiedStatement[] {
  return statements.map(classifyStatement);
}

// ------------------------------------------------------------------ no-op SET DEFAULT

/** `ALTER TABLE "t" ALTER COLUMN "c" SET DEFAULT <expr>;` → its table, column and expression. */
export function parseSetDefault(sql: string): { table: string; column: string; expr: string } | null {
  const m = new RegExp(
    String.raw`^ALTER TABLE (?:ONLY )?(?:${ID}\.)?(${ID}) ALTER COLUMN (${ID}) SET DEFAULT (.+?);?$`,
    "i",
  ).exec(normalize(sql));
  if (!m) return null;
  const unquote = (id: string) => (id.startsWith('"') ? id.slice(1, -1).replace(/""/g, '"') : id.toLowerCase());
  return { table: unquote(m[1]!), column: unquote(m[2]!), expr: m[3]!.trim() };
}

/** A default expression without casts, outer parentheses and quotes around a plain number. */
export function normalizeDefault(expr: string): string {
  let s = expr.trim();
  for (let prev = ""; prev !== s; ) {
    prev = s;
    s = s.replace(/::[a-z_ ]+(\[\])?(\([0-9, ]+\))?$/i, "").trim();
    if (/^\(.*\)$/.test(s)) s = s.slice(1, -1).trim();
    if (/^'-?[0-9]+(\.[0-9]+)?'$/.test(s)) s = s.slice(1, -1);
  }
  // Keywords and functions are case-insensitive (now() / NOW()); a quoted literal is not.
  return s.includes("'") ? s : s.toLowerCase();
}

/**
 * drizzle-kit 0.28 re-emits `SET DEFAULT 0` on every push for a bigint column with `.default(sql\`0\`)`
 * (users.balance_cents, match_participants.payout_cents / delta_cents): it compares its own text with
 * the introspected one. Setting a default to the value it already has changes nothing: not drift.
 */
export function isNoopSetDefault(sql: string, currentDefault: string | null | undefined): boolean {
  const p = parseSetDefault(sql);
  if (!p || currentDefault == null) return false;
  return normalizeDefault(p.expr) === normalizeDefault(currentDefault);
}

// ------------------------------------------------------------------ objects the schema does not know

/** The part of a drizzle-kit PG snapshot this check reads (generateDrizzleJson). */
export interface SnapshotLike {
  tables: Record<string, { name: string; schema: string; columns: Record<string, { name: string }> }>;
  enums: Record<string, { name: string; schema: string; values: string[] }>;
}

/** What the live database has (information_schema / pg_catalog, schema `public`). */
export interface DbObjects {
  /** table name → its column names */
  tables: Record<string, string[]>;
  /** enum type name → its labels */
  enums: Record<string, string[]>;
  /**
   * `table.column` of the columns an INSERT must name: NOT NULL, no default, not identity, not
   * generated (rollback mode: a newer one of these breaks an older build's INSERTs).
   */
  required?: string[];
}

export interface UnknownObjects {
  tables: string[];
  columns: string[];
  enums: string[];
  enumValues: string[];
}

/**
 * Objects of the database that the schema lacks: a push would drop them (and drizzle-kit would stop
 * at an interactive "renamed or dropped?" prompt when the same table also gets a new column). Found
 * before the diff runs, so migrate refuses instead of hanging on a prompt without a terminal.
 */
export function unknownObjects(snapshot: SnapshotLike, db: DbObjects, schemaName = "public"): UnknownObjects {
  const tables = new Map<string, Set<string>>();
  for (const t of Object.values(snapshot.tables)) {
    if ((t.schema || "public") !== schemaName) continue;
    tables.set(t.name, new Set(Object.values(t.columns).map((c) => c.name)));
  }
  const enums = new Map<string, Set<string>>();
  for (const e of Object.values(snapshot.enums)) {
    if ((e.schema || "public") !== schemaName) continue;
    enums.set(e.name, new Set(e.values));
  }
  const out: UnknownObjects = { tables: [], columns: [], enums: [], enumValues: [] };
  for (const [table, cols] of Object.entries(db.tables).sort(([a], [b]) => a.localeCompare(b))) {
    const known = tables.get(table);
    if (!known) {
      out.tables.push(table);
      continue;
    }
    for (const c of cols) if (!known.has(c)) out.columns.push(`${table}.${c}`);
  }
  for (const [name, values] of Object.entries(db.enums).sort(([a], [b]) => a.localeCompare(b))) {
    const known = enums.get(name);
    if (!known) {
      out.enums.push(name);
      continue;
    }
    for (const v of values) if (!known.has(v)) out.enumValues.push(`${name}.${v}`);
  }
  return out;
}

/**
 * Rollback mode: the newer columns (on tables the older build knows) that its INSERTs cannot leave out —
 * NOT NULL without a default. The older build never names them, so every such INSERT fails.
 */
export function rollbackBlockers(newer: UnknownObjects, db: DbObjects): string[] {
  const required = new Set(db.required ?? []);
  return newer.columns.filter((c) => required.has(c));
}

export function hasUnknown(u: UnknownObjects): boolean {
  return u.tables.length + u.columns.length + u.enums.length + u.enumValues.length > 0;
}

/**
 * Objects of the schema that the database lacks: tables, columns, enums and enum values an older build
 * would read or write. Empty = the database is a superset of the schema, which is what a rolled-back
 * build needs after additive migrations (rollback mode): the newer objects stay, the build ignores them.
 */
export function missingObjects(snapshot: SnapshotLike, db: DbObjects, schemaName = "public"): UnknownObjects {
  const out: UnknownObjects = { tables: [], columns: [], enums: [], enumValues: [] };
  const tables = Object.values(snapshot.tables)
    .filter((t) => (t.schema || "public") === schemaName)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const t of tables) {
    const have = db.tables[t.name];
    if (!have) {
      out.tables.push(t.name);
      continue;
    }
    for (const c of Object.values(t.columns)) if (!have.includes(c.name)) out.columns.push(`${t.name}.${c.name}`);
  }
  const enums = Object.values(snapshot.enums)
    .filter((e) => (e.schema || "public") === schemaName)
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const e of enums) {
    const have = db.enums[e.name];
    if (!have) {
      out.enums.push(e.name);
      continue;
    }
    for (const v of e.values) if (!have.includes(v)) out.enumValues.push(`${e.name}.${v}`);
  }
  return out;
}

// ------------------------------------------------------------------ CLI arguments

/**
 * check: apply nothing, exit 1 on any diff (deploy gate). additive: apply additive statements only.
 * rollback: apply nothing; exit 0 when the database has every table, column and enum value of this
 * schema (an older build on a database that newer, additive migrations extended), else exit 2.
 */
export type MigrateMode = "check" | "additive" | "rollback";

export interface MigrateArgs {
  mode: MigrateMode;
  schemaPath: string | null;
  json: boolean;
}

/** `--check` / `--mode check|additive|rollback` / `--schema <file>` / `--json`; MIGRATE_MODE is the default mode. */
export function parseArgs(argv: readonly string[], env: Readonly<Record<string, string | undefined>> = {}): MigrateArgs {
  let mode: string = env.MIGRATE_MODE?.trim() || "additive";
  let schemaPath: string | null = null;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--check") mode = "check";
    else if (a === "--json") json = true;
    else if (a === "--mode") mode = argv[++i] ?? "";
    else if (a.startsWith("--mode=")) mode = a.slice("--mode=".length);
    else if (a === "--schema") schemaPath = argv[++i] ?? null;
    else if (a.startsWith("--schema=")) schemaPath = a.slice("--schema=".length);
    else throw new Error(`unknown argument ${a}`);
  }
  // There is deliberately no "force" mode: a destructive change is a hand-written SQL migration.
  if (mode !== "check" && mode !== "additive" && mode !== "rollback") {
    throw new Error(`MIGRATE_MODE must be check, additive or rollback, got "${mode}"`);
  }
  return { mode, schemaPath, json };
}

/** Exit codes, also read by deploy/scripts/migrate.sh and scripts/db/schema-drift.sh. */
export const EXIT = {
  OK: 0,
  /** check mode: the diff is not empty (schema drift). */
  DRIFT: 1,
  /**
   * a destructive statement or an object the schema does not know: nothing was applied (rollback mode:
   * the database lacks an object of the schema).
   */
  DESTRUCTIVE: 2,
  /** connection, timeout, an interactive prompt, a bad argument. */
  ERROR: 3,
} as const;
