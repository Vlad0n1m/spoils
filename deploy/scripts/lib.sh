# Shared helpers of deploy/scripts/{migrate,bluegreen,maintenance}.sh. Sourced, not run.
# Bash 3.2 compatible (the scripts are tested on macOS; the VPS runs bash 5).
#
# Database access, two modes:
#   - DATABASE_URL set      → psql on the host to that URL (a stand, a local test database);
#   - DATABASE_URL unset    → psql inside the compose `postgres` container (the VPS: postgres is not
#                             published to the host). Never prints the URL.
# Node: the host's node when installed, else the cron service's image (node:20-bookworm-slim) with the
# repository mounted read-only at /repo.

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
COMPOSE_FILE_PATH="$ROOT/docker-compose.yml"
NODE_IMAGE="${NODE_IMAGE:-node:20-bookworm-slim}"

say() { echo "[$SCRIPT_NAME] $*"; }
warn() { echo "[$SCRIPT_NAME] $*" >&2; }
die() { echo "[$SCRIPT_NAME] $1" >&2; exit "${2:-1}"; }

# compose <args...>: docker compose for this repository's project, from any working directory.
compose() {
  docker compose --project-directory "$ROOT" -f "$COMPOSE_FILE_PATH" "$@"
}

# psql_run <psql args...>: psql in the selected mode; extra args (e.g. -v name=value, -f -) pass through.
psql_run() {
  if [ -n "${DATABASE_URL:-}" ]; then
    PGOPTIONS="${PGOPTIONS:-}" psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 "$@"
  else
    compose exec -T -e PGOPTIONS="${PGOPTIONS:-}" postgres psql -U postgres -d extract -X -q -v ON_ERROR_STOP=1 "$@"
  fi
}

# rooms_per_host: "server_id count" lines of the running rooms (raids rows).
rooms_per_host() {
  db_value "select coalesce(server_id, '-') || ' ' || count(*) from raids where status = 'running' group by server_id order by server_id"
}

# db_value <sql>: one value (unaligned, tuples only).
db_value() {
  psql_run -A -t -c "$1"
}

# run_node <script relative to the repo> <args...>: stdin passes through.
run_node() {
  local script="$1"
  shift
  if command -v node >/dev/null 2>&1; then
    node "$ROOT/$script" "$@"
  else
    docker run --rm -i -v "$ROOT:/repo:ro" -w /repo "$NODE_IMAGE" node "/repo/$script" "$@"
  fi
}

# compose_json: the resolved compose model with both game-host colours enabled.
compose_json() {
  compose --profile blue --profile green config --format json
}

# sql_list <word...>: 'a','b','c' for an IN (...) list. Values must be [A-Za-z0-9_-] (game server ids).
sql_list() {
  local out="" v
  for v in "$@"; do
    case "$v" in *[!A-Za-z0-9_-]*|"") die "unsafe id for SQL: $v" 3 ;; esac
    out="$out${out:+,}'$v'"
  done
  echo "$out"
}
