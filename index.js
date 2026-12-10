"use strict";

const os = require("os");
const path = require("path");
const fs = require("fs");

const PLUGIN_ID = "signalk-bluetti-plugin";
const DEVICES_DIR = path.join(__dirname, "devices");

// Bluetti device BLE name prefixes (mirrors scanner.js).
const BLUETTI_PREFIXES = ["BT-TH-", "BLUETTI", "AC", "EP", "EB", "EL", "PR", "AP"];

// Search $HOME for exactly one CSV whose stem looks like a Bluetti device ID.
// Returns the full path if exactly one match, empty string otherwise.
function findBluettiEncryptionCsvInHome() {
  try {
    const homeDir = os.homedir();
    const matches = fs.readdirSync(homeDir).filter((f) => {
      if (!f.toLowerCase().endsWith(".csv")) return false;
      const stem = f.slice(0, -4).toUpperCase();
      return BLUETTI_PREFIXES.some((p) => stem.startsWith(p));
    });
    return matches.length === 1 ? path.join(os.homedir(), matches[0]) : "";
  } catch {
    return "";
  }
}

// Devices that advertise no local name show up under the BLE Manager's vendor
// name substitute (e.g. "SHENZHEN POWEROAK NEWENER CO., LTD") — label those
// simply as Bluetti. RSSI helps tell this boat's unit from a neighbour's.
function formatDeviceLabel(d) {
  const name = !d.name || /poweroak/i.test(d.name) ? "Bluetti" : d.name;
  const status = d.configuredOnly ? " · not seen since restart" : "";
  const rssi = typeof d.rssi === "number" && d.rssi !== 0 ? ` · ${d.rssi}dBm` : "";
  return `${name} (${d.address})${rssi}${status}`;
}

function yamlModelNames(dir) {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => f.replace(/\.ya?ml$/, ""))
      .sort();
  } catch {
    return [];
  }
}

// The directory a user can drop their own device configuration YAML files into,
// without needing to fork/publish the plugin — defaults to a `bluetti`
// subdirectory of the SignalK home directory (e.g. ~/.signalk/bluetti).
// `app.config.configPath` isn't part of the documented plugin API but is the
// long-established way plugins locate the SignalK home directory.
function defaultUserRegistersDir(app) {
  const home = app && app.config && app.config.configPath;
  return home ? path.join(home, "bluetti") : null;
}

module.exports = function (app) {
  const log = (msg) => app.debug(msg);

  // app.bleApi is only present on SignalK server >= 2.31.0, which added a
  // server-managed BLE Manager API (GATT connections routed through the
  // server, shared across plugins, with provider failover). Only offer the
  // option to use it when it's actually there.
  const bleApiAvailable = !!app.bleApi;

  let scanner = null;
  let activeDevices = [];
  // Bluetti devices seen so far (normalised address → { address, name, rssi }),
  // offered as choices in the config form's address dropdown. Deliberately
  // kept across stop()/start() — saving the config restarts the plugin, and
  // the list shouldn't empty out from under the form each time.
  const discoveredDevices = new Map();
  let waitingStatusTimer = null;
  let discoveryRestTimer = null;

  // Discovery-only mode (no devices configured yet) cycles scan/rest rather
  // than scanning once and going quiet forever, or scanning nonstop — a
  // rest period lets a shared BlueZ discovery session breathe and avoids
  // pinning the plugin as an always-on BLE Manager API consumer.
  const DISCOVERY_SCAN_MS = 15000;
  const DISCOVERY_REST_MS = 45000;

  // How long to run BlueZ discovery when a connected device's D-Bus object has
  // gone missing (see lib/device.js's isDeviceMissingError) — long enough for
  // BlueZ to receive an advertisement and recreate it.
  const REDISCOVER_SCAN_MS = 20000;

  // Upper bound on how long stop() waits for devices to disconnect and release
  // their GATT claims — BlueZ/D-Bus calls can hang, and the server shouldn't.
  const STOP_TIMEOUT_MS = 5000;

  const defaultUserDir = defaultUserRegistersDir(app);
  const builtins = yamlModelNames(DEVICES_DIR);
  // Models available for the dropdown at schema-render time — bundled plus
  // whatever's already sitting in the default user directory. If `registersDir`
  // is overridden away from the default, models unique to that directory won't
  // appear here until the plugin restarts with the new setting saved.
  const allModels = [...new Set([...builtins, ...(defaultUserDir ? yamlModelNames(defaultUserDir) : [])])].sort(
    (a, b) => a.localeCompare(b),
  );

  // ── Plugin metadata ────────────────────────────────────────────────────

  const plugin = {
    id: PLUGIN_ID,
    name: "Bluetti Power Station (BLE)",
    description: "Monitors Bluetti power devices via Bluetooth LE and publishes to electrical.* paths",
  };

  // ── Config schema ──────────────────────────────────────────────────────

  // A function rather than a static object so the address dropdown reflects
  // whatever has been discovered by the time the config page is opened.
  plugin.schema = function () {
    refreshFromBleManager();
    return buildSchema(knownDeviceChoices());
  };

  const buildSchema = (choices) => ({
    type: "object",
    required: [],
    properties: {
      scanOnStart: {
        type: "boolean",
        title: "Scan for new devices on plugin start",
        description: "Runs a short BLE scan and logs discovered Bluetti devices. Useful for finding device addresses.",
        default: true,
      },
      ...(bleApiAvailable
        ? {
            useBleManagerApi: {
              type: "boolean",
              title: "Use the SignalK BLE Manager API",
              description:
                "Route all Bluetooth access through SignalK server's BLE Manager API (server >= 2.31.0) instead of connecting to BlueZ directly, so this plugin can share the BLE adapter with other BLE plugins. Requires the server to have a Bluetooth local adapter or BLE gateway available (Server → Settings → Bluetooth). SignalK server 2.34.0 or later recommended. Turn off to fall back to direct BlueZ access.",
              default: true,
            },
          }
        : {}),
      registersDir: {
        type: "string",
        title: "Custom Device Configuration Directory",
        description: `Directory to scan for your own device configuration YAML files (e.g. for a model this plugin doesn't bundle yet), in addition to the ones built in. Leave blank to use the default: ${defaultUserDir || "<SignalK home>/bluetti"}.`,
        default: "",
      },
      devices: {
        type: "array",
        title: "Devices",
        description: "One entry per Bluetti device you want to monitor.",
        items: {
          type: "object",
          required: ["address", "name"],
          properties: {
            enabled: {
              type: "boolean",
              title: "Enabled",
              default: true,
            },
            address: {
              type: "string",
              title: "Device",
              description:
                "Bluetti devices discovered nearby. If yours isn't listed, make sure it's powered on and in range, give the plugin a minute to scan, then reopen this page.",
              enum: choices.length > 0 ? choices.map((d) => d.address) : [""],
              enumNames: choices.length > 0 ? choices.map(formatDeviceLabel) : ["No Bluetti devices detected yet"],
            },
            name: {
              type: "string",
              title: "Device name (used in SignalK path)",
              description: 'e.g. "house" → electrical.batteries.house.voltage',
            },
            builtinModel: {
              type: "string",
              title: "Device Configuration",
              description:
                "Select a device configuration for your model — bundled with the plugin, or dropped into the custom device configuration directory above.",
              enum: allModels,
              default: allModels.length > 0 ? allModels[0] : "",
            },
            encryptionCsvPath: {
              type: "string",
              title: "Bluetti encryption CSV path (optional)",
              description:
                "Path to the encrypted CSV file provided by Bluetti for your device. Leave blank for unencrypted devices.",
              default: findBluettiEncryptionCsvInHome(),
            },
            pollIntervalSeconds: {
              type: "number",
              title: "Poll interval (seconds)",
              default: 10,
              minimum: 2,
            },
          },
        },
        default: [],
      },
    },
  });

  plugin.uiSchema = {
    registersDir: { "ui:placeholder": defaultUserDir || "e.g. /home/pi/.signalk/bluetti" },
    devices: {
      items: {
        name: { "ui:placeholder": "house" },
        encryptionCsvPath: { "ui:placeholder": "e.g. /path/to/19e1646709e0421b755fa9dda74.csv" },
      },
    },
  };

  // ── Device discovery for the config dropdown ───────────────────────────

  const normaliseAddress = (addr) => String(addr).toLowerCase().replace(/:/g, "");

  function rememberDevice(address, name, rssi) {
    const key = normaliseAddress(address);
    const prev = discoveredDevices.get(key);
    discoveredDevices.set(key, { address, name: name || (prev && prev.name) || "", rssi });
  }

  // The BLE Manager API keeps its own table of everything any provider has
  // seen, regardless of which transport this plugin uses or whether our own
  // scan is running — pick up Bluettis from it too. Async, so this lands in
  // time for the next render of the config page rather than the current one.
  function refreshFromBleManager() {
    if (!bleApiAvailable) return;
    let isBluettiDevice;
    try {
      ({ isBluettiDevice } = require("./lib/scanner"));
    } catch {
      return;
    }
    Promise.resolve(app.bleApi.getDevices())
      .then((devices) => {
        for (const d of devices || []) {
          if (d && d.mac && isBluettiDevice(d.name)) rememberDevice(d.mac, d.name, d.rssi);
        }
      })
      .catch((err) => log(`BLE Manager getDevices() failed: ${err.message}`));
  }

  // Discovered devices, plus any already-configured address that hasn't been
  // re-seen since the server started — otherwise a saved selection would drop
  // out of the dropdown's enum and look like it had been lost.
  function knownDeviceChoices() {
    const byAddr = new Map(discoveredDevices);
    let configured = [];
    try {
      configured = (app.readPluginOptions().configuration || {}).devices || [];
    } catch {}
    for (const cfg of configured) {
      if (cfg && cfg.address && !byAddr.has(normaliseAddress(cfg.address))) {
        byAddr.set(normaliseAddress(cfg.address), { address: cfg.address, name: cfg.name, configuredOnly: true });
      }
    }
    // Keep the configured spelling of an address as the enum value, so a saved
    // "dc:06:…" still validates against a discovered "DC:06:…".
    for (const cfg of configured) {
      const entry = cfg && cfg.address && byAddr.get(normaliseAddress(cfg.address));
      if (entry) entry.address = cfg.address;
    }
    return [...byAddr.values()].sort((a, b) => a.address.localeCompare(b.address));
  }

  // ── Start ──────────────────────────────────────────────────────────────

  plugin.start = function (options) {
    let Scanner,
      BluettiDevice,
      BleManagerScanner,
      BleManagerDevice,
      loadRegisters,
      buildDelta,
      buildMetaDelta,
      readEncryptionKey;
    try {
      Scanner = require("./lib/scanner");
      BluettiDevice = require("./lib/device");
      BleManagerScanner = require("./lib/ble-manager-scanner");
      BleManagerDevice = require("./lib/ble-manager-device");
      ({ loadRegisters } = require("./lib/register-loader"));
      ({ buildDelta, buildMetaDelta } = require("./lib/path-mapper"));
      ({ readEncryptionKey } = require("./lib/encryption"));
    } catch (err) {
      app.setPluginError(`Dependency load failed: ${err.message}. Run: npm install inside the plugin directory.`);
      return;
    }

    // On by default whenever the server offers it — only an explicit `false`
    // opts back out to direct BlueZ.
    const useBleManager = bleApiAvailable && options.useBleManagerApi !== false;
    if (options.useBleManagerApi === true && !bleApiAvailable) {
      log(
        "useBleManagerApi is enabled but this SignalK server has no BLE Manager API (requires >= 2.31.0) — falling back to direct BlueZ access.",
      );
    }
    log(
      useBleManager
        ? "Using the SignalK BLE Manager API for Bluetooth access."
        : "Using direct BlueZ access for Bluetooth.",
    );

    const userRegistersDir = options.registersDir || defaultUserDir;
    if (userRegistersDir) {
      try {
        fs.mkdirSync(userRegistersDir, { recursive: true });
      } catch (err) {
        log(`Could not create custom device configuration directory "${userRegistersDir}": ${err.message}`);
      }
    }

    const devices = (options.devices || []).filter((d) => d.enabled !== false);

    // A GATT claim taken out under our pluginId in a previous session (e.g. an
    // ungraceful stop, or the user having since switched useBleManagerApi off)
    // otherwise lingers in the server's BLE Manager state until the whole
    // server restarts — release it now regardless of which transport we're
    // about to use this session. releaseGATTDevice() is a no-op if we don't
    // hold the claim, and rejects (harmlessly, for us to ignore) if someone
    // else does. Servers from 2.34.0 release a stopped plugin's claims
    // themselves (signalk-server#3093), so this only matters before that.
    if (bleApiAvailable) {
      for (const cfg of devices) {
        app.bleApi.releaseGATTDevice(cfg.address, PLUGIN_ID).catch(() => {});
      }
    }

    // Once specific devices are configured, matching is done purely by MAC
    // address (see the `discovered` handler below) — the scanner's own
    // Bluetti-name-prefix filter is only useful for the discovery/logging
    // mode below and would otherwise silently drop a configured device whose
    // advertised name isn't recognised (or isn't reported at all by a given
    // BLE transport), leaving it stuck "Waiting for device(s)" forever.
    const scannerOpts = { includeAll: devices.length > 0 };
    scanner = useBleManager ? new BleManagerScanner(app, PLUGIN_ID, log, scannerOpts) : new Scanner(log, scannerOpts);

    if (devices.length === 0) {
      // Discovery-only mode: log anything Bluetti-shaped that appears, then
      // rest and scan again — keeps the plugin periodically visible on the
      // BLE Manager admin page instead of scanning once and going quiet.
      scanner.on("discovered", ({ address, name }) => {
        rememberDevice(address, name);
        app.setPluginStatus(`Discovered: ${name} [${address}] — copy address into plugin config`);
      });
      scanner.on("scanComplete", (found) => {
        if (found.length === 0)
          app.setPluginStatus("Scan complete — no Bluetti devices found nearby. Resuming shortly …");
        discoveryRestTimer = setTimeout(() => {
          discoveryRestTimer = null;
          void scanner.startScan(DISCOVERY_SCAN_MS);
        }, DISCOVERY_REST_MS);
      });
      if (options.scanOnStart !== false) {
        app.setPluginStatus("No devices configured — scanning for Bluetti devices …");
        void scanner.startScan(DISCOVERY_SCAN_MS);
      } else {
        app.setPluginStatus("No devices configured. Add a device in plugin settings.");
      }
      return;
    }

    // Validate any explicitly-configured encryption CSV paths up front.
    for (const cfg of devices) {
      if (cfg.encryptionCsvPath) {
        const err = validateEncryptionCsvPath(cfg.encryptionCsvPath, cfg.name);
        if (err) {
          app.setPluginError(err);
          return;
        }
      }
    }

    // Build address → cfg lookup (normalise to lowercase, no colons)
    const normalise = (addr) => addr.toLowerCase().replace(/:/g, "");
    const pending = new Map(devices.map((cfg) => [normalise(cfg.address), cfg]));
    const deps = {
      BluettiDevice,
      BleManagerDevice,
      useBleManager,
      loadRegisters,
      buildDelta,
      buildMetaDelta,
      readEncryptionKey,
      userRegistersDir,
    };

    scanner.on("discovered", ({ address, name, device: bleDevice, isBluetti }) => {
      if (isBluetti) rememberDevice(address, name);
      const cfg = pending.get(normalise(address));
      if (cfg) {
        pending.delete(normalise(address));
        app.setPluginStatus(`Found ${name} [${address}] — connecting …`);
        startDevice(cfg, bleDevice, name, deps);
        if (pending.size === 0) {
          clearInterval(waitingStatusTimer);
          waitingStatusTimer = null;
          // All configured devices found — release our discovery session.
          // BlueZ handles scan+connect coexistence at the adapter level, so this
          // doesn't affect the just-started connection.
          scanner.stopScan();
        }
      } else {
        log(`Discovered unconfigured Bluetti device: ${name} [${address}]`);
      }
    });

    // Periodic status update only — does not touch the scan/discovery session,
    // which is left running continuously (see startScan(null) below) so we don't
    // repeatedly tear down and restart BlueZ discovery shared with other plugins.
    waitingStatusTimer = setInterval(() => {
      if (pending.size > 0) {
        const missing = [...pending.values()].map((c) => `${c.name} [${c.address}]`).join(", ");
        app.setPluginStatus(`Waiting for device(s): ${missing} …`);
      }
    }, 30000);

    app.setPluginStatus(`Scanning for ${devices.length} configured device(s) …`);
    void scanner.startScan(null);
  };

  // Search $HOME for an encryption CSV for bleName.
  // Priority: 1) <bleName>.csv  2) bluetti_device_licence.csv
  function findEncryptionCsvInHome(bleName) {
    const homeDir = os.homedir();
    try {
      const files = fs.readdirSync(homeDir);
      const specific = files.find((f) => f.toLowerCase() === `${bleName.toLowerCase()}.csv`);
      if (specific) return path.join(homeDir, specific);
      const generic = files.find((f) => f.toLowerCase() === "bluetti_device_licence.csv");
      if (generic) return path.join(homeDir, generic);
    } catch {}
    return null;
  }

  function validateEncryptionCsvPath(csvPath, deviceName) {
    try {
      fs.accessSync(csvPath, fs.constants.R_OK);
    } catch {
      return `[${deviceName}] Encryption CSV not found or not readable: ${csvPath}`;
    }
    let lines;
    try {
      lines = fs
        .readFileSync(csvPath, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
    } catch (err) {
      return `[${deviceName}] Could not read encryption CSV "${csvPath}": ${err.message}`;
    }
    if (lines[0] !== "bluetti") {
      return `[${deviceName}] Encryption CSV does not look like a Bluetti key file (expected first line "bluetti"): ${csvPath}`;
    }
    if (lines.length < 4) {
      return `[${deviceName}] Encryption CSV is missing the key line (expected 4 lines): ${csvPath}`;
    }
    return null;
  }

  // Finds <model>.yaml (or .yml), checking the custom directory before the
  // bundled one so a user's own file can override a built-in of the same name.
  function findModelFile(model, userRegistersDir) {
    const dirs = [userRegistersDir, DEVICES_DIR].filter(Boolean);
    for (const dir of dirs) {
      for (const ext of [".yaml", ".yml"]) {
        const p = path.join(dir, `${model}${ext}`);
        if (fs.existsSync(p)) return p;
      }
    }
    return null;
  }

  function resolveRegisterMapPath(cfg, userRegistersDir) {
    const { builtinModel } = cfg;
    if (!builtinModel) throw new Error("No device configuration: select a model");
    const found = findModelFile(builtinModel, userRegistersDir);
    if (!found)
      throw new Error(
        `Device configuration "${builtinModel}" not found (checked ${userRegistersDir ? `${userRegistersDir} and ` : ""}${DEVICES_DIR})`,
      );
    return found;
  }

  // Direct-BlueZ only: BlueZ can forget an unpaired device it once knew about
  // (bluetoothd restart, or its own cache eviction after a while out of range),
  // after which the plugin's persisted node-ble Device object can never
  // reconnect on its own — nothing short of a fresh scan makes BlueZ recreate
  // the device's D-Bus object. Safe to call repeatedly: Scanner.startScan() is
  // a no-op while a scan is already running, and briefly co-existing with an
  // in-progress connection attempt is fine (BlueZ handles scan+connect
  // coexistence at the adapter level — see the discovered handler above).
  function triggerRediscoveryScan() {
    if (scanner) void scanner.startScan(REDISCOVER_SCAN_MS);
  }

  function startDevice(
    cfg,
    bleDevice,
    bleName,
    {
      BluettiDevice,
      BleManagerDevice,
      useBleManager,
      loadRegisters,
      buildDelta,
      buildMetaDelta,
      readEncryptionKey,
      userRegistersDir,
    },
  ) {
    const { address, name, encryptionCsvPath = "", pollIntervalSeconds = 10 } = cfg;
    const registerCache = new Map(); // last-known value per field_name, across polls — see buildDelta

    let registerPath;
    try {
      registerPath = resolveRegisterMapPath(cfg, userRegistersDir);
    } catch (err) {
      app.setPluginError(`[${name}] ${err.message}`);
      return;
    }

    let fields;
    try {
      fields = loadRegisters(registerPath);
      log(`[${name}] Loaded ${fields.length} registers from ${registerPath}`);
    } catch (err) {
      app.setPluginError(`[${name}] Failed to load device configuration "${registerPath}": ${err.message}`);
      return;
    }

    let effectiveEncryptionPath = encryptionCsvPath;
    if (!effectiveEncryptionPath && bleName) {
      const autoPath = findEncryptionCsvInHome(bleName);
      if (autoPath) {
        effectiveEncryptionPath = autoPath;
        log(`[${name}] Auto-detected encryption CSV for ${bleName}: ${autoPath}`);
      }
    }

    let xorKey = null;
    if (effectiveEncryptionPath) {
      try {
        xorKey = readEncryptionKey(effectiveEncryptionPath);
        log(`[${name}] Loaded encryption key from ${effectiveEncryptionPath}`);
      } catch (err) {
        app.setPluginError(`[${name}] Failed to read encryption key: ${err.message}`);
        return;
      }
    }

    const device = useBleManager
      ? new BleManagerDevice({
          app,
          pluginId: PLUGIN_ID,
          address,
          name,
          fields,
          pollIntervalMs: pollIntervalSeconds * 1000,
          xorKey,
          log,
        })
      : new BluettiDevice({
          address,
          name,
          device: bleDevice,
          fields,
          pollIntervalMs: pollIntervalSeconds * 1000,
          xorKey,
          log,
          onDeviceMissing: triggerRediscoveryScan,
        });

    // Units for the paths we publish outside the SignalK spec — once per
    // device session, on first connect (the server keeps metadata after that).
    let metaSent = false;
    device.on("connected", () => {
      app.setPluginStatus(`Connected to ${name} [${address}]`);
      if (metaSent) return;
      metaSent = true;
      const metaDelta = buildMetaDelta(fields, name, PLUGIN_ID);
      if (metaDelta) app.handleMessage(PLUGIN_ID, metaDelta);
    });

    device.on("registers", (registers) => {
      const delta = buildDelta(registers, fields, name, PLUGIN_ID, { cache: registerCache });
      if (delta) app.handleMessage(PLUGIN_ID, delta);
    });

    device.start();
    activeDevices.push(device);
  }

  // ── Stop ───────────────────────────────────────────────────────────────

  // Returns a Promise (which the server awaits) that resolves once every
  // device has disconnected and released its GATT claim, or STOP_TIMEOUT_MS
  // has passed — so a config save's restart doesn't connect while the old
  // session is still closing.
  plugin.stop = function () {
    const stopping = activeDevices.map((d) =>
      Promise.resolve(d.stop()).catch((err) => log(`Device stop failed: ${err.message}`)),
    );
    activeDevices = [];
    if (waitingStatusTimer) {
      clearInterval(waitingStatusTimer);
      waitingStatusTimer = null;
    }
    if (discoveryRestTimer) {
      clearTimeout(discoveryRestTimer);
      discoveryRestTimer = null;
    }
    if (scanner) {
      scanner.stopAll();
      scanner = null;
    }
    if (stopping.length === 0) return Promise.resolve();
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => {
        log(`Timed out after ${STOP_TIMEOUT_MS / 1000}s waiting for device(s) to disconnect`);
        resolve();
      }, STOP_TIMEOUT_MS);
    });
    return Promise.race([Promise.all(stopping), timeout]).finally(() => clearTimeout(timer));
  };

  return plugin;
};
