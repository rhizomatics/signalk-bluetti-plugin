---
icon: material/flask-outline
title: Preview Environment
description: A signalk-server running this plugin, with simulated N2K data, for trying out the Admin UI and previewing changes
---

# Preview Environment

A [signalk-server](https://github.com/SignalK/signalk-server) of the plugin's own, running the official
[signalk/signalk-server](https://hub.docker.com/r/signalk/signalk-server) Docker image with simulated
NMEA 2000 data, for trying out the Admin UI and previewing plugin config/webapp changes.

This plugin talks to real Bluetooth hardware, which the preview doesn't have. It mainly proves the plugin
loads, its config form and data model are sane against simulated vessel data, and the Admin UI renders it
correctly - not real battery readings.

It's a single [Incus](https://linuxcontainers.org/incus/) **OCI** instance, `signalk-bluetti-preview`, in a
[preview slot](https://hq.rhizomatics.org.uk/capabilities/incus/usage/#previews). The plugin is git-cloned into
`/home/node/.signalk/node_modules/@rhizomatics/signalk-bluetti-plugin`, which is also where the Admin UI
itself installs a plugin, so signalk-server picks it up exactly as it would any other install. Security is
left off in this preview, for convenience - unlike a real boat's instance.

## Starting

```bash
mise run preview-start          # creates the preview, or starts the one there is
mise run preview-start --open   # the same, then open the Admin UI once it responds
mise run preview-open           # open the Admin UI at any time, or print its address
```

Which server it runs on, and its address, depend on which preview slot was free. Enable "Bluetti Monitoring" from
Server -> Plugin Config once it's open; it's off by default, same as on a real install.

A preview takes one of a few slots, and 1 GiB of memory, so delete it when you've finished: `mise run preview-stop`.
It's marked to expire after a week.

`PREVIEW_INSTANCE` names another instance, for running more than one preview.

## Picking up changes

```bash
mise run preview-branch          # checks out this checkout's branch, as pushed, in the preview
mise run preview-branch --open   # the same, then open the Admin UI
```

Fetches and checks out the branch you're on (as last pushed) in the preview's own clone, runs `npm install`
for its runtime dependencies, and restarts signalk-server to pick it up.

## Starting Again

```bash
mise run preview-clean    # delete all its signalk config/state (the plugin's checkout is kept)
mise run preview-rebuild  # recreate it from scratch, with the plugin's main branch
mise run preview-stop     # delete it, freeing its slot
```

## On an Incus Server

The tasks need Incus and its [preview slots](https://hq.rhizomatics.org.uk/capabilities/incus/setup/#4-preview-slots-optional)
set up on this machine, and no repo names a server. `preview/provision.sh` creates the instance, and `preview/remote.sh`
runs a command in the plugin's checkout inside it.

Another plugin repo can have the same: copy `preview/` and the `preview-*` tasks in `mise.toml`, and change the
plugin's name.

The server writes a `security` section into `.signalk/settings.json` the first time it's started
**with** `--securityenabled` - once there, it persists even after the entrypoint is changed to drop that
flag. If a fresh instance ever 401s on `/plugins` despite the unsecured entrypoint, that's why: remove the
`"security"` key from `/home/node/.signalk/settings.json` and restart.
