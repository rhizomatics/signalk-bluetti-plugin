#!/bin/bash
# creates (or recreates) the preview's Incus instance from scratch in a free preview slot, with the
# plugin's main branch installed - see docs/developer/preview.md
set -euo pipefail
name="${PREVIEW_INSTANCE:-signalk-bluetti-preview}"
cd "$(dirname "$0")/.."

mise run -q preview-slot launch docker:signalk/signalk-server "$name" \
    --service signalk --repo signalk-bluetti-plugin --memory 1GiB --replace \
    -c "oci.entrypoint=tini -s -- /home/node/signalk/node_modules/signalk-server/bin/signalk-server --sample-n2k-data"
where="$(preview/where.sh)"

# as the user signalk-server runs as, so that the Admin UI can install other plugins beside it
incus exec "$where" --user 1000 --group 1000 --env HOME=/home/node -- \
    git clone -q https://github.com/rhizomatics/signalk-bluetti-plugin.git \
    /home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin </dev/null
preview/remote.sh npm install --omit=dev --no-audit --no-fund
incus restart "$where"
