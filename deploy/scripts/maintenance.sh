#!/usr/bin/env bash
# Maintenance window of a breaking release (map, Colyseus schema, protocolV, layout — HW §15;
# docs/OPERATIONS.md "Окно обслуживания"). Compatible releases use bluegreen.sh instead.
#
#   maintenance.sh plan <at>                        timeline only (banner T−24h, lobby close T−55m, deploy T)
#   maintenance.sh schedule <at> [--short-notice] [--note <text>]
#                                                  store the window: economy_params key `maintenance`
#                                                  = {"at","bannerFrom","lobbyCloseAt","note"} + an
#                                                  admin_audit row; the web reads it (banner, lobby close,
#                                                  gates only toward T1, tiles do not reopen after their wipe)
#   maintenance.sh cancel                          remove the window (+ admin_audit row)
#   maintenance.sh status                          the window, players in a raid, running rooms per host
#   maintenance.sh wait-empty [--timeout-min N]    until no player is in a raid and no room runs (default 60)
#   maintenance.sh stop-hosts                      every game host down — only with an empty world
#
# <at> is ISO 8601 UTC (2026-11-02T03:00:00Z). After stop-hosts: deploy/scripts/migrate.sh, the web
# (bluegreen.sh web), the hosts of the new build (bluegreen.sh up <colour>), the iDos shell switch,
# then `maintenance.sh cancel`. Env: DATABASE_URL (optional, lib.sh).
set -euo pipefail
SCRIPT_NAME=maintenance
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

POLL_S="${POLL_S:-30}"
KEY=maintenance

cmd_plan() {
  run_node deploy/scripts/maintenance-plan.mjs "$@"
}

cmd_schedule() {
  local at="" short="" note=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --short-notice) short="--short-notice"; shift ;;
      --note) note="${2:?--note needs a text}"; shift 2 ;;
      *) [ -z "$at" ] || die "unexpected argument $1" 3; at="$1"; shift ;;
    esac
  done
  [ -n "$at" ] || die "schedule <at, ISO 8601 UTC>" 3
  local value
  # shellcheck disable=SC2086
  value="$(run_node deploy/scripts/maintenance-plan.mjs "$at" $short --json)" || die "not scheduled" 1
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
  say "scheduled: economy_params.$KEY set"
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
  say "no maintenance window"
}

in_raid() { db_value "select count(*) from raid_entries where status = 'active'"; }
rooms() { db_value "select count(*) from raids where status = 'running'"; }

cmd_status() {
  local w
  w="$(db_value "select value::text from economy_params where key = 'maintenance'")"
  if [ -n "$w" ]; then say "window: $w"; else say "no maintenance window"; fi
  say "players in a raid: $(in_raid)"
  say "running rooms per host:"
  rooms_per_host | sed 's/^/  /'
}

cmd_wait_empty() {
  local timeout_min=60 waited=0 p r
  [ "${1:-}" = "--timeout-min" ] && timeout_min="${2:?}"
  while :; do
    p="$(in_raid)"
    r="$(rooms)"
    if [ "$p" = 0 ] && [ "$r" = 0 ]; then
      say "the world is empty"
      return 0
    fi
    [ "$waited" -ge $((timeout_min * 60)) ] && die "still $p player(s) in a raid, $r room(s) running after ${timeout_min} min" 1
    say "$p player(s) in a raid, $r room(s) running; waiting"
    sleep "$POLL_S"
    waited=$((waited + POLL_S))
  done
}

cmd_stop_hosts() {
  local p r colour
  [ -n "$(db_value "select 1 from economy_params where key = 'maintenance'")" ] \
    || die "no maintenance window scheduled: stopping every host outside a window would void live rooms" 2
  p="$(in_raid)"
  r="$(rooms)"
  [ "$p" = 0 ] && [ "$r" = 0 ] || die "the world is not empty ($p in a raid, $r rooms): wait-empty first" 2
  for colour in blue green; do
    "$ROOT/deploy/scripts/bluegreen.sh" down "$colour" --last
  done
}

[ $# -ge 1 ] || { sed -n '2,19p' "$0"; exit 3; }
cmd="$1"
shift
case "$cmd" in
  plan) [ $# -ge 1 ] || die "plan <at>" 3; cmd_plan "$@" ;;
  schedule) cmd_schedule "$@" ;;
  cancel) cmd_cancel ;;
  status) cmd_status ;;
  wait-empty) cmd_wait_empty "$@" ;;
  stop-hosts) cmd_stop_hosts ;;
  -h|--help) sed -n '2,19p' "$0" ;;
  *) die "unknown command $cmd" 3 ;;
esac
