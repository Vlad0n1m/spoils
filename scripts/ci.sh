#!/usr/bin/env bash
# The CI pipeline of every PR (HEX_WORLD_PLAN §0.2, §0.4, WP-17), runnable locally, steps in sequence
# (heavy steps never in parallel: one 18 GB Mac runs several agents). .github/workflows/ci.yml runs the
# same script.
#
#   scripts/ci.sh [--base <git-rev>]     base revision of the schema drift check B (default: merge-base with main)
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
if [ "${1:-}" = "--base" ]; then BASE_ARGS=(--base "${2:?--base needs a revision}"); fi

step() { echo; echo "== $*"; }

step "shared build";            pnpm shared:build
step "typecheck";               pnpm typecheck
step "package tests";           pnpm -r test
step "infra tests";             pnpm test:infra
step "cron registry";           node scripts/ci/cron-registry.mjs
step "host map";                (tmp="$(mktemp -d)"; touch "$tmp/.env"; docker compose --project-directory "$tmp" -f docker-compose.yml --profile blue --profile green config --format json | node deploy/scripts/check-hosts.mjs --compose-json -)
step "schema drift";            bash scripts/db/schema-drift.sh ${BASE_ARGS[@]+"${BASE_ARGS[@]}"}
echo
echo "== CI ok"
