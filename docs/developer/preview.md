---
icon: material/flask-outline
title: Preview Environment
description: A shared signalk-server running this checkout's plugin, with simulated N2K data, for trying out the Admin UI and previewing changes
---

# Preview Environment

A shared [signalk-server](https://github.com/SignalK/signalk-server), running the official
[signalk/signalk-server](https://hub.docker.com/r/signalk/signalk-server) Docker image with simulated
NMEA 2000 data, for trying out the Admin UI and previewing plugin config/webapp changes.

This plugin talks to real Bluetooth hardware, which the preview doesn't have. It mainly proves the plugin
loads, its config form and data model are sane against simulated vessel data, and the Admin UI renders it
correctly - not real battery readings.

It's a single [Incus](https://linuxcontainers.org/incus/) **OCI** instance, `signalk-preview`, **shared
across every signalk plugin repo** in the product line - no compose file, no multi-service stack, since
there's nothing here to orchestrate: just the one image. Each repo's checkout is git-cloned straight into
the instance at `/home/node/.signalk/node_modules/@rhizomatics/<repo>`, which is also where the Admin UI
itself installs a plugin, so signalk-server picks it up exactly as it would any other install. Security is
left off in this preview, for convenience - unlike a real boat's instance.

## Starting

```bash
mise run preview-start          # starts the shared instance (a no-op if it's already running)
mise run preview-start --open   # the same, then open the Admin UI once it responds
mise run preview-open           # open the Admin UI at any time
```

The Admin UI is at the preview's address, port 3001 (`SK_PORT`) rather than signalk-server's usual 3000 -
moved because an unrelated signalk-server already uses 3000 on devenv1. Enable "Bluetti Monitoring" from
Server -> Plugin Config once it's open; it's off by default, same as on a real install.

## Picking up changes

```bash
mise run preview-branch          # checks out this checkout's branch, as pushed, in the preview
mise run preview-branch --open   # the same, then open the Admin UI
```

Fetches and checks out the branch you're on (as last pushed) in the preview's own clone, runs `npm install`
for its runtime dependencies, and restarts signalk-server to pick it up.

## Starting Again

```bash
mise run preview-stop     # stop the instance, keeping its state
mise run preview-clean    # stop it and delete all its signalk config/state (plugin checkouts are kept)
```

## Adding another signalk plugin repo to the shared preview

Because the instance is shared, a second repo joins it the same way this one did - no new instance to
launch:

```bash
incus exec signalk-preview -- git clone https://github.com/rhizomatics/<repo>.git \
    /home/node/.signalk/node_modules/@rhizomatics/<repo>
incus exec signalk-preview -- bash -c \
    'cd /home/node/.signalk/node_modules/@rhizomatics/<repo> && npm install --omit=dev'
incus restart signalk-preview
```

Then copy this repo's `preview/remote.sh`, `preview/open.sh`, and `mise.toml` preview tasks, changing only
the plugin directory name where it appears.

## On an Incus Server

`preview/remote.sh` runs a command in this plugin's checkout inside `signalk-preview`, on the `incus`
client's default remote (`PREVIEW_INSTANCE` names another). The instance itself:

```bash
incus launch docker:signalk/signalk-server signalk-preview -c boot.autostart=true
incus config set signalk-preview oci.entrypoint \
  "tini -s -- /home/node/signalk/node_modules/signalk-server/bin/signalk-server --sample-n2k-data"
incus config device add signalk-preview sk3001 proxy listen=tcp:0.0.0.0:3001 connect=tcp:127.0.0.1:3000

incus exec signalk-preview -- mkdir -p /home/node/.signalk/node_modules/@rhizomatics
incus exec signalk-preview -- git clone https://github.com/rhizomatics/signalk-bluetti-plugin.git \
    /home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin
incus exec signalk-preview -- bash -c \
    'cd /home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin && npm install --omit=dev'
incus restart signalk-preview
```

No podman, no `docker compose`, no nested container - `docker:signalk/signalk-server` is a single Incus
**OCI** instance (`incus launch docker:<image>` pulls straight from Docker Hub), customised in place with
`git clone`/`npm install` the same way the Admin UI itself installs a plugin, since there's no multi-service
ordering here to justify compose's extra layer (contrast `remote_logger`'s preview, which really does need
it: Home Assistant, a shared OpenObserve, and a one-shot seed step with real `depends_on` ordering).

The server writes a `security` section into `.signalk/settings.json` the first time it's started
**with** `--securityenabled` - once there, it persists even after the entrypoint is changed to drop that
flag. If a fresh instance ever 401s on `/plugins` despite the unsecured entrypoint, that's why: remove the
`"security"` key from `/home/node/.signalk/settings.json` and restart.
