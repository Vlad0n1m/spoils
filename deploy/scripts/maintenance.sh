#!/usr/bin/env bash
# Maintenance window of a breaking release (map, Colyseus schema, protocolV, layout — HW §15;
# HEX_WORLD_PLAN §3 phase B; docs/OPERATIONS.md "Окно обслуживания"). Compatible releases use
# bluegreen.sh instead.
#
#   maintenance.sh plan <at>                        timeline only (banner T−24h, lobby close T−55m, deploy T)
#   maintenance.sh schedule <at> [--short-notice] [--note <text>] [--without-reader] [--replace]
#                                                  store the window: economy_params key `maintenance`
#                                                  = {"at","bannerFrom","lobbyCloseAt","note"} + an
#                                                  admin_audit row. The web's reader (GET /api/maintenance,
#                                                  lib/maintenance/window.ts; HEX_WORLD_PLAN §5 п. 111: on
#                                                  hex-world, on main once wp-17-maintenance-web is merged
#                                                  there) shows the banner from bannerFrom and closes the
#                                                  lobby from lobbyCloseAt until `cancel`.
#                                                  schedule probes the running web first and REFUSES
#                                                  (exit 2, nothing stored) when it has no reader: the
#                                                  window would close nothing and wait-empty would never
#                                                  see an empty world. --without-reader stores it anyway
#                                                  (an announcement only; close the lobby another way).
#                                                  A stored window past lobbyCloseAt is not replaced
#                                                  without --replace (a new time would reopen the lobby)
#   maintenance.sh cancel                          remove the window (+ admin_audit row): the lobby opens
#   maintenance.sh status                          the window and its phase, the web reader (and whether
#                                                  it reports the same phase), players and hops in the
#                                                  world, rooms per host
#   maintenance.sh wait-empty [--timeout-min N]    until no player is in a raid, no hop is in flight and
#                                                  no blue/green host runs a room (default 60)
#   maintenance.sh stop-hosts                      every game host down — only past the window's lobbyCloseAt
#                                                  with an empty world: the live colour (its image → spoils-game:previous)
#                                                  and the Steppe server of the old compose file (image →
#                                                  spoils-game:steppe); prints the colour for the new build
#
# Order (plan §3 phase B): schedule ≥ 24 h ahead → migrate.sh with the release's migrations BEFORE
# lobbyCloseAt (a failure surfaces before the window) → wait-empty after lobbyCloseAt → stop-hosts →
# bluegreen.sh web → bluegreen.sh up <the other colour> → smoke as admin → iDos shell switch → cancel.
# <at> is ISO 8601 UTC (2026-11-02T03:00:00Z). Env: DATABASE_URL (optional, lib.sh);
# MAINTENANCE_READER_URL (default http://127.0.0.1:3000/api/maintenance, the web container on the VPS;
# "-" skips the probe: the operator vouches that the reader runs).
set -euo pipefail
SCRIPT_NAME=maintenance
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

POLL_S="${POLL_S:-30}"
KEY=maintenance
READER_URL="${MAINTENANCE_READER_URL:-http://127.0.0.1:3000/api/maintenance}"

# reader_state: does the running web read the window? "ok (phase …)", "MISSING …" (the web answers 404:
# a build without lib/maintenance — nobody shows the banner or closes the lobby), "unreachable …" or
# "HTTP <code>". Read-only GET, never fails the script.
reader_state() {
  local out code body phase
  if [ "$READER_URL" = "-" ]; then echo "not probed (MAINTENANCE_READER_URL=-)"; return 0; fi
  if ! out="$(curl -sS -m 5 -w '\n%{http_code}' "$READER_URL" 2>/dev/null)"; then
    echo "unreachable ($READER_URL)"
    return 0
  fi
  code="${out##*$'\n'}"
  body="${out%$'\n'*}"
  case "$code" in
    200)
      phase="$(printf '%s' "$body" | sed -n 's/.*"phase":"\([a-z]*\)".*/\1/p')"
      echo "ok (phase ${phase:-?})"
      ;;
    404) echo "MISSING: $READER_URL answers 404 — the running web has no maintenance reader (HEX_WORLD_PLAN §5 п. 111)" ;;
    *) echo "HTTP $code from $READER_URL" ;;
  esac
}

# reader_ok: the probe found a reader (or the operator vouched for it with MAINTENANCE_READER_URL=-).
reader_ok() {
  case "$1" in ok*|"not probed"*) return 0 ;; *) return 1 ;; esac
}

# warn_reader [<probe line>]: the probe in a line; anything but ok is a loud warning (the banner and the
# lobby close will not happen).
warn_reader() {
  local r="${1:-$(reader_state)}"
  if reader_ok "$r"; then
    say "web reader: $r"
  else
    warn "web reader: $r"
    warn "WARNING: no banner and no lobby close until a web with GET /api/maintenance runs (HEX_WORLD_PLAN §5 п. 111, §3 phase A p. 5)"
  fi
}

cmd_plan() {
  run_node deploy/scripts/maintenance-plan.mjs "$@"
}

cmd_schedule() {
  local at="" short="" note="" without_reader="" replace="" current
  while [ $# -gt 0 ]; do
    case "$1" in
      --short-notice) short="--short-notice"; shift ;;
      --note) note="${2:?--note needs a text}"; shift 2 ;;
      --without-reader) without_reader=1; shift ;;
      --replace) replace=1; shift ;;
      *) [ -z "$at" ] || die "unexpected argument $1" 3; at="$1"; shift ;;
    esac
  done
  [ -n "$at" ] || die "schedule <at, ISO 8601 UTC>" 3
  local value r
  # shellcheck disable=SC2086
  value="$(run_node deploy/scripts/maintenance-plan.mjs "$at" $short --json)" || die "not scheduled" 1
  # A window past lobbyCloseAt is a deploy in progress: a new time would put it back to announced and
  # reopen the lobby onto hosts that are being stopped or replaced.
  current="$(window_phase)" || exit 1
  case "$current" in
    closing|deploying)
      [ -n "$replace" ] || die "a window is already in phase $current (lobby closed, deploy in progress): a new time would reopen the lobby. Finish and cancel it, or pass --replace" 2
      warn "--replace: the window in phase $current is replaced"
      ;;
    announced) warn "the window already announced is replaced (players saw its banner)" ;;
  esac
  # The reader first: a window nobody reads shows no banner and closes no lobby, so players keep
  # entering until stop-hosts and wait-empty never sees an empty world.
  r="$(reader_state)"
  if ! reader_ok "$r"; then
    warn "web reader: $r"
    if [ -z "$without_reader" ]; then
      die "not scheduled: the running web does not read the window (no banner, no lobby close). Deploy the reader first (HEX_WORLD_PLAN §5 п. 111, §3 phase A p. 5), or pass --without-reader to store an announcement only" 2
    fi
    warn "--without-reader: storing the window anyway. NO banner and NO lobby close: close the lobby another way before lobbyCloseAt, or wait-empty will not finish"
  fi
  run_node deploy/scripts/maintenance-plan.mjs "$at" $short
  psql_run -v value="$value" -v note="$note" -f - <<'SQL'
begin;
set local lock_timeout = '2s';
create temp table _old on commit drop as select value from economy_params where key = 'maintenance';
insert into economy_params (key, value, updated_at)
values ('maintenance', (:'value')::jsonb || jsonb_build_object('note', nullif(:'note', '')), now())
on conflict (key) do update set value = excluded.value, updated_at = now();
insert into admin_audit (admin_nickname, action, target, old_value, new_value, note)
select 'ops', 'maintenance.schedule', 'economy_params.maintenance', (select value from _old),
       (select value from economy_params where key = 'maintenance'), nullif(:'note', '');
commit;
SQL
  if reader_ok "$r"; then
    say "scheduled: economy_params.$KEY set (the web shows the banner from bannerFrom, closes the lobby at lobbyCloseAt)"
    say "web reader: $r"
  else
    say "scheduled: economy_params.$KEY set — an announcement only, nothing reads it"
    warn_reader "$r"
  fi
  say "next: deploy/scripts/migrate.sh with the release's migrations, well before lobbyCloseAt"
}

cmd_cancel() {
  psql_run -f - <<'SQL'
begin;
set local lock_timeout = '2s';
insert into admin_audit (admin_nickname, action, target, old_value, new_value, note)
select 'ops', 'maintenance.cancel', 'economy_params.maintenance', value, null, null
  from economy_params where key = 'maintenance';
delete from economy_params where key = 'maintenance';
commit;
SQL
  say "no maintenance window: the lobby is open (the web caches the window up to 5 s)"
}

# Rooms on the blue/green hosts. The Steppe server keeps opening an empty shard every cycle, so its
# rooms are listed by status but never waited for (no player can enter them: the lobby is closed).
host_rooms() {
  local ids
  # shellcheck disable=SC2046
  ids="$(sql_list $(host_ids blue) $(host_ids green))" || return 1
  db_count "select count(*) from raids where status = 'running' and server_id in ($ids)"
}

cmd_status() {
  local w phase r reader_phase
  w="$(db_value "select value::text from economy_params where key = 'maintenance'")"
  r="$(reader_state)"
  if [ -n "$w" ]; then
    say "window: $w"
    if phase="$(run_node deploy/scripts/maintenance-plan.mjs --phase "$w")"; then
      say "phase by the stored window: $phase"
    else
      warn "WARNING: the stored window is malformed: the web reads it as no window (no banner, lobby open). Schedule it again or cancel"
      phase=none
    fi
  else
    say "no maintenance window"
    phase=none
  fi
  warn_reader "$r"
  # The reader caches the window up to 5 s, so a phase boundary may show here for a moment.
  reader_phase="$(printf '%s' "$r" | sed -n 's/^ok (phase \([a-z]*\))$/\1/p')"
  if [ -n "$reader_phase" ] && [ "$reader_phase" != "$phase" ]; then
    warn "WARNING: the web reader reports phase $reader_phase, the stored window says $phase (clock, cache or a reader that reads it differently)"
  fi
  say "players in a raid + hops in flight: $(in_world || echo "? (database not reachable)")"
  say "running rooms per host:"
  rooms_per_host | sed 's/^/  /'
}

cmd_wait_empty() {
  local timeout_min=60 waited=0 p r
  [ "${1:-}" = "--timeout-min" ] && timeout_min="${2:?}"
  case "$timeout_min" in ''|*[!0-9]*) die "--timeout-min needs a number of minutes" 3 ;; esac
  while :; do
    # A database that does not answer is never an empty world.
    p="$(in_world)" || die "database not reachable: cannot count the players and hops in the world" 1
    r="$(host_rooms)" || die "database not reachable: cannot count the rooms on the hosts" 1
    if [ "$p" = 0 ] && [ "$r" = 0 ]; then
      say "the world is empty"
      return 0
    fi
    [ "$waited" -ge $((timeout_min * 60)) ] && die "still $p player(s) / hop(s) in the world, $r room(s) on the hosts after ${timeout_min} min" 1
    say "$p player(s) / hop(s) in the world, $r room(s) on the hosts; waiting"
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

colour_up() { # <colour>: any host of the colour has a container (running or not)
  local svc
  for svc in $(host_services "$1"); do
    [ -z "$(container_of "$svc")" ] || return 0
  done
  return 1
}

cmd_stop_hosts() {
  local p live="" colour next
  window_set || die "no maintenance window scheduled: stopping every host outside a window would void live rooms" 2
  require_lobby_closed "stop-hosts"
  p="$(in_world)" || die "database not reachable: cannot tell whether the world is empty, nothing stopped" 1
  [ "$p" = 0 ] || die "the world is not empty ($p player(s) / hop(s)): wait-empty first" 2
  for colour in blue green; do
    if colour_up "$colour"; then live="$live $colour"; fi
  done
  live="${live# }"
  [ "$live" != "blue green" ] || die "both colours have hosts (a blue/green release half-way?): bluegreen.sh status, finish or undo it first" 2
  if [ -n "$live" ]; then
    "$ROOT/deploy/scripts/bluegreen.sh" down "$live" --last
  fi
  "$ROOT/deploy/scripts/bluegreen.sh" stop-legacy
  case "$live" in
    blue) next=green ;;
    *) next=blue ;;
  esac
  say "every game host is down. Next: bluegreen.sh web, then bluegreen.sh up $next (the release before stays in spoils-game:${live:-steppe}$( [ -n "$live" ] && echo " and spoils-game:previous"))"
}

[ $# -ge 1 ] || { sed -n '2,37p' "$0"; exit 3; }
cmd="$1"
shift
case "$cmd" in
  -h|--help) sed -n '2,37p' "$0"; exit 0 ;;
  wait-empty|stop-hosts) load_model ;;
esac
case "$cmd" in
  plan) [ $# -ge 1 ] || die "plan <at>" 3; cmd_plan "$@" ;;
  schedule) cmd_schedule "$@" ;;
  cancel) cmd_cancel ;;
  status) cmd_status ;;
  wait-empty) cmd_wait_empty "$@" ;;
  stop-hosts) cmd_stop_hosts ;;
  *) die "unknown command $cmd" 3 ;;
esac
