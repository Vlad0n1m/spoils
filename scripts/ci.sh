#!/usr/bin/env bash
# The CI pipeline of every PR (HEX_WORLD_PLAN §0.2, §0.4, WP-17), runnable locally, steps in sequence
# (heavy steps never in parallel: one 18 GB Mac runs several agents). .github/workflows/ci.yml runs the
# same script.
#
#   scripts/ci.sh [--base <git-rev>] [--only "<step>"]
#     --base   base revision of the schema drift check B (default: merge-base with main)
#     --only   run one step by its name (e.g. --only "host map"); deploy-scripts.test.mjs runs the
#              host map step this way, so the test and CI share one command line
#
# Needs: pnpm install done, a local Postgres for the database steps. The DB-backed infra tests run on
# the infra test database (apps/web/scripts/infra-test-db.ts: the package's own DATABASE_URL when it
# names a local test database, else extract_test_infra on DRIFT_PG_URL, default
# postgresql://localhost:5432) and FAIL without Postgres here (INFRA_PG_REQUIRED=1), they never skip.
# The drift check's own throw-away databases: ${DRIFT_DB_PREFIX:-schema_drift_test}_<pid>_{a,b}.
# The web's own DB test suites are not part of it.
set -euo pipefail
export INFRA_PG_REQUIRED=1
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
BASE_ARGS=()
ONLY=""
while [ $# -gt 0 ]; do
  case "$1" in
    --base) BASE_ARGS=(--base "${2:?--base needs a revision}"); shift 2 ;;
    --only) ONLY="${2:?--only needs a step name}"; shift 2 ;;
    *) echo "ci.sh: unknown argument $1" >&2; exit 2 ;;
  esac
done

STEPS_RUN=0
# step <name> <command...>: one CI step; with --only, every other step is skipped.
step() {
  local name="$1"
  shift
  if [ -n "$ONLY" ] && [ "$ONLY" != "$name" ]; then return 0; fi
  echo
  echo "== $name"
  "$@"
  STEPS_RUN=$((STEPS_RUN + 1))
}

# Packages one at a time (a bare `pnpm -r test` runs four at once: the wall-clock assertions compete for
# CPU). game-server last and alone, with ONE announced retry: its wall-clock assertions (map-boot.test.ts
# "room creation on a warm map is cheap" < 100 ms, planner.test.ts "planner p95 < 1 ms") fail now and
# then on a busy shared runner and pass alone; a real regression fails both runs.
package_tests() {
  pnpm -r --workspace-concurrency=1 --filter '!game-server' test
  if ! pnpm --filter game-server test; then
    echo
    echo "!! game-server tests failed once; one retry (wall-clock assertions on a busy runner)"
    pnpm --filter game-server test
  fi
}

step "shared build"    pnpm shared:build
step "typecheck"       pnpm typecheck
step "package tests"   package_tests
step "infra tests"     pnpm test:infra
step "cron registry"   node scripts/ci/cron-registry.mjs
# The game host map (compose ↔ nginx) on the compose model with every profile docker-compose.yml
# declares — the same set the deploy scripts resolve (deploy/scripts/lib.sh compose_profiles).
step "host map"        bash deploy/scripts/host-map.sh
step "schema drift"    bash scripts/db/schema-drift.sh ${BASE_ARGS[@]+"${BASE_ARGS[@]}"}
# The iDos shell (deploy/idos-shell, outside the workspace: own npm and lockfile): npm ci when it has no
# node_modules, its typecheck with the web code it bundles, the refusal of a game server URL with a host path,
# and a release build whose bundle carries the maintenance banner and the bare wss://game.spoils.gg.
step "idos shell"      node scripts/ci/idos-shell.mjs

if [ "$STEPS_RUN" -eq 0 ]; then
  echo "ci.sh: no step named \"$ONLY\"" >&2
  exit 2
fi
echo
if [ -n "$ONLY" ]; then echo "== CI step ok: $ONLY"; else echo "== CI ok"; fi
