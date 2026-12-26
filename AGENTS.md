<!-- hq:begin -->
<!-- Generated in rhizomatics/hq (lines/signalk/agents.md) and copied in by sync-admin: change it there, never here. -->

This repo is a Rhizomatics product on the [SignalK line](https://hq.rhizomatics.org.uk/lines/signalk/), run from
[Rhizomatics HQ](https://hq.rhizomatics.org.uk/). HQ's policies are the rules here, and this file adds only what is
particular to the repo. Read the policies a task touches before starting it:

- [Development](https://hq.rhizomatics.org.uk/policies/development/): How a change to a product is made and checked:
  recorded decisions first, tests, a running instance, the standard commands.
- [Design](https://hq.rhizomatics.org.uk/policies/design/): RFCs, design principles and roadmaps in each product repo's
  `docs/`, where decisions are written down, and pull requests checked against them.
- [Agent instructions](https://hq.rhizomatics.org.uk/policies/agent_instructions/): One AGENTS.md at each repo's root:
  HQ's block, then only what is particular to the repo. No CLAUDE.md, symlinks or copied agents.
- [SignalK Alignment](https://hq.rhizomatics.org.uk/policies/signalk-alignment/): SignalK plugins as exemplary citizens:
  TypeScript, npm release conventions, tested across six months of releases.
- [SignalK Versions](https://hq.rhizomatics.org.uk/policies/signalk_versions/): Support a rolling six months of
  signalk-server releases, and the Node versions they need.
- See also the [SignalK strategy](https://hq.rhizomatics.org.uk/strategies/signalk/) for where the line is heading, and
  [every policy](https://hq.rhizomatics.org.uk/policies/).

Standard commands ([Development](https://hq.rhizomatics.org.uk/policies/development/#standard-commands)); below, this
file lists any that differ:

- Install, as CI does: `npm ci`
- Run the tests: `npm test`
- Tests with the coverage floor: `npm run test:coverage`, or `npm run coverage` in the TypeScript plugins
- Build (TypeScript plugins only): `npm run build`
- Lint: `npm run lint`
- Format, or check it: `npm run fmt`, `npm run fmt:check`
- Every pre-commit hook on staged files: `prek run`
- Refresh dependencies and tools: `mise run refresh`

<!-- hq:end -->

## Bluetti Monitoring

Monitors Bluetti power stations from SignalK over Bluetooth, through the server's BLE Manager API or, as a fallback,
BlueZ directly. How it works, and why, including the encryption schemes and the history of the BLE Manager
`WriteValue` error: [docs/developer/architecture.md](docs/developer/architecture.md). Read it before changing a
transport, the protocol or a register map, and keep it up to date when they change.

- No build step: the server loads `index.js`. `npm install` needs a Node.js with native addon support, for
  `@naugehyde/node-ble`.
- When a new path outside the SignalK electrical schema is added to `STANDARD_FIELD_PATHS`, add its entry to
  `NON_SPEC_PATH_METADATA` too, or webapps show it without units.
- `lib/device.js`, `lib/scanner.js`, `lib/ble-manager-device.js` and `lib/ble-manager-scanner.js` are BLE glue, left
  out of the coverage target. `lib/protocol-session.js` has no tests of its own yet: both device modules exercise it.
- `devices/*.yaml` are the bundled register maps, with an annotated template in `docs/examples/model_definition.yaml`.
  The tests check every bundled map.
