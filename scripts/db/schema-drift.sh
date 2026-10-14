#!/usr/bin/env bash
# Schema drift check (docs/HEX_WORLD_PLAN.md §0.2): the migration SQL of a work package and its block in
# apps/web/src/db/schema.ts must describe the same database, or `drizzle-kit push` on the server would drop or
# rebuild what the migration made (partial unique indexes, CHECKs, defaults).
#
#   scripts/db/schema-drift.sh [--base <git ref>] [--keep]
#
# 1. A scratch local database (extract_drift_<pid>, dropped at the end; --keep leaves it) gets the BASE branch's
#    schema.ts by `drizzle-kit push --force` — the database as production has it before this package.
# 2. A second push of the same base schema shows drizzle-kit's own noise (statements it repeats on a database that
#    already matches, e.g. bigint defaults): those are subtracted below.
# 3. Every migration in apps/web/migrations added or changed since BASE is applied twice (psql, ON_ERROR_STOP): the
#    migrations must be idempotent.
# 4. `drizzle-kit push --force` of this checkout's schema.ts: every statement beyond the noise is drift — the SQL and
#    schema.ts disagree. Exit 1 and print them; exit 0 when there are none.
# Needs a local Postgres (createdb / psql / dropdb on PATH, PG* env for the connection, default localhost:5432) and
# `pnpm install` done. Never point it at a shared database: it creates and drops its own.
set -euo pipefail

BASE="${DRIFT_BASE:-main}"
KEEP=0
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

ROOT="$(git rev-parse --show-toplevel)"
WEB="$ROOT/apps/web"
DB="extract_drift_$$"
HOST="${PGHOST:-localhost}"
PORT="${PGPORT:-5432}"
URL="postgresql://$HOST:$PORT/$DB"
TMP="$(mktemp -d)"
BASE_SCHEMA="$WEB/.drift-base.schema.ts"
BASE_CFG="$WEB/.drift-base.config.ts"

cleanup() {
  rm -f "$BASE_SCHEMA" "$BASE_CFG"
  rm -rf "$TMP"
  if [ "$KEEP" = 0 ]; then dropdb --if-exists -h "$HOST" -p "$PORT" "$DB" >/dev/null 2>&1 || true; else echo "kept database $DB"; fi
}
trap cleanup EXIT

git -C "$ROOT" rev-parse --verify --quiet "$BASE^{commit}" >/dev/null || { echo "base ref not found: $BASE" >&2; exit 2; }
git -C "$ROOT" show "$BASE:apps/web/src/db/schema.ts" > "$BASE_SCHEMA"
cat > "$BASE_CFG" <<CFG
import config from "./drizzle.config";
export default { ...config, schema: "./.drift-base.schema.ts" };
CFG

createdb -h "$HOST" -p "$PORT" "$DB"

# drizzle-kit push --force, verbose: prints the statements it runs. Keeps only the SQL (no ANSI, no banners).
push() { # $1 = config file, $2 = output file
  (cd "$WEB" && DATABASE_URL="$URL" pnpm exec drizzle-kit push --force --config="$1" > "$2.raw" 2>&1) || { cat "$2.raw" >&2; echo "drizzle-kit push failed" >&2; exit 2; }
  node - "$2.raw" "$2" <<'JS'
const fs = require("fs");
const raw = fs.readFileSync(process.argv[2], "utf8").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
const at = raw.indexOf("You are about to execute current statements:");
const out = [];
if (at >= 0) {
  let body = raw.slice(at).split("\n").slice(1).join("\n");
  const end = body.search(/\n\[[✓i!]\]|\nChanges applied/);
  if (end >= 0) body = body.slice(0, end);
  for (const st of body.split(/;\s*\n/)) {
    const s = st.replace(/\s+/g, " ").trim();
    if (s) out.push(s.endsWith(";") ? s : `${s};`);
  }
}
fs.writeFileSync(process.argv[3], out.join("\n") + (out.length ? "\n" : ""));
JS
}

echo "== base schema ($BASE) → $DB"
push .drift-base.config.ts "$TMP/base1.sql"
push .drift-base.config.ts "$TMP/noise.sql"
NOISE=$(wc -l < "$TMP/noise.sql" | tr -d ' ')
echo "   drizzle-kit noise on an unchanged database: $NOISE statement(s)"

MIGS=$(git -C "$ROOT" diff --name-only --diff-filter=AM "$BASE" -- apps/web/migrations | grep '\.sql$' | sort || true)
if [ -z "$MIGS" ]; then echo "== no migration added or changed since $BASE"; fi
for m in $MIGS; do
  echo "== apply $m (twice)"
  psql -h "$HOST" -p "$PORT" -d "$DB" -v ON_ERROR_STOP=1 -q -f "$ROOT/$m" > "$TMP/mig.log" 2>&1 || { cat "$TMP/mig.log" >&2; echo "migration failed: $m" >&2; exit 1; }
  psql -h "$HOST" -p "$PORT" -d "$DB" -v ON_ERROR_STOP=1 -q -f "$ROOT/$m" > "$TMP/mig.log" 2>&1 || { cat "$TMP/mig.log" >&2; echo "migration is not idempotent: $m" >&2; exit 1; }
done

echo "== this checkout's schema.ts against the migrated database"
push drizzle.config.ts "$TMP/head.sql"
DRIFT=$(grep -vxF -f "$TMP/noise.sql" "$TMP/head.sql" || true)
if [ -n "$DRIFT" ]; then
  echo "DRIFT: schema.ts and the migrations disagree; drizzle-kit push would run:" >&2
  echo "$DRIFT" >&2
  exit 1
fi
echo "OK: no drift (base $BASE, migrations: ${MIGS:-none})"
