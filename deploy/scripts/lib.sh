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
case "$HEARTBEAT_FRESH_S" in ''|*[!0-9]*) echo "HEARTBEAT_FRESH_S must be a number of seconds" >&2; exit 3 ;; esac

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
# The .env is the committed template (.env.example, what a VPS .env starts from): `config` merges
# env_file into the model, so a key of the template that lands on a non-game service (GAME_SERVER_ID=
# on web) shows up here, not first on the VPS. HOST_MAP_ENV_FILE overrides it (tests).
host_map_check() {
  local args=() p model profiles=""
  ISOLATED_DIR="$(mktemp -d)"
  cp "${HOST_MAP_ENV_FILE:-$ROOT/.env.example}" "$ISOLATED_DIR/.env" || die "cannot copy the env template" 3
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
# Services of the model that run no game server (web, web2, cron, migrate, postgres), space separated.
NON_GAME_SERVICES=""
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
  NON_GAME_SERVICES="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list non-game | tr '\n' ' ')" || die "cannot list the services" 3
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
# `docker run`. "-" for an empty project / service. An unlabelled container of THIS project whose
# service runs no game server (NON_GAME_SERVICES: web, web2, cron...) is not one even with the
# variable: the Steppe-era web got the whole .env (env_file), GAME_SERVER_ID=world-1 included.
game_containers() {
  local ids out name project service label env id
  ids="$(docker ps -q)" || return 1
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086
  out="$(docker inspect --format '{{.Name}}|{{index .Config.Labels "com.docker.compose.project"}}|{{index .Config.Labels "com.docker.compose.service"}}|{{index .Config.Labels "spoils.game-server-id"}}|{{range .Config.Env}}{{.}}{{"\t"}}{{end}}' $ids)" || return 1
  printf '%s\n' "$out" \
    | while IFS='|' read -r name project service label env; do
        [ -n "$name" ] || continue
        id="$label"
        if [ -z "$id" ]; then
          if [ "$project" = "$PROJECT" ] && [ -n "$service" ] && case " $NON_GAME_SERVICES " in *" $service "*) true ;; *) false ;; esac; then
            continue
          fi
          id="$(printf '%s' "$env" | tr '\t' '\n' | sed -n 's/^GAME_SERVER_ID=//p' | head -n 1)"
        fi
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

# db_count <sql>: a count(*) query; prints the number. Non-zero (and nothing printed) when psql fails or
# answers anything but a number: callers that gate a destructive step must never read a failed query
# as 0 (bash clears `set -e` inside $(...), so this check is explicit).
db_count() {
  local n
  n="$(db_value "$1")" || return 1
  case "$n" in ''|*[!0-9]*) return 1 ;; esac
  echo "$n"
}

# has_columns <table> <column>...: 0 when the table exists with every column (schema public), 1 when it
# does not, 2 when the database could not be asked (never read as "no such table").
has_columns() {
  local t="$1" n tname cols
  shift
  tname="$(sql_list "$t")" || return 2
  cols="$(sql_list "$@")" || return 2
  n="$(db_count "select count(*) from information_schema.columns where table_schema = 'public' and table_name = $tname and column_name in ($cols)")" || return 2
  [ "$n" = "$#" ]
}

# in_world: players in a raid (active raid entries) plus hops in flight (raid_hops reserved /
# committed, WP-8; 0 before that table exists). Zero = nobody's gear is at stake on any host.
# Fails (non-zero, nothing printed) when the database does not answer: an unreadable world is never
# an empty one (stop-legacy, down --last and stop-hosts act on this zero).
in_world() {
  local p h=0 rc=0
  p="$(db_count "select count(*) from raid_entries where status = 'active'")" || return 1
  has_columns raid_hops state || rc=$?
  case "$rc" in
    0) h="$(db_count "select count(*) from raid_hops where state in ('reserved', 'committed')")" || return 1 ;;
    1) ;;
    *) return 1 ;;
  esac
  echo $((p + h))
}

# window_set: 0 when a maintenance window is stored (economy_params.maintenance), 1 when none; stops
# the script when the database does not answer.
window_set() {
  local v
  v="$(db_value "select 1 from economy_params where key = 'maintenance'")" || die "database not reachable: cannot read the maintenance window" 1
  [ -n "$v" ]
}

# window_phase: the phase of the stored window now — none (no window), announced, closing, deploying,
# or malformed (the web reads it as no window: banner off, lobby open). maintenance-plan.mjs is the
# reference reading. Stops the script when the database does not answer.
window_phase() {
  local w
  w="$(db_value "select value::text from economy_params where key = 'maintenance'")" || die "database not reachable: cannot read the maintenance window" 1
  [ -n "$w" ] || { echo none; return 0; }
  run_node deploy/scripts/maintenance-plan.mjs --phase "$w" || true
}

# require_lobby_closed <what>: stops the script unless the stored window is past lobbyCloseAt (closing
# or deploying). Before that the lobby is open: a player may enter between the empty-world check and the
# stop, onto a host that is going down.
require_lobby_closed() {
  local phase
  phase="$(window_phase)" || exit 1
  case "$phase" in
    closing|deploying) ;;
    none) die "$1: no maintenance window scheduled (maintenance.sh schedule; the lobby is open)" 2 ;;
    malformed) die "$1: the stored maintenance window is malformed, the web reads it as none (lobby open): schedule it again" 2 ;;
    *) die "$1: the maintenance window is $phase, the lobby is still open: wait for lobbyCloseAt (maintenance.sh status), then wait-empty" 2 ;;
  esac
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
