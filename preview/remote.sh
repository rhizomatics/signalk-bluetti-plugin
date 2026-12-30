#!/bin/bash
# runs a command, such as git pull, in this plugin's checkout inside the preview, on whichever
# server it's on, as the user signalk-server runs as - see docs/developer/preview.md
set -euo pipefail
where="$("$(dirname "$0")/where.sh")"
exec incus exec "$where" --user 1000 --group 1000 --env HOME=/home/node -- \
    bash -c 'cd /home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin && "$@"' bash "$@" </dev/null
