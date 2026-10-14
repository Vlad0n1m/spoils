#!/usr/bin/env bash
# Schema drift check (HEX_WORLD_PLAN §0.2, WP-17): the SQL migrations in apps/web/migrations and the
# drizzle schema apps/web/src/db/schema.ts must describe the same database, or production breaks one
# of two ways:
#   A. an object only in SQL (an index, a CHECK, a partial unique index): the next schema push drops it.
#      Check: clean database → push schema.ts → every SQL migration (idempotent) → diff must be empty.
#   B. an object only in schema.ts (no SQL migration): production gets its schema from SQL before the
#      deploy (deploy/scripts/migrate.sh), so `migrate --check` fails on the day of the release.
#      Check: clean database → push schema.ts of the base revision → every SQL migration added or changed
#      since, each TWICE (a migration must be idempotent: migrate.sh may rerun it) → diff against the
#      current schema.ts must be empty.
# One script for a package's own check before its merge (WP-3 wrote the first one: base schema, its
# migrations twice, push diff) and for CI (WP-17, scripts/ci.sh). drizzle-kit's own noise (statements it
# repeats on a matching database) never counts: apps/web/scripts/db-migrate.ts compares, not push.
# Runs on a local Postgres only (two throw-away databases, dropped at the end). Never point it at
# production: it creates and drops databases.
#
#   scripts/db/schema-drift.sh [--base <git-rev>|none] [--schema <file.ts>] [--extra-sql <file.sql>]... [--keep]
#
#   --base       revision whose schema production is assumed to have (B). Default: $DRIFT_BASE, else
#                `git merge-base HEAD main`; `none` skips B.
#   --schema     schema module to compare against instead of apps/web/src/db/schema.ts (tests).
#   --extra-sql  one more SQL file applied after the migrations in A (tests: a synthetic drift).
#   --keep       keep the throw-away databases (their names are printed).
# Env: DRIFT_PG_URL   server URL without a database name, default postgresql://$PGHOST:$PGPORT
#                     (localhost:5432)
#      DRIFT_DB_PREFIX  name prefix of the throw-away databases, default schema_drift_test
# Exit: 0 no drift, 1 drift, 3 setup error. Needs psql and pnpm install (apps/web/node_modules).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WEB="$ROOT/apps/web"
TSX="$WEB/node_modules/.bin/tsx"
MIGRATE="$WEB/scripts/db-migrate.ts"
MIGRATIONS="$WEB/migrations"
# Migrations older than the drizzle-push baseline: they rename columns a fresh schema already has
# under the new names, so they cannot run on a database built from schema.ts. Production has had
# them for a long time.
PRE_BASELINE="001_lamports_to_cents.sql"

PG_URL="${DRIFT_PG_URL:-postgresql://${PGHOST:-localhost}:${PGPORT:-5432}}"
PG_URL="${PG_URL%/}"
PREFIX="${DRIFT_DB_PREFIX:-schema_drift_test}"
BASE="${DRIFT_BASE:-}"
SCHEMA="$WEB/src/db/schema.ts"
EXTRA_SQL=()
KEEP=0

die() { echo "[drift] $*" >&2; exit 3; }

while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE="${2:?--base needs a revision}"; shift 2 ;;
    --schema) SCHEMA="${2:?--schema needs a file}"; shift 2 ;;
    --extra-sql) EXTRA_SQL+=("${2:?--extra-sql needs a file}"); shift 2 ;;
    --keep) KEEP=1; shift ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    *) die "unknown argument $1" ;;
  esac
done

command -v psql >/dev/null || die "psql not found"
[ -x "$TSX" ] || die "apps/web/node_modules/.bin/tsx not found: run pnpm install first"
case "$SCHEMA" in /*) ;; *) SCHEMA="$PWD/$SCHEMA" ;; esac
[ -f "$SCHEMA" ] || die "schema file not found: $SCHEMA"
for f in ${EXTRA_SQL[@]+"${EXTRA_SQL[@]}"}; do [ -f "$f" ] || die "extra SQL not found: $f"; done
case "$PREFIX" in *[!a-z0-9_]*|"") die "DRIFT_DB_PREFIX must be [a-z0-9_]" ;; esac

if [ -z "$BASE" ]; then
  BASE="$(git -C "$ROOT" merge-base HEAD main 2>/dev/null || true)"
  [ -n "$BASE" ] || BASE=none
fi

DB_A="${PREFIX}_$$_a"
DB_B="${PREFIX}_$$_b"
TMP="$(mktemp -d "$WEB/.schema-drift-tmp.XXXXXX")"
cleanup() {
  rm -rf "$TMP"
  if [ "$KEEP" = 0 ]; then
    PGOPTIONS="-c client_min_messages=warning" psql -X -q "$PG_URL/postgres" -c "drop database if exists $DB_A" -c "drop database if exists $DB_B" >/dev/null 2>&1 || true
  else
    echo "[drift] kept databases $DB_A $DB_B"
  fi
}
trap cleanup EXIT

fresh_db() {
  PGOPTIONS="-c client_min_messages=warning" psql -X -q -v ON_ERROR_STOP=1 "$PG_URL/postgres" -c "drop database if exists $1" -c "create database $1" >/dev/null \
    || die "cannot create database $1 on $PG_URL (local Postgres running?)"
}

# migrate <db> <mode> <schema>: the safe push of apps/web/scripts/db-migrate.ts.
migrate() {
  DATABASE_URL="$PG_URL/$1" "$TSX" "$MIGRATE" --mode "$2" --schema "$3"
}

apply_sql() { # <db> <file>
  psql -X -q -v ON_ERROR_STOP=1 "$PG_URL/$1" -f "$2" >"$TMP/psql.log" 2>&1 || {
    cat "$TMP/psql.log" >&2
    die "$(basename "$2") failed on $1"
  }
}

drift=0

# ---------------------------------------------------------------- A: every SQL object is in schema.ts
echo "[drift] A: schema.ts + every SQL migration → empty diff"
fresh_db "$DB_A"
migrate "$DB_A" additive "$SCHEMA" >"$TMP/push-a.log" 2>&1 || { cat "$TMP/push-a.log" >&2; die "push of schema.ts into a clean database failed"; }
for f in "$MIGRATIONS"/*.sql; do
  [ "$(basename "$f")" = "$PRE_BASELINE" ] && continue
  apply_sql "$DB_A" "$f"
done
for f in ${EXTRA_SQL[@]+"${EXTRA_SQL[@]}"}; do apply_sql "$DB_A" "$f"; done
if migrate "$DB_A" check "$SCHEMA"; then
  echo "[drift] A: ok"
else
  rc=$?
  [ "$rc" = 1 ] || die "A: migrate --check failed with exit $rc"
  echo "[drift] A: DRIFT — the SQL migrations create objects that schema.ts lacks (a schema push would drop them):" >&2
  echo "[drift]    mirror them in schema.ts (uniqueIndex(...).where(...), check(...), as in 028–032)" >&2
  drift=1
fi

# ---------------------------------------------------------------- B: every schema.ts change has SQL
if [ "$BASE" = none ]; then
  echo "[drift] B: skipped (no base revision)"
else
  base_sha="$(git -C "$ROOT" rev-parse --verify --quiet "$BASE^{commit}")" || die "unknown base revision $BASE"
  echo "[drift] B: schema.ts of ${base_sha:0:10} + SQL migrations added or changed since (each twice) → empty diff"
  git -C "$ROOT" archive "$base_sha" apps/web/src/db | tar -x -C "$TMP" || die "cannot read apps/web/src/db at $BASE"
  base_schema="$TMP/apps/web/src/db/schema.ts"
  [ -f "$base_schema" ] || die "no apps/web/src/db/schema.ts at $BASE"
  # The extracted copy sits under apps/web, so drizzle-orm resolves from apps/web/node_modules.
  # Added since the base (any file the base lacks, untracked ones too) or changed since (the working
  # tree, as the package will merge it).
  git -C "$ROOT" ls-tree --name-only "$base_sha" apps/web/migrations/ | sed 's#.*/##' >"$TMP/base-migrations.txt"
  {
    for f in "$MIGRATIONS"/*.sql; do
      grep -qxF "$(basename "$f")" "$TMP/base-migrations.txt" || basename "$f"
    done
    git -C "$ROOT" diff --name-only --diff-filter=M "$base_sha" -- apps/web/migrations | grep '\.sql$' | sed 's#.*/##' || true
  } | sort -u >"$TMP/changed-migrations.txt"
  fresh_db "$DB_B"
  migrate "$DB_B" additive "$base_schema" >"$TMP/push-b.log" 2>&1 || { cat "$TMP/push-b.log" >&2; die "push of the base schema failed"; }
  added=0
  for f in "$MIGRATIONS"/*.sql; do
    name="$(basename "$f")"
    grep -qxF "$name" "$TMP/changed-migrations.txt" || continue
    echo "[drift] B: + $name (twice)"
    apply_sql "$DB_B" "$f"
    psql -X -q -v ON_ERROR_STOP=1 "$PG_URL/$DB_B" -f "$f" >"$TMP/psql.log" 2>&1 || {
      cat "$TMP/psql.log" >&2
      echo "[drift] B: $name is not idempotent: its second run failed" >&2
      exit 1
    }
    added=$((added + 1))
  done
  [ "$added" -gt 0 ] || echo "[drift] B: no SQL migration added or changed since the base"
  if migrate "$DB_B" check "$SCHEMA"; then
    echo "[drift] B: ok"
  else
    rc=$?
    [ "$rc" = 1 ] || die "B: migrate --check failed with exit $rc"
    echo "[drift] B: DRIFT — schema.ts changed since $BASE without a SQL migration (apps/web/migrations, number from HEX_WORLD_PLAN §0.2)" >&2
    drift=1
  fi
fi

if [ "$drift" = 0 ]; then echo "[drift] OK: no drift (base ${BASE})"; else echo "[drift] schema drift found" >&2; fi
exit "$drift"
