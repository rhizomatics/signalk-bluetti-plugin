#!/bin/bash
# waits for the preview's signalk-server to start responding, then opens its Admin UI in the browser
set -euo pipefail
preview/remote.sh bash -c '
    for _ in $(seq 1 30); do
        curl -fsS -o /dev/null "http://localhost:3000/plugins" && exit 0
        sleep 2
    done
    echo "signalk-server did not come up in time: incus exec ${PREVIEW_INSTANCE:-signalk-preview} -- journalctl" >&2
    exit 1
'
url="http://${PREVIEW_HOST:-devenv1.lab.barrsofcloak.org}:${SK_PORT:-3001}/admin/"
echo "$url"
open "$url"
