#!/bin/bash
# runs a command, such as git pull, in this plugin's checkout inside the shared signalk preview
# ($PREVIEW_INSTANCE, default signalk-preview), on the incus client's default remote - see
# docs/developer/preview.md
set -euo pipefail
exec incus exec "${PREVIEW_INSTANCE:-signalk-preview}" -- \
    bash -c 'cd /home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin && "$@"' bash "$@" </dev/null
