# Changelog

All notable changes to this plugin are documented here. Format loosely follows [Keep a Changelog](https://keepachangelog.com/).

## [2.3.0]

- **Battery capacity** follows SignalK server `v2.38.0`, which defines `capacity.nominal` and `capacity.remaining` as a charge in coulombs ([signalk-server#3324](https://github.com/SignalK/signalk-server/pull/3324)). Until now the plugin sent energy in joules there, so since `v2.38.0` a 1,024Wh Elite 100 V2 showed as about 1,024Ah.
  - Energy moves to `electrical.batteries.<name>.capacity.nominalEnergy` and `capacity.remainingEnergy` (J, with units metadata), for every model with a `total_capacity`
  - `capacity.nominal` and `capacity.remaining` are now in coulombs, published only where the register map gives the battery's `nominal_voltage` from Bluetti's spec sheet: AC200P (50V) and Elite 100 V2 (51.2V)
  - Displays, alarms or other plugins reading `capacity.nominal` or `capacity.remaining` as energy should switch to the `*Energy` paths
  - Your own register maps can add a `nominal_voltage` constant to get the charge paths (see `docs/examples/model_definition.yaml`)

## [2.2.3]

- **BLE Manager**: Revert cancel connection attempt on plugin stop

## [2.2.2]

- **BLE Manager**: plugin stop cancels a connection attempt still in progress instead of waiting for it, so the device is free straight away for the restarted plugin (needs SignalK server `v2.34.0`+)
- Recommend SignalK server `v2.35.0` as minimum for BLE Manager use, which adds clean plugin shutdown on server stop and on the admin UI's Restart button, on top of `v2.34.0`'s BLE fixes

## [2.2.1]

- Publish units for the paths outside the SignalK spec (second PV string `pv2.*`, per-phase `L1`..`L3` charger/inverter/smart-meter values, `energyGeneratedTotal`, `controllerTemperature`), sent once per device at connect, so displays and unit conversion work for them
- Plugin stop now waits (up to 5s) for each device to disconnect and release its GATT claim, so a config save no longer restarts the plugin while the old connection is still closing
- Fix battery time remaining (`electrical.batteries.<name>.capacity.timeRemaining`), which was published in minutes where SignalK expects seconds, so it read 60 times too low (AC200P, AC50B, AC70, EL30V2, Handsfree 1)

## [2.2.0]

- Device address is now picked from a dropdown of discovered Bluetti devices (including any the SignalK BLE Manager can see) instead of typed in
- Recognise Bluetti units that advertise no BLE name, by PowerOak's manufacturer ID (3846) or the BLE Manager's "SHENZHEN POWEROAK NEWENER CO., LTD" vendor name
- Tighter Bluetti name matching, so unrelated devices such as "Apple, Inc." are no longer mistaken for Bluetti models
- The new SignalK **BLE Manager** is now the default
  - Ensures this plugin co-operates well with other BLE plugins
  - Recommend use of `v2.34.0` of SignalK as minimum, which has several important BLE fixes
  - Original direct mode remains working as an option to fall back to

## [2.1.4]

- Release stale GATT claims on plugin start
  - Includes clearing status on BLE Manager if option to use that switched off and plugin restarts

## [2.1.3]

- **Direct BlueZ connection**
  - Fix lifecycle listener when there's no bluetooth adaptor present

## [2.1.2]

- **Direct BlueZ connection**
  - Fixed a permanent reconnect failure (`Connect error: interface not found in proxy object: org.bluez.Device1`) when using direct `bluez` access (the default) — BlueZ can forget an unpaired device it once knew about (e.g. after a `bluetoothd` restart, or its own cache eviction after a while out of range), and the plugin had no way to recover since it only scans once at startup. It now runs a short rediscovery scan when this happens, letting BlueZ relearn the device so the next reconnect attempt can succeed

## [2.1.1]

- **BLE Manager**
  - BLE Manager default switched back to off
    - Race condition was found in SignalK server BLE Manager (a first GATT write can lose a race against BlueZ's own service resolution, surfacing as a `WriteValue` dbus error) — direct `bluez` access remains solid, so it's the safe default again
    - Tracking BLE Manager fixes [PR#3051](https://github.com/SignalK/signalk-server/pull/3051) and [PR#3057](https://github.com/SignalK/signalk-server/pull/3057)

- **Elite 100V2**
  - `ac_output_voltage` now publishes to `electrical.inverters.{name}.ac.lineNeutralVoltage` instead of the non-standard `ac.voltage`, so SignalK clients show it with a "V" unit like other voltages

## [2.1.0]

- **BLE Manager**
  - This is now tested as stable, and using it means much less chance of interference between BLE plugins on the same server, so it is now the default option if enabled on the server
  - BLE Manager can be switched off from plugin config if you want to go back to direct `bluez` access
- **Elite 100V2**
  - Additional mappings to monitor AC output voltage when inverter on, and AC input current from shore power
- **Decimal Values**
  - All values now shown using same precision as offered by Bluetti, so volts/amps/watts/temperature will show with decimal places rather than as integers if the device supports that

## [2.0.3]

- Attempts to auto-release now a previous stuck GATT claim when using the new BLE Manager on SignalK

## [2.0.2]

- Fix for device not recognized when using the new BLE Manager option

## [2.0.1]

- When using BLE Manager, repeat scans if no device found initially

## [2.0.0]

- Optional support for SignalK server's new BLE Manager API
  - Requires SignalK Server version >= 2.31.0)
  - Config has a **Use the SignalK BLE Manager API** setting, only shown when the server supports it, off by default.
  - Lets this plugin share the BLE adapter with other BLE plugins through the server instead of opening its own BlueZ session.

## [1.5.1]

- Simplify the custom device configuration override
- 'Register Map' is now 'Device Configuration'
- Bundled register maps moved from `registers/` to `devices/`

## [1.5.0]

- Expanded Bluetti model support, over 20 now with register mappings
- Configuration moved from CSV to YAML
- Configurable directory to add YAML files for unsupported Bluetti models
- CLI `models` command lists supported register maps with field/constant counts

## [1.4.1]

- Basic test suite

## [1.4.0]

- Normalize and extend paths for SignalK
  - Elite 100 v2 now publishes 12 paths, the AC200P 22
- Metadata update for package, including git repo transfer
- README and CHANGELOG now included in package
- CLI commands now guess MAC address if one not provided
- CSV files now can provide static defaults, e.g. for DC output voltage, where the unit itself does not expose this over BLE

## [1.3.2]

- Correct SignalK paths so state of charge shows as a percentage
  - From `electrical.batteries.<id>.stateOfCharge` to `electrical.batteries.<id>.capacity.stateOfCharge`

## [1.3.1]

- Back off if bluetooth daemon not available at startup
- Fix scaling of current state of charge value

## [1.3.0]

- Fix handling of node-ble 128-bit UUIDs
- Fix encrypted reads for Elite v2 BLE
  - Confirmed successful values read from an Elite 100 V2
- CLI now has separate `dump` and `info` commands for raw and interpreted data

## [1.2.0]

- Stop scanner going into continuous scan loop if configured device not found
- Add discovery timeout
- Added CLI to scan and inspect devices
- Build tools added oxfmt and oxlint to improve cod quality
- Fix upstream EventEmitter leak in `@naugehyde/node-ble`

## [1.1.2-alpha]

- Fix crash on scan completion

## [1.1.1-alpha]

- Add timeout handling for BLE connect/polling

## [1.1.0-alpha]

- Switch BLE backend from `@stoprocent/noble` to `@naugehyde/node-ble` (BlueZ D-Bus), so connections persist across disconnects without needing a rescan

## [1.0.8-alpha]

- Improve connect/reconnect behaviour

## [1.0.7-alpha]

- Validate the encryption key file; stop scanning once a device connection starts

## [1.0.6-alpha] and earlier

- Initial register map support, BLE scanning, and encryption-key auto-detection, plus assorted fixes leading up to the first alpha releases

## [1.0.0]

- Initial release
