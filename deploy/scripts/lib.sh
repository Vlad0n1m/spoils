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
# `name:` of docker-compose.yml (the project keeps its old name: the postgres volume stays attached).
PROJECT=extract
# Processes of this machine for the duplicate GAME_SERVER_ID check (Linux; absent on macOS: skipped).
PROC_ROOT="${PROC_ROOT:-/proc}"
# A host is alive per the web when one of its rooms sent a heartbeat this recently: SERVER.OFFLINE_AFTER_MS
# (20 s, packages/shared/src/world-rules.ts) plus a margin. WP-7 contract: room_heartbeats.server_id, .at.
HEARTBEAT_FRESH_S="${HEARTBEAT_FRESH_S:-30}"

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

# compose_profiles <compose fn>: the profiles docker-compose.yml declares (blue, green, steppe today), one
# per line, from `config --profiles` — never a hand-written list, so CI (host-map.sh) and the deploy
# scripts always resolve the same services, also after a profile is added or removed (WP-19 drops
# steppe). An empty answer fails later, loudly: the host map check finds no hosts.
compose_profiles() {
  "$1" config --profiles
}

# compose_json: the resolved compose model with every profile enabled (both game-host colours and the
# Steppe server).
compose_json() {
  local args=() p
  for p in $(compose_profiles compose); do args+=(--profile "$p"); done
  compose ${args[@]+"${args[@]}"} config --format json
}

# compose_isolated <args...>: docker compose on this repository's docker-compose.yml from an empty
# project directory ($ISOLATED_DIR), so no .env of this machine is read: the committed defaults, as CI
# sees them.
compose_isolated() {
  docker compose --project-directory "$ISOLATED_DIR" -f "$COMPOSE_FILE_PATH" "$@"
}

# host_map_check: the static host map check (compose ↔ nginx, deploy/scripts/check-hosts.mjs) on the
# isolated compose model with every profile. deploy/scripts/host-map.sh = scripts/ci.sh step "host map".
host_map_check() {
  local args=() p model profiles=""
  ISOLATED_DIR="$(mktemp -d)"
  : > "$ISOLATED_DIR/.env"
  for p in $(compose_profiles compose_isolated); do
    args+=(--profile "$p")
    profiles="$profiles $p"
  done
  if ! model="$(compose_isolated ${args[@]+"${args[@]}"} config --format json)"; then
    rm -rf "$ISOLATED_DIR"
    die "docker compose config failed" 3
  fi
  rm -rf "$ISOLATED_DIR"
  say "profiles:${profiles:- none}"
  printf '%s' "$model" | run_node deploy/scripts/check-hosts.mjs --compose-json -
}

MODEL=""
HOSTS_BLUE=""
HOSTS_GREEN=""
HOSTS_STEPPE=""
# load_model: the compose model after the static host map check (check-hosts.mjs), and the hosts of
# each colour ("service id path port" lines). Runs in the main shell (never inside $(...)), so a
# failure stops the script.
load_model() {
  MODEL="$(compose_json)" || die "docker compose config failed" 3
  if ! printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - >/dev/null 2>&1; then
    printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - || true
    die "host map check failed (docker-compose.yml / deploy/nginx/spoils.conf)" 3
  fi
  HOSTS_BLUE="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list blue)" || die "cannot list blue hosts" 3
  HOSTS_GREEN="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list green)" || die "cannot list green hosts" 3
  HOSTS_STEPPE="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list steppe)" || die "cannot list the Steppe server" 3
  [ -n "$HOSTS_BLUE" ] && [ -n "$HOSTS_GREEN" ] || die "no blue or no green game hosts in docker-compose.yml" 3
}

# hosts <colour>: "service id path port" lines of the colour (steppe: "service id - port").
hosts() {
  case "$1" in
    blue) printf '%s\n' "$HOSTS_BLUE" ;;
    green) printf '%s\n' "$HOSTS_GREEN" ;;
    steppe) [ -z "$HOSTS_STEPPE" ] || printf '%s\n' "$HOSTS_STEPPE" ;;
    *) die "colour must be blue or green, got '$1'" 3 ;;
  esac
}
host_services() { hosts "$1" | awk 'NF {print $1}'; }
host_ids() { hosts "$1" | awk 'NF {print $2}'; }

# container_of <service>: the compose container of a service (running or not), empty when none.
container_of() {
  compose --profile blue --profile green --profile steppe ps -a -q "$1" 2>/dev/null | head -n 1
}

# running_image_of <service>: the image id its running container was created from, empty when none.
running_image_of() {
  local cid
  cid="$(compose --profile blue --profile green --profile steppe ps -q "$1" 2>/dev/null | head -n 1)"
  [ -n "$cid" ] || return 0
  docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true
}

# image_id <ref>: the local image id of a tag, empty when the tag does not exist.
image_id() {
  docker image inspect -f '{{.Id}}' "$1" 2>/dev/null || true
}

# game_containers: "name project service id" of every RUNNING container of this machine that runs a
# game server — the spoils.game-server-id label, else GAME_SERVER_ID in its environment: also an
# unlabelled container of an older compose file, another compose project (a stand) or a plain
# `docker run`. "-" for an empty project / service.
game_containers() {
  local ids name project service label env id
  ids="$(docker ps -q)" || return 1
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  docker inspect --format '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "spoils.game-server-id"}}|{{range .Config.Env}}{{.}}{{"\t"}}{{end}}' $ids \
    | while IFS='|' read -r name project service label env; do
        id="$label"
        [ -n "$id" ] || id="$(printf '%s' "$env" | tr '\t' '\n' | sed -n 's/^GAME_SERVER_ID=//p' | head -n 1)"
        [ -n "$id" ] || continue
        echo "${name#/} ${project:--} ${service:--} $id"
      done
}

# game_processes <id>: "pid command" of the processes of this machine whose environment has
# GAME_SERVER_ID=<id> (e.g. `pnpm --filter game-server start` outside docker; on Linux a container's
# process shows up here too). Needs /proc (Linux); readable only for own processes unless root.
game_processes() {
  local id="$1" f pid
  [ -d "$PROC_ROOT" ] || return 0
  for f in "$PROC_ROOT"/[0-9]*/environ; do
    [ -r "$f" ] || continue
    if tr '\0' '\n' <"$f" 2>/dev/null | grep -qx "GAME_SERVER_ID=$id"; then
      pid="${f#"$PROC_ROOT"/}"
      pid="${pid%/environ}"
      echo "$pid $(tr '\0' ' ' <"$PROC_ROOT/$pid/cmdline" 2>/dev/null | cut -c1-80)"
    fi
  done
}

# has_columns <table> <column>...: 0 when the table exists with every column (schema public).
has_columns() {
  local t="$1"
  shift
  # shellcheck disable=SC2046
  [ "$(db_value "select count(*) from information_schema.columns where table_schema = 'public' and table_name = '$(sql_list "$t" | tr -d "'")' and column_name in ($(sql_list "$@"))")" = "$#" ]
}

# in_world: players in a raid (active raid entries) plus hops in flight (raid_hops reserved /
# committed, WP-8; 0 before that table exists). Zero = nobody's gear is at stake on any host.
in_world() {
  local p h=0
  p="$(db_value "select count(*) from raid_entries where status = 'active'")"
  if has_columns raid_hops state; then h="$(db_value "select count(*) from raid_hops where state in ('reserved', 'committed')")"; fi
  echo $((p + h))
}

# window_set: 0 when a maintenance window is stored (economy_params.maintenance).
window_set() {
  [ -n "$(db_value "select 1 from economy_params where key = 'maintenance'")" ]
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
