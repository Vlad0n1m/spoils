#!/usr/bin/env bash
# The static game host map check: docker-compose.yml ↔ deploy/nginx/spoils.conf (check-hosts.mjs) on
# the compose model with EVERY profile docker-compose.yml declares (`config --profiles`; the deploy
# scripts resolve the same set, lib.sh profile_args). Reads no .env of this machine (an empty project
# directory): the committed defaults, as CI sees them. Read-only, no daemon needed (only the compose CLI).
#
#   deploy/scripts/host-map.sh          exit 0 ok, 3 on a broken map (problems on stderr)
#
# scripts/ci.sh step "host map" runs exactly this.
set -euo pipefail
SCRIPT_NAME=host-map
# shellcheck source=deploy/scripts/lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

host_map_check || die "host map check failed (docker-compose.yml / deploy/nginx/spoils.conf)" 3
