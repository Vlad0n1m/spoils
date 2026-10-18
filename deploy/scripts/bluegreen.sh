#!/usr/bin/env bash
# Game hosts and web containers of one VPS (HW §5.4, §15; docs/OPERATIONS.md "Хосты и blue/green").
# The only supported way to start, release and stop game hosts. Two colours of four hosts each:
# blue game-h1..h4 (ids <server>-h1..h4, /h1../h4/), green game-h1b..h4b (<server>-h1b..h4b, /h1b../h4b/),
# plus the Steppe server `game-server` (profile steppe) for the rollback of the first cut-over.
#
#   bluegreen.sh status                      hosts, health, images, game containers, rooms per host,
#                                            tiles per host (world_tiles, moves) and fresh heartbeats
#   bluegreen.sh up <colour> [--no-build | --previous] [--takeover]
#                                            build the colour's image from this checkout (or reuse it:
#                                            --no-build; or run spoils-game:previous: --previous), start
#                                            its hosts one by one (each must turn healthy before the next)
#   bluegreen.sh move <from> <to>            every tile of <from> moves to its twin on <to> at its own
#                                            wipe (world_tiles.next_host_id; needs WP-7's 034_world.sql)
#   bluegreen.sh wait-drained <colour> [--timeout-min N]   until the colour runs no room (default 50)
#   bluegreen.sh down <colour> [--last [--abandon-empty-rooms]]
#                                            stop the colour's hosts; refused while it runs a room, and
#                                            refused when it is the only live colour (--last: only with an
#                                            empty world in the maintenance window past lobbyCloseAt; tags its image
#                                            spoils-game:previous; --abandon-empty-rooms: its rooms hold no
#                                            player — the rollback of a release whose tiles already opened)
#   bluegreen.sh release <colour> [--no-build]   compatible release onto <colour>: up, move, wait-drained
#                                            of the other colour, down of the other colour; --no-build reuses
#                                            the colour's last image (rollback to the previous release)
#   bluegreen.sh restart-host <service>      one host (e.g. game-h2) while every other host of its colour
#                                            is healthy; its rooms are voided and reopen empty (HW §5.5)
#   bluegreen.sh web [--no-build | --rollback]
#                                            build spoils-web/-migrate:candidate, migrate --check with it,
#                                            then promote it to :current (the deployed one becomes
#                                            :previous) and restart web, then web2; --rollback: back to
#                                            :previous (rollback schema check first)
#   bluegreen.sh stop-legacy                 the Steppe server (old compose `game-server`) down, its image
#                                            kept as spoils-game:steppe; only with an empty world
#   bluegreen.sh rollback-steppe             first cut-over only, before the iDos shell switch: hex hosts
#                                            down, web back to spoils-web:steppe, the Steppe server up
#
# Duplicate GAME_SERVER_ID (HW §5.4: never start an id that is alive): `up` refuses when a running
# container anywhere on this machine carries the id (label or environment, any compose project), when a
# process of this machine has it in its environment (/proc), and when the web's database sees it alive:
# a fresh room heartbeat (WP-7: room_heartbeats.server_id/.at) — that covers a process on another
# machine or stand pointed at the same database. Before WP-7 (no heartbeats) running rooms of the id
# refuse too, unless --takeover (you checked that no such process runs anywhere; the boot voids them).
# `up` also refuses (exit 3) a colour whose host count differs from world_servers.hosts of its world server:
# the web laid the tiles out over <server>-h1..hN once (HW §5.4), a missing host's tiles would never open.
# Never restarts every host at once. Env: DATABASE_URL (optional, see lib.sh), HEALTH_TIMEOUT_S (120).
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

# live_containers <game server id>: running containers carrying that id (label or environment).
live_containers() {
  game_containers | awk -v id="$1" '$4 == id {print $1}'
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

running_rooms() { # <colour>: rooms (raids rows) still running on its hosts; fails when the database does not answer
  local ids
  # shellcheck disable=SC2046
  ids="$(sql_list $(host_ids "$1"))" || return 1
  db_count "select count(*) from raids where status = 'running' and server_id in ($ids)"
}

# world_tiles_ready: 0 when WP-7's world_tiles.host_id / next_host_id exist, 1 when not; stops the
# script when the database does not answer (never read as "before WP-7").
world_tiles_ready() {
  local rc=0
  has_columns world_tiles host_id next_host_id || rc=$?
  [ "$rc" -le 1 ] || die "database not reachable: cannot tell whether world_tiles exists" 1
  return "$rc"
}

# tiles_left <colour>: world_tiles rows that stay on the colour after its rooms close — host_id on it
# and no move away (next_host_id unset or on the same colour): a tile WP-7 assigned to one of its
# hosts after `move` ran. Stopping the colour would leave such a tile without a host. 0 before WP-7.
tiles_left() {
  local rc=0 ids
  has_columns world_tiles host_id next_host_id || rc=$?
  case "$rc" in 0) ;; 1) echo 0; return 0 ;; *) return 1 ;; esac
  # shellcheck disable=SC2046
  ids="$(sql_list $(host_ids "$1"))" || return 1
  db_count "select count(*) from world_tiles where host_id in ($ids) and (next_host_id is null or next_host_id in ($ids))"
}

# map_world: the world server of the host map ("eu1" of eu1-h1; check-hosts.mjs allows one per file).
map_world() {
  host_ids blue | awk 'NF {print; exit}' | sed -E 's/-h[0-9]+b?$//'
}

# tiles_per_host: "host tiles [→ next n]" lines of this world server's world_tiles (WP-7): where each tile
# runs and where a scheduled move takes it on its wipe. Empty before 034. Fails when the database fails.
tiles_per_host() {
  local rc=0 world
  has_columns world_tiles host_id next_host_id || rc=$?
  case "$rc" in 0) ;; 1) return 0 ;; *) return 1 ;; esac
  world="$(map_world)"
  sql_list "$world" >/dev/null
  db_value "select coalesce(host_id, '-') || ' ' || count(*) || coalesce(' → ' || string_agg(distinct next_host_id, ',') filter (where next_host_id is not null and next_host_id is distinct from host_id), '') from world_tiles where world_id = '$world' group by host_id order by host_id"
}

# heartbeats_per_host: "server_id rooms humans" of the hosts the web heard from in the last
# HEARTBEAT_FRESH_S seconds (room_heartbeats, WP-7). Empty before 034.
heartbeats_per_host() {
  local rc=0
  has_columns room_heartbeats server_id at || rc=$?
  case "$rc" in 0) ;; 1) return 0 ;; *) return 1 ;; esac
  db_value "select server_id || ' ' || count(*) || ' ' || coalesce(sum(humans), 0) from room_heartbeats where at > now() - interval '$HEARTBEAT_FRESH_S seconds' group by server_id order by server_id"
}

# check_world_hosts <colour>: the world server lays its tiles out over world_servers.hosts hosts
# (<server>-h1..hN, lib/world/world-state.ts defaultTileHosts, fixed when its first host polls); the colour
# must run exactly that many, or tiles of a missing host never open (and a surplus host gets none).
# Nothing to check before 034 or before the first poll (no row: the web creates it with
# WORLD_HOSTS_PER_SERVER / SERVER.HOSTS, which check-hosts.mjs holds equal to the host map).
check_world_hosts() {
  local colour="$1" rc=0 world n want
  has_columns world_servers hosts || rc=$?
  case "$rc" in 0) ;; 1) return 0 ;; *) die "database not reachable: cannot read world_servers" 1 ;; esac
  world="$(map_world)"
  sql_list "$world" >/dev/null
  n="$(db_value "select hosts from world_servers where id = '$world'")" || die "database not reachable: cannot read world_servers" 1
  [ -n "$n" ] || return 0
  want="$(host_ids "$colour" | awk 'NF' | wc -l | tr -d ' ')"
  [ "$n" = "$want" ] || die "world server $world lays its tiles out over $n host(s) (world_servers.hosts), $colour has $want in docker-compose.yml: a tile of a missing host would never open. Make the host map match (game-hN services, WORLD_HOSTS_PER_SERVER) first" 3
}

web_healthy() {
  local cid
  cid="$(compose ps -q web 2>/dev/null | head -n 1)"
  [ -n "$cid" ] && [ "$(health_of "$cid")" = healthy ]
}

# Game containers of this compose project outside the blue/green host map (the Steppe `game-server`
# of the old compose file): "name service id" lines.
stray_project_games() {
  local known
  known=" $(host_services blue | tr '\n' ' ') $(host_services green | tr '\n' ' ') "
  game_containers | awk -v p="$PROJECT" -v known="$known" '$2 == p && index(known, " " $3 " ") == 0 {print $1, $3, $4}'
}

# refuse_live_id <id> <takeover 0|1>: the duplicate GAME_SERVER_ID check (header).
refuse_live_id() {
  local id="$1" takeover="$2" where procs n rc
  sql_list "$id" >/dev/null
  where="$(live_containers "$id" | tr '\n' ' ')" || die "docker ps / inspect failed: cannot check GAME_SERVER_ID $id" 1
  [ -z "$where" ] || die "GAME_SERVER_ID $id is already running in container(s) ${where% }: a second process with a live id would void its rooms. Use status / down / restart-host" 2
  procs="$(game_processes "$id")"
  [ -z "$procs" ] || die "GAME_SERVER_ID $id is in the environment of a running process on this machine: $(printf '%s' "$procs" | head -n 1). Stop it first" 2
  rc=0
  has_columns room_heartbeats server_id at || rc=$?
  [ "$rc" -le 1 ] || die "database not reachable: cannot check GAME_SERVER_ID $id against the web" 1
  if [ "$rc" = 0 ]; then
    n="$(db_count "select count(*) from room_heartbeats where server_id = '$id' and at > now() - interval '$HEARTBEAT_FRESH_S seconds'")" \
      || die "database not reachable: cannot check GAME_SERVER_ID $id against the web" 1
    [ "$n" = 0 ] || die "GAME_SERVER_ID $id is alive per the web: $n room heartbeat(s) in the last ${HEARTBEAT_FRESH_S}s (a process on another machine or a stand on this database?). Stop it first" 2
  else
    n="$(db_count "select count(*) from raids where status = 'running' and server_id = '$id'")" \
      || die "database not reachable: cannot check GAME_SERVER_ID $id against the web" 1
    if [ "$n" != 0 ] && [ "$takeover" = 0 ]; then
      die "GAME_SERVER_ID $id has $n running room(s) and the database has no heartbeats (WP-7) to tell a live process from a dead one. Make sure no process with this id runs anywhere (another machine, a stand), then up --takeover (the boot voids those rooms)" 2
    fi
  fi
}

restart_web() { # web, then web2, each healthy before the next (nginx serves from the other one)
  local svc
  for svc in web web2; do
    say "restarting $svc"
    compose up -d --no-deps --no-build "$svc"
    wait_healthy "$svc"
  done
}

# ---------------------------------------------------------------- commands

cmd_status() {
  local colour svc id path port cid st ref
  for colour in blue green steppe; do
    [ -n "$(hosts "$colour")" ] || continue
    say "$colour:"
    while read -r svc id path port; do
      [ -n "$svc" ] || continue
      cid="$(container_of "$svc")"
      st="$( [ -n "$cid" ] && health_of "$cid" || echo stopped )"
      printf '  %-11s %-10s %-6s 127.0.0.1:%-5s %s\n' "$svc" "$id" "$path" "$port" "$st"
    done <<EOF
$(hosts "$colour")
EOF
  done
  for svc in web web2; do
    cid="$(compose ps -a -q "$svc" 2>/dev/null | head -n 1)"
    printf '  %-11s %s\n' "$svc" "$( [ -n "$cid" ] && health_of "$cid" || echo stopped )"
  done
  say "images:"
  for ref in spoils-web:current spoils-web:previous spoils-web:candidate spoils-web:steppe spoils-game:blue spoils-game:green spoils-game:previous spoils-game:steppe; do
    id="$(image_id "$ref")"
    [ -z "$id" ] || printf '  %-22s %s\n' "$ref" "${id#sha256:}" | cut -c1-48
  done
  say "running game containers on this machine (name project service id):"
  game_containers | sed 's/^/  /'
  say "running rooms per host (raids):"
  rooms_per_host \
    | sed 's/^/  /' || warn "database not reachable"
  status_tiles
}

# status_tiles: the tiles of this world server by host (world_tiles) and the hosts the web hears from.
status_tiles() {
  local tiles beats known unknown h
  tiles="$(tiles_per_host)" || { warn "database not reachable: world_tiles unknown"; return 0; }
  [ -n "$tiles" ] || return 0
  say "tiles per host of $(map_world) (world_tiles host_id → next_host_id of a scheduled move):"
  printf '%s\n' "$tiles" | sed 's/^/  /'
  known=" $(host_ids blue | tr '\n' ' ') $(host_ids green | tr '\n' ' ') "
  unknown=""
  for h in $(printf '%s\n' "$tiles" | awk '{print $1} $3 == "→" {n = split($4, a, ","); for (i = 1; i <= n; i++) print a[i]}'); do
    case "$known" in *" $h "*) ;; *) unknown="$unknown $h" ;; esac
  done
  [ -z "$unknown" ] || warn "tiles on hosts outside the host map:$unknown — they never open (WP-7 contract: host ids are the compose hosts' GAME_SERVER_ID)"
  beats="$(heartbeats_per_host)" || { warn "database not reachable: heartbeats unknown"; return 0; }
  say "hosts the web heard from in the last ${HEARTBEAT_FRESH_S}s (room heartbeats: rooms, people):"
  if [ -n "$beats" ]; then printf '%s\n' "$beats" | sed 's/^/  /'; else echo "  none"; fi
}

cmd_up() {
  local colour="$1" build=1 previous=0 takeover=0 svc id first stray
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --no-build) build=0 ;;
      --previous) previous=1; build=0 ;;
      --takeover) takeover=1 ;;
      *) die "up <colour> [--no-build | --previous] [--takeover]" 3 ;;
    esac
    shift
  done
  other_colour "$colour" >/dev/null
  web_healthy || die "web is not healthy: start it first (bluegreen.sh web, or docker compose up -d on a new machine)" 1
  stray="$(stray_project_games)" || die "docker ps / inspect failed" 1
  [ -z "$stray" ] || die "a game server of this project outside the host map still runs ($(printf '%s' "$stray" | tr '\n' ';')): the Steppe server talks to the same web. Stop it first (maintenance.sh stop-hosts in the window, or bluegreen.sh stop-legacy)" 2
  for id in $(host_ids "$colour"); do refuse_live_id "$id" "$takeover"; done
  check_world_hosts "$colour"
  first="$(host_services "$colour" | head -n 1)"
  if [ "$previous" = 1 ]; then
    [ -n "$(image_id spoils-game:previous)" ] || die "no spoils-game:previous image (down --last tags it)" 2
    say "spoils-game:$colour := spoils-game:previous (the release before the maintenance window)"
    docker image tag spoils-game:previous "spoils-game:$colour"
  elif [ "$build" = 1 ]; then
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
  local from="$1" to="$2" pairs="" a b unknown
  [ "$(other_colour "$from")" = "$to" ] || die "move goes from one colour to the other" 3
  world_tiles_ready || die "world_tiles.host_id / next_host_id do not exist: the tile move needs WP-7 (034_world.sql)" 4
  # WP-7 contract: host_id / next_host_id hold exactly the GAME_SERVER_ID of a compose host.
  # shellcheck disable=SC2046
  unknown="$(db_value "select string_agg(distinct h, ' ' order by h) from (select host_id as h from world_tiles union all select next_host_id from world_tiles) x where h is not null and h not in ($(sql_list $(host_ids blue) $(host_ids green)))")" \
    || die "database not reachable: cannot read world_tiles, nothing moved" 1
  [ -z "$unknown" ] || die "world_tiles.host_id / next_host_id hold ids the host map does not know: $unknown (WP-7 contract: the GAME_SERVER_ID of a compose host, <server>-hN / <server>-hNb)" 3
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
  local colour="$1" timeout_min=50 waited=0 n t
  shift
  [ "${1:-}" = "--timeout-min" ] && timeout_min="${2:?}"
  case "$timeout_min" in ''|*[!0-9]*) die "--timeout-min needs a number of minutes" 3 ;; esac
  other_colour "$colour" >/dev/null
  while :; do
    n="$(running_rooms "$colour")" || die "database not reachable: cannot count the rooms of $colour" 1
    t="$(tiles_left "$colour")" || die "database not reachable: cannot read world_tiles" 1
    if [ "$n" = 0 ] && [ "$t" = 0 ]; then
      say "$colour runs no room"
      return 0
    fi
    if [ "$t" != 0 ]; then
      warn "$t tile(s) are on $colour without a move away (assigned after move?): bluegreen.sh move $colour $(other_colour "$colour") again"
    fi
    [ "$waited" -ge $((timeout_min * 60)) ] && die "$colour still runs $n room(s), $t tile(s) stay on it after ${timeout_min} min" 1
    say "$colour still runs $n room(s), waiting"
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

cmd_down() {
  local colour="$1" last=0 abandon=0 other n svc cid img
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
      --last) last=1 ;;
      --abandon-empty-rooms) abandon=1 ;;
      *) die "down <colour> [--last [--abandon-empty-rooms]]" 3 ;;
    esac
    shift
  done
  [ "$abandon" = 0 ] || [ "$last" = 1 ] || die "--abandon-empty-rooms only with --last (an empty world)" 3
  other="$(other_colour "$colour")"
  if [ "$last" = 0 ]; then
    colour_healthy "$other" || die "$other is not fully up and healthy: refusing to stop $colour, the last live colour (never stop every host at once; --last only in the maintenance window)" 2
  else
    # The last colour goes down only in the window, after lobbyCloseAt: nobody can enter meanwhile.
    require_lobby_closed "down --last"
    n="$(in_world)" || die "--last: database not reachable, cannot tell whether the world is empty: refusing" 1
    [ "$n" = 0 ] || die "--last: $n player(s) / hop(s) still in the world; it must be empty (maintenance.sh wait-empty)" 2
  fi
  n="$(running_rooms "$colour")" || die "database not reachable: cannot count the rooms of $colour, refusing to stop it" 1
  if [ "$n" != 0 ] && [ "$abandon" = 0 ]; then
    die "$colour still runs $n room(s): move its tiles and wait-drained first (stopping now would void them; in a maintenance window the tiles stop reopening after lobbyCloseAt, so wait-empty)" 2
  fi
  if [ "$last" = 0 ]; then
    # The tiles of a compatible release must have moved: a tile still on this colour has no host after it.
    n="$(tiles_left "$colour")" || die "database not reachable: cannot read world_tiles, refusing to stop $colour" 1
    [ "$n" = 0 ] || die "$n tile(s) of world_tiles stay on $colour (no move away): bluegreen.sh move $colour $other, wait-drained $colour, then down" 2
  fi
  if [ "$last" = 1 ]; then
    # The rollback image of a breaking release: the next build goes onto the other colour, and even a
    # rebuild of this colour keeps this one under :previous.
    img=""
    for svc in $(host_services "$colour"); do
      img="$(running_image_of "$svc")"
      [ -z "$img" ] || break
    done
    if [ -n "$img" ]; then
      docker image tag "$img" spoils-game:previous
      say "spoils-game:previous = the image $colour ran (rollback: bluegreen.sh up <colour> --previous)"
    fi
  fi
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
  local svc="$1" colour="" s cid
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

# promote_web: candidate → current; the deployed current → previous (header of cmd_web).
promote_web() {
  local cand cur run1 run2
  cand="$(image_id spoils-web:candidate)"
  cur="$(image_id spoils-web:current)"
  run1="$(running_image_of web)"
  run2="$(running_image_of web2)"
  if [ -z "$cur" ]; then
    # First deploy with this compose file: the running web is the build of the old compose file
    # (Steppe) — the rollback image, also kept for good as spoils-web:steppe.
    if [ -n "$run1" ]; then
      docker image tag "$run1" spoils-web:previous
      [ -n "$(image_id spoils-web:steppe)" ] || docker image tag "$run1" spoils-web:steppe
      say "spoils-web:previous (and spoils-web:steppe) = the running web of the old compose file"
    fi
  elif [ "$cand" = "$cur" ]; then
    say "the candidate already is spoils-web:current (a re-run): spoils-web:previous kept"
  elif [ "$run1" = "$cur" ] && { [ -z "$run2" ] || [ "$run2" = "$cur" ]; }; then
    docker image tag spoils-web:current spoils-web:previous
    if [ -n "$(image_id spoils-migrate:current)" ]; then docker image tag spoils-migrate:current spoils-migrate:previous; fi
    say "spoils-web:previous = the deployed spoils-web:current"
  else
    warn "spoils-web:current is not what web / web2 run (an earlier deploy stopped half-way): spoils-web:previous kept"
  fi
  docker image tag spoils-web:candidate spoils-web:current
  docker image tag spoils-migrate:candidate spoils-migrate:current
}

cmd_web() {
  local mode="${1:-}" rc
  case "$mode" in ""|--no-build|--rollback) ;; *) die "web [--no-build | --rollback]" 3 ;; esac
  if [ "$mode" = --rollback ]; then
    [ -n "$(image_id spoils-web:previous)" ] || die "no spoils-web:previous image to roll back to" 2
    # Right after the first cut-over :previous is the Steppe web (promote_web). Rolling only the web back
    # to it would put the Steppe web in front of the running hex hosts (another raids/open contract, its
    # void and orphan sweeps on hex raids). The Steppe rollback is rollback-steppe: hosts, web and the
    # Steppe server together, inside the window.
    if [ -n "$(image_id spoils-web:steppe)" ] && [ "$(image_id spoils-web:previous)" = "$(image_id spoils-web:steppe)" ]; then
      die "spoils-web:previous is the Steppe build (spoils-web:steppe): not a web-only rollback. Use bluegreen.sh rollback-steppe in the maintenance window" 2
    fi
    if [ -n "$(image_id spoils-migrate:previous)" ]; then
      say "rollback check: the database has every object the previous build reads (MIGRATE_MODE=rollback)"
      rc=0
      WEB_TAG=previous compose run --rm --no-deps -e MIGRATE_MODE=rollback migrate || rc=$?
      case "$rc" in
        0) ;;
        3) warn "the previous migrate image has no rollback mode: check skipped (migrations are additive)" ;;
        *) die "the database lacks objects the previous web needs: not rolled back" 2 ;;
      esac
    else
      warn "no spoils-migrate:previous: rollback check skipped (migrations are additive)"
    fi
    # :current = what runs, so a plain `docker compose up` keeps it; spoils-migrate:current stays the
    # newer one: it matches the database (migrations are never rolled back).
    docker image tag spoils-web:previous spoils-web:current
    restart_web
    say "web rolled back: spoils-web:current is the previous build (the broken one stays as spoils-web:candidate until the next build)"
    return 0
  fi
  if [ "$mode" != --no-build ]; then
    # The candidate tag: a build that fails the check never becomes :current, so neither a plain
    # `docker compose up` nor the migrate service ever runs it.
    say "building spoils-web:candidate and spoils-migrate:candidate from this checkout"
    WEB_TAG=candidate compose build migrate web
  fi
  [ -n "$(image_id spoils-web:candidate)" ] && [ -n "$(image_id spoils-migrate:candidate)" ] \
    || die "no candidate images: bluegreen.sh web (with the build)" 2
  say "migrate --check with the candidate (the SQL migrations must already be applied: deploy/scripts/migrate.sh)"
  WEB_TAG=candidate compose run --rm --no-deps -e MIGRATE_MODE=check migrate \
    || die "the database does not match the candidate's schema.ts: run deploy/scripts/migrate.sh first; nothing restarted, spoils-web:current untouched" 2
  promote_web
  restart_web
  say "web is on the new image (rollback: bluegreen.sh web --rollback)"
}

cmd_stop_legacy() {
  local n cid img have
  n="$(in_world)" || die "database not reachable: cannot tell whether the world is empty, the Steppe server keeps running" 1
  [ "$n" = 0 ] || die "$n player(s) / hop(s) in the world: the Steppe server stops only with an empty world (maintenance.sh wait-empty)" 2
  cid="$(container_of game-server)"
  if [ -z "$cid" ]; then
    say "no Steppe game-server container"
  else
    img="$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null || true)"
    have="$(image_id spoils-game:steppe)"
    if [ -n "$img" ] && [ -z "$have" ]; then
      docker image tag "$img" spoils-game:steppe
      say "spoils-game:steppe = the image of the Steppe server (rollback-steppe)"
    elif [ -n "$have" ] && [ "$have" != "$img" ]; then
      warn "spoils-game:steppe already holds another image: kept"
    fi
    say "stopping the Steppe game-server"
    compose --profile steppe stop game-server
    compose --profile steppe rm -f game-server >/dev/null
  fi
  # Anything else of this project that runs a game server outside the host map.
  [ -z "$(stray_project_games)" ] || die "still running outside the host map: $(stray_project_games | tr '\n' ';')" 2
}

cmd_rollback_steppe() {
  local n colour steppe_id
  window_set || die "no maintenance window: the Steppe rollback runs inside the window (lobby closed); maintenance.sh schedule first" 2
  require_lobby_closed "rollback-steppe"
  n="$(in_world)" || die "database not reachable: cannot tell whether the world is empty" 1
  [ "$n" = 0 ] || die "$n player(s) / hop(s) in the world: wait-empty first" 2
  [ -n "$(hosts steppe)" ] || die "no Steppe game-server service in docker-compose.yml" 3
  # The Steppe id must not be alive anywhere else (a stand, a manual run): its boot would void that
  # process's rooms. Its own empty shards from before stop-legacy are expected (takeover).
  steppe_id="$(hosts steppe | awk 'NF {print $2; exit}')"
  refuse_live_id "$steppe_id" 1
  [ -n "$(image_id spoils-game:steppe)" ] || die "no spoils-game:steppe image (stop-legacy / maintenance.sh stop-hosts tags it)" 2
  [ -n "$(image_id spoils-web:steppe)" ] || die "no spoils-web:steppe image (the first bluegreen.sh web tags the running Steppe web)" 2
  for colour in blue green; do
    # Hex rooms opened in the deploying phase hold no player (checked above): stopping voids nothing.
    if colour_running_any "$colour"; then cmd_down "$colour" --last --abandon-empty-rooms; fi
  done
  say "web back to the Steppe build (spoils-web:steppe; spoils-migrate:current stays: it matches the database)"
  docker image tag spoils-web:steppe spoils-web:current
  restart_web
  say "starting the Steppe game-server (spoils-game:steppe, 127.0.0.1:2567; nginx game.<domain>/ → game_steppe)"
  compose --profile steppe up -d --no-deps --no-build game-server
  wait_healthy game-server
  say "Steppe is back. Keep the iDos shell on the old build; reopen the lobby: maintenance.sh cancel"
}

[ $# -ge 1 ] || { sed -n '2,45p' "$0"; exit 3; }
cmd="$1"
shift
case "$cmd" in
  -h|--help) sed -n '2,45p' "$0"; exit 0 ;;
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
  stop-legacy) cmd_stop_legacy ;;
  rollback-steppe) cmd_rollback_steppe ;;
  *) die "unknown command $cmd" 3 ;;
esac
