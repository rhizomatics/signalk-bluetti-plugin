#!/bin/bash
# waits for the preview's signalk-server to start responding, then opens its Admin UI in the browser, or prints
# its address if it can't
set -euo pipefail
preview/remote.sh bash -c '
    for _ in $(seq 1 30); do
        curl -fsS -o /dev/null "http://localhost:3000/plugins" && exit 0
        sleep 2
    done
    echo "signalk-server did not come up in time" >&2
    exit 1
' 2> >(grep -v "^curl:" >&2)
url="$(mise run -q preview-slot url "${PREVIEW_INSTANCE:-signalk-bluetti-preview}")/admin/"
echo "$url"
if command -v open >/dev/null; then open "$url"; elif command -v xdg-open >/dev/null; then xdg-open "$url"; fi
