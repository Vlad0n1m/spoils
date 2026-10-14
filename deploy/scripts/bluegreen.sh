#!/usr/bin/env bash
# Game hosts and web containers of one VPS (HW §5.4, §15; docs/OPERATIONS.md "Хосты и blue/green").
# The only supported way to start, release and stop game hosts. Two colours of four hosts each:
# blue game-h1..h4 (ids <server>-h1..h4, /h1../h4/), green game-h1b..h4b (<server>-h1b..h4b, /h1b../h4b/).
#
#   bluegreen.sh status                      hosts, health, images, running rooms per host
#   bluegreen.sh up <colour> [--no-build]    build the colour's image from this checkout, start its hosts
#                                            one by one (each must turn healthy before the next)
#   bluegreen.sh move <from> <to>            every tile of <from> moves to its twin on <to> at its own
#                                            wipe (world_tiles.next_host_id; needs WP-7's 034_world.sql)
#   bluegreen.sh wait-drained <colour> [--timeout-min N]   until the colour runs no room (default 50)
#   bluegreen.sh down <colour> [--last]      stop the colour's hosts; refused while it runs a room, and
#                                            refused when it is the only live colour (--last: only with an
#                                            empty world, the maintenance window)
#   bluegreen.sh release <colour> [--no-build]   compatible release onto <colour>: up, move, wait-drained
#                                            of the other colour, down of the other colour; --no-build reuses
#                                            the colour's last image (rollback to the previous release)
#   bluegreen.sh restart-host <service>      one host (e.g. game-h2) while every other host of its colour
#                                            is healthy; its rooms are voided and reopen empty (HW §5.5)
#   bluegreen.sh web [--no-build|--rollback] new web image (the running one is kept as spoils-web:previous):
#                                            migrate --check with it, then web, then web2 (nginx sends traffic
#                                            to the healthy one meanwhile); --rollback: back to :previous
#
# Refuses to start a host whose GAME_SERVER_ID is already running in any container on this machine:
# the web voids every room of an id when a newer process of that id boots. Never restarts every host
# at once. Env: DATABASE_URL (optional, see lib.sh), HEALTH_TIMEOUT_S (default 120).
set -euo pipefail
SCRIPT_NAME=bluegreen
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

HEALTH_TIMEOUT_S="${HEALTH_TIMEOUT_S:-120}"
POLL_S="${POLL_S:-30}"

other_colour() {
  case "$1" in
    blue) echo green ;;
    green) echo blue ;;
    *) die "colour must be blue or green, got '$1'" 3 ;;
  esac
}

MODEL=""
# load_model: the compose model with both colours, after the static host map check (check-hosts.mjs).
# Runs in the main shell (never inside $(...)), so a failure stops the script.
load_model() {
  MODEL="$(compose_json)" || die "docker compose config failed" 3
  if ! printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - >/dev/null 2>&1; then
    printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - || true
    die "host map check failed (docker-compose.yml / deploy/nginx/spoils.conf)" 3
  fi
  HOSTS_BLUE="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list blue)" || die "cannot list blue hosts" 3
  HOSTS_GREEN="$(printf '%s' "$MODEL" | run_node deploy/scripts/check-hosts.mjs --compose-json - --list green)" || die "cannot list green hosts" 3
  [ -n "$HOSTS_BLUE" ] && [ -n "$HOSTS_GREEN" ] || die "no blue or no green game hosts in docker-compose.yml" 3
}
HOSTS_BLUE=""
HOSTS_GREEN=""

# hosts <colour>: "service id path port" lines of the colour.
hosts() {
  case "$1" in
    blue) printf '%s\n' "$HOSTS_BLUE" ;;
    green) printf '%s\n' "$HOSTS_GREEN" ;;
    *) die "colour must be blue or green, got '$1'" 3 ;;
  esac
}

host_services() { hosts "$1" | awk '{print $1}'; }
host_ids() { hosts "$1" | awk '{print $2}'; }

# live_containers <game server id>: names of running (or restarting) containers carrying that id.
live_containers() {
  docker ps --filter "label=spoils.game-server-id=$1" --format '{{.Names}}'
}

# container_of <service>: the compose container of a service (running or not), empty when none.
container_of() {
  compose --profile blue --profile green ps -a -q "$1" 2>/dev/null | head -n 1
}

health_of() { # <container id>
  docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing
}

wait_healthy() { # <service>
  local svc="$1" waited=0 cid status
  while :; do
    cid="$(container_of "$svc")"
    status="$( [ -n "$cid" ] && health_of "$cid" || echo missing )"
    [ "$status" = healthy ] && { say "$svc healthy"; return 0; }
    case "$status" in
      unhealthy|exited|dead) die "$svc is $status; docker compose logs $svc" 1 ;;
    esac
    if [ "$waited" -ge "$HEALTH_TIMEOUT_S" ]; then
      die "$svc not healthy after ${HEALTH_TIMEOUT_S}s (status: $status); docker compose logs $svc" 1
    fi
    sleep 2
    waited=$((waited + 2))
  done
}

colour_healthy() { # <colour>: 0 when every host of the colour runs and is healthy
  local svc cid
  for svc in $(host_services "$1"); do
    cid="$(container_of "$svc")"
    [ -n "$cid" ] && [ "$(health_of "$cid")" = healthy ] || return 1
  done
  return 0
}

colour_running_any() { # <colour>: 0 when any host of the colour has a live container
  local id
  for id in $(host_ids "$1"); do
    [ -n "$(live_containers "$id")" ] && return 0
  done
  return 1
}

running_rooms() { # <colour>: rooms (raids rows) still running on its hosts
  # shellcheck disable=SC2046
  db_value "select count(*) from raids where status = 'running' and server_id in ($(sql_list $(host_ids "$1")))"
}

world_tiles_ready() {
  [ "$(db_value "select count(*) from information_schema.columns where table_schema = 'public' and table_name = 'world_tiles' and column_name in ('host_id', 'next_host_id')")" = 2 ]
}

web_healthy() {
  local cid
  cid="$(compose ps -q web 2>/dev/null | head -n 1)"
  [ -n "$cid" ] && [ "$(health_of "$cid")" = healthy ]
}

# ---------------------------------------------------------------- commands

cmd_status() {
  local colour svc id path port cid st
  for colour in blue green; do
    say "$colour:"
    while read -r svc id path port; do
      cid="$(container_of "$svc")"
      st="$( [ -n "$cid" ] && health_of "$cid" || echo stopped )"
      printf '  %-10s %-10s %-6s 127.0.0.1:%-5s %s\n' "$svc" "$id" "$path" "$port" "$st"
    done <<EOF
$(hosts "$colour")
EOF
  done
  for svc in web web2; do
    cid="$(compose ps -a -q "$svc" 2>/dev/null | head -n 1)"
    printf '  %-10s %s\n' "$svc" "$( [ -n "$cid" ] && health_of "$cid" || echo stopped )"
  done
  say "running rooms per host (raids):"
  rooms_per_host \
    | sed 's/^/  /' || warn "database not reachable"
}

cmd_up() {
  local colour="$1" build=1 svc id first
  shift
  [ "${1:-}" = "--no-build" ] && build=0
  other_colour "$colour" >/dev/null
  web_healthy || die "web is not healthy: start it first (docker compose up -d)" 1
  for id in $(host_ids "$colour"); do
    if [ -n "$(live_containers "$id")" ]; then
      die "GAME_SERVER_ID $id is already running ($(live_containers "$id" | tr '\n' ' ')): a second process with a live id would void its rooms. Use status / down / restart-host" 2
    fi
  done
  first="$(host_services "$colour" | head -n 1)"
  if [ "$build" = 1 ]; then
    say "building the $colour image from this checkout ($first)"
    compose --profile "$colour" build "$first"
  fi
  for svc in $(host_services "$colour"); do
    say "starting $svc"
    compose --profile "$colour" up -d --no-deps --no-build "$svc"
    wait_healthy "$svc"
  done
  say "$colour is up"
}

cmd_move() {
  local from="$1" to="$2" pairs="" a b
  [ "$(other_colour "$from")" = "$to" ] || die "move goes from one colour to the other" 3
  world_tiles_ready || die "world_tiles.host_id / next_host_id do not exist: the tile move needs WP-7 (034_world.sql)" 4
  colour_healthy "$to" || die "$to is not fully up and healthy: bluegreen.sh up $to first" 1
  # Pair the hosts by position: h1 ↔ h1b, ...
  while read -r a; do
    read -r b <&3 || die "colours have different host counts" 3
    sql_list "$a" "$b" >/dev/null
    pairs="$pairs when '$a' then '$b'"
  done <<EOF 3<<EOF3
$(host_ids "$from")
EOF
$(host_ids "$to")
EOF3
  # shellcheck disable=SC2046
  psql_run -f - <<SQL
begin;
set local lock_timeout = '2s';
update world_tiles set next_host_id = case host_id $pairs end
 where host_id in ($(sql_list $(host_ids "$from")));
insert into admin_audit (admin_nickname, action, target, new_value, note)
values ('ops', 'hosts.move', '$from>$to', jsonb_build_object('from', '$from', 'to', '$to'), 'deploy/scripts/bluegreen.sh move');
commit;
SQL
  say "tiles of $from move to $to on their own wipes (≤ one tile cycle)"
}

cmd_wait_drained() {
  local colour="$1" timeout_min=50 waited=0 n
  shift
  [ "${1:-}" = "--timeout-min" ] && timeout_min="${2:?}"
  other_colour "$colour" >/dev/null
  while :; do
    n="$(running_rooms "$colour")"
    [ "$n" = 0 ] && { say "$colour runs no room"; return 0; }
    [ "$waited" -ge $((timeout_min * 60)) ] && die "$colour still runs $n room(s) after ${timeout_min} min" 1
    say "$colour still runs $n room(s), waiting"
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

cmd_down() {
  local colour="$1" last=0 other n svc cid
  shift
  [ "${1:-}" = "--last" ] && last=1
  other="$(other_colour "$colour")"
  if [ "$last" = 0 ]; then
    colour_healthy "$other" || die "$other is not fully up and healthy: refusing to stop $colour, the last live colour (never stop every host at once; --last only in the maintenance window)" 2
  else
    n="$(db_value "select count(*) from raid_entries where status = 'active'")"
    [ "$n" = 0 ] || die "--last: $n player(s) still in a raid; the world must be empty (maintenance.sh wait-empty)" 2
  fi
  n="$(running_rooms "$colour")"
  [ "$n" = 0 ] || die "$colour still runs $n room(s): move its tiles and wait-drained first (stopping now would void them)" 2
  for svc in $(host_services "$colour"); do
    cid="$(container_of "$svc")"
    [ -n "$cid" ] || continue
    say "stopping $svc"
    compose --profile "$colour" stop "$svc"
    compose --profile "$colour" rm -f "$svc" >/dev/null
  done
  say "$colour is down"
}

cmd_release() {
  local colour="$1" other build_flag=""
  shift
  [ "${1:-}" = "--no-build" ] && build_flag="--no-build"
  other="$(other_colour "$colour")"
  colour_running_any "$colour" && die "$colour already has running hosts: status, then down $colour or release $other" 2
  colour_healthy "$other" || die "$other (the live colour) is not fully healthy: fix it before a release" 2
  world_tiles_ready || die "a release moves tiles (world_tiles.next_host_id): needs WP-7 (034_world.sql)" 4
  cmd_up "$colour" $build_flag
  cmd_move "$other" "$colour"
  cmd_wait_drained "$other" --timeout-min 50
  cmd_down "$other"
  say "release onto $colour done"
}

cmd_restart_host() {
  local svc="$1" colour="" s
  for s in blue green; do host_services "$s" | grep -qx "$svc" && colour="$s"; done
  [ -n "$colour" ] || die "$svc is not a game host service" 3
  for s in $(host_services "$colour"); do
    [ "$s" = "$svc" ] && continue
    cid="$(container_of "$s")"
    [ -n "$cid" ] && [ "$(health_of "$cid")" = healthy ] || die "$s is not healthy: restart one host at a time, only while the others run" 2
  done
  say "restarting $svc: its rooms are voided (gear back to the stash) and reopen empty (HW §5.5)"
  compose --profile "$colour" restart "$svc"
  wait_healthy "$svc"
}

cmd_web() {
  local mode="${1:-}" svc
  case "$mode" in ""|--no-build|--rollback) ;; *) die "web [--no-build | --rollback]" 3 ;; esac
  if [ "$mode" = --rollback ]; then
    # Migrations are additive, so the previous web runs on the new database: no schema check here.
    docker image inspect spoils-web:previous >/dev/null 2>&1 || die "no spoils-web:previous image to roll back to" 2
    for svc in web web2; do
      say "rolling $svc back to spoils-web:previous"
      WEB_TAG=previous compose up -d --no-deps --no-build "$svc"
      wait_healthy "$svc"
    done
    say "web rolled back; put WEB_TAG=previous into .env until a fixed build (a plain docker compose up would return to :current)"
    return 0
  fi
  if [ "$mode" != --no-build ]; then
    # Keep the running image under :previous for `web --rollback`.
    if docker image inspect "spoils-web:${WEB_TAG:-current}" >/dev/null 2>&1; then
      docker image tag "spoils-web:${WEB_TAG:-current}" spoils-web:previous
    fi
    say "building web and migrate images from this checkout"
    compose build migrate web
  fi
  say "migrate --check with the new image (the SQL migrations must already be applied: deploy/scripts/migrate.sh)"
  compose run --rm --no-deps -e MIGRATE_MODE=check migrate \
    || die "the database does not match the new schema.ts: run deploy/scripts/migrate.sh first; nothing restarted" 2
  for svc in web web2; do
    say "restarting $svc"
    compose up -d --no-deps --no-build "$svc"
    wait_healthy "$svc"
  done
  say "web is on the new image (rollback: bluegreen.sh web --rollback)"
}

[ $# -ge 1 ] || { sed -n '2,25p' "$0"; exit 3; }
cmd="$1"
shift
case "$cmd" in
  -h|--help) ;;
  web) ;;
  *) load_model ;;
esac
case "$cmd" in
  status) cmd_status ;;
  up) [ $# -ge 1 ] || die "up <colour>" 3; cmd_up "$@" ;;
  move) [ $# -eq 2 ] || die "move <from> <to>" 3; cmd_move "$@" ;;
  wait-drained) [ $# -ge 1 ] || die "wait-drained <colour>" 3; cmd_wait_drained "$@" ;;
  down) [ $# -ge 1 ] || die "down <colour>" 3; cmd_down "$@" ;;
  release) [ $# -ge 1 ] || die "release <colour> [--no-build]" 3; cmd_release "$@" ;;
  restart-host) [ $# -eq 1 ] || die "restart-host <service>" 3; cmd_restart_host "$1" ;;
  web) cmd_web "$@" ;;
  -h|--help) sed -n '2,25p' "$0" ;;
  *) die "unknown command $cmd" 3 ;;
esac
