#!/usr/bin/env bash
# SQL migrations BEFORE a deploy (HEX_WORLD_PLAN §0.2, §3; HW §15; docs/OPERATIONS.md "Миграции").
# Applies the given apps/web/migrations files with psql (ON_ERROR_STOP, lock_timeout 2s for every
# statement unless the file sets its own), then checks with the safe push of THIS checkout
# (apps/web/scripts/db-migrate.ts --check) that the database now matches its schema.ts: an empty diff
# means the new web can go live; anything else stops the deploy. Never runs drizzle-kit push --force.
#
#   deploy/scripts/migrate.sh [options] <NNN | path/to/file.sql>...      e.g. migrate.sh 034 035 036 041
#   deploy/scripts/migrate.sh --check-only                                 only the empty-diff check
#
#   --dry-run            list and lint the files, apply nothing, no check
#   --no-check           skip the empty-diff check (e.g. several steps in a row; run --check-only last)
#   --backup <dir>       pg_dump -Fc of the database into <dir> first
#   --allow-destructive  apply a file the lint flags (DROP TABLE/COLUMN, TRUNCATE, DELETE, RENAME, a
#                        type change); a file may instead carry the line `-- migrate: destructive-ok`
#
# Database: DATABASE_URL (psql on the host), else the compose `postgres` container (lib.sh). The check
# runs the migrate image of this checkout in compose mode (built as spoils-migrate:candidate, never
# :current), or apps/web/node_modules/.bin/tsx with DATABASE_URL. Migrations are idempotent: re-running
# is safe. Run it BEFORE the maintenance window's lobby close (plan §3 phase B step 2): additive
# migrations keep the running build working, and a failure shows up before the world is closed.
# Exit: 0 applied and in sync, 1 a file failed, 2 refused by the lint or the check found drift, 3 usage.
set -euo pipefail
SCRIPT_NAME=migrate
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

MIGRATIONS="$ROOT/apps/web/migrations"
DRY=0
CHECK=1
CHECK_ONLY=0
BACKUP=""
ALLOW_DESTRUCTIVE=0
FILES=()

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --no-check) CHECK=0; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --backup) BACKUP="${2:?--backup needs a directory}"; shift 2 ;;
    --allow-destructive) ALLOW_DESTRUCTIVE=1; shift ;;
    -h|--help) sed -n '2,25p' "$0"; exit 0 ;;
    -*) die "unknown option $1" 3 ;;
    *)
      if [ -f "$1" ]; then
        FILES+=("$1")
      else
        case "$1" in *[!0-9]*|"") die "not a file or a migration number: $1" 3 ;; esac
        # shellcheck disable=SC2206
        matches=("$MIGRATIONS/$1"_*.sql)
        [ -f "${matches[0]}" ] || die "no migration $1 in apps/web/migrations" 3
        [ "${#matches[@]}" = 1 ] || die "migration number $1 is ambiguous: ${matches[*]}" 3
        FILES+=("${matches[0]}")
      fi
      shift
      ;;
  esac
done

[ "$CHECK_ONLY" = 1 ] || [ "${#FILES[@]}" -gt 0 ] || die "no migration given (e.g. migrate.sh 034 035), or --check-only" 3

# lint <file>: destructive statements outside `--` comments, one statement at a time (a statement may
# span lines: `ALTER TABLE t\n  DROP x;`). Prints "<first line>: <statement>" per offending statement.
# Postgres makes COLUMN optional, so `ALTER TABLE t DROP c`, `RENAME c TO d` and `ALTER c TYPE int` are
# caught as well as their COLUMN forms. Not flagged (as before): DROP CONSTRAINT / INDEX, DROP DEFAULT /
# NOT NULL, UPDATE — the idempotent rewrite of a CHECK and data backfills of existing migrations.
lint() {
  awk '
    function flag(stmt, line,    t, rest, w) {
      t = " " stmt " "
      gsub(/[ \t\r]+/, " ", t)
      if (t ~ /[^a-z0-9_](drop (table|column|schema|type|view|materialized view|sequence|function)|truncate|delete from|rename)[^a-z0-9_]/) return report(line, t)
      if (t ~ /[^a-z0-9_]alter (column )?[a-z0-9_"]+ (set data )?type[^a-z0-9_]/ && t !~ /^ alter type /) return report(line, t)
      if (t ~ /^ alter table /) {
        rest = t
        while (match(rest, / drop [a-z0-9_"]+/)) {
          w = substr(rest, RSTART + 6, RLENGTH - 6)
          if (w != "constraint" && w != "not" && w != "default" && w != "identity" && w != "expression") return report(line, t)
          rest = substr(rest, RSTART + RLENGTH)
        }
      }
    }
    function report(line, t) {
      sub(/^ +/, "", t)
      sub(/ +$/, "", t)
      if (length(t) > 160) t = substr(t, 1, 157) "..."
      print line ": " t
    }
    {
      text = tolower($0)
      sub(/--.*$/, "", text)
      if (stmt !~ /[^ \t\r]/) { stmt = ""; start = NR }
      stmt = stmt " " text
      while ((i = index(stmt, ";")) > 0) {
        flag(substr(stmt, 1, i - 1), start)
        stmt = substr(stmt, i + 1)
        start = NR
      }
    }
    END { if (stmt ~ /[^ \t\r]/) flag(stmt, start) }
  ' "$1"
}

check_in_sync() {
  say "checking the database against schema.ts of this checkout (empty diff required)"
  if [ -n "${DATABASE_URL:-}" ]; then
    [ -x "$ROOT/apps/web/node_modules/.bin/tsx" ] || die "apps/web/node_modules missing: pnpm install" 3
    (cd "$ROOT/apps/web" && node_modules/.bin/tsx scripts/db-migrate.ts --check) || return 1
  else
    # The candidate tag (as bluegreen.sh web): this check never moves spoils-migrate:current, which a
    # plain `docker compose up` would run.
    WEB_TAG=candidate compose build migrate >/dev/null || die "docker compose build migrate failed" 3
    WEB_TAG=candidate compose run --rm --no-deps -e MIGRATE_MODE=check migrate || return 1
  fi
}

if [ "$CHECK_ONLY" = 0 ]; then
  refused=0
  for f in "${FILES[@]}"; do
    bad="$(lint "$f")"
    marker=0
    grep -q '^-- migrate: destructive-ok' "$f" && marker=1
    if [ -n "$bad" ]; then
      if [ "$ALLOW_DESTRUCTIVE" = 1 ] || [ "$marker" = 1 ]; then
        warn "$(basename "$f"): destructive statements allowed ($( [ "$marker" = 1 ] && echo 'file marker' || echo '--allow-destructive')):"
        printf '%s\n' "$bad" | sed 's/^/    line /' >&2
      else
        warn "$(basename "$f"): destructive statements (migrations must be additive, HW §15):"
        printf '%s\n' "$bad" | sed 's/^/    line /' >&2
        refused=1
      fi
    fi
    grep -qi 'lock_timeout' "$f" || warn "$(basename "$f"): no lock_timeout in the file; this run sets 2s for every statement"
    [ "$refused" = 1 ] || say "$( [ "$DRY" = 1 ] && echo would apply || echo will apply ) $(basename "$f")"
  done
  [ "$refused" = 0 ] || die "refused: nothing applied (a reviewed destructive migration needs --allow-destructive or the file marker)" 2
  [ "$DRY" = 1 ] && { say "dry run: nothing applied"; exit 0; }

  if [ -n "$BACKUP" ]; then
    mkdir -p "$BACKUP"
    out="$BACKUP/extract-$(date -u +%Y%m%d-%H%M%S).dump"
    say "backup → $out"
    if [ -n "${DATABASE_URL:-}" ]; then
      pg_dump -Fc "$DATABASE_URL" >"$out"
    else
      compose exec -T postgres pg_dump -U postgres -Fc extract >"$out"
    fi
  fi

  for f in "${FILES[@]}"; do
    say "applying $(basename "$f")"
    # lock_timeout for every statement: a migration never queues behind a long raid transaction
    # (which would block every later query on that table). A file's own `set lock_timeout` wins.
    PGOPTIONS="-c lock_timeout=2s" psql_run -f - <"$f" || die "$(basename "$f") failed (lock_timeout? re-run: migrations are idempotent); later files not applied" 1
  done
fi

if [ "$CHECK" = 1 ] && [ "$DRY" = 0 ]; then
  if check_in_sync; then
    say "database in sync with schema.ts: the web of this checkout can be deployed"
  else
    die "schema drift after the migrations: do NOT deploy this web (a migration is missing or schema.ts lacks an object; scripts/db/schema-drift.sh)" 2
  fi
fi
