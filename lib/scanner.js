"use strict";

const EventEmitter = require("events");

// The two-letter model families are always followed by a digit (AC200M…,
// EB3A…, EL100V2…) — requiring it stops them matching unrelated names such as
// BLE Manager's vendor-name substitutes ("Apple, Inc.", "Espressif …").
const BLUETTI_NAME_PATTERN = /^(BT-TH-|BLUETTI|(AC|EP|EB|EL|PR|AP)\d)/i;

// Retry/backoff for BLE adapter init — covers the case where SignalK (and this
// plugin) starts before bluetoothd/D-Bus is up, e.g. on boot when service
// ordering isn't configured. Retries forever with capped exponential backoff
// rather than giving up after one attempt.
const ADAPTER_INIT_RETRY_INITIAL_MS = 2000;
const ADAPTER_INIT_RETRY_MAX_MS = 30000;

// Bluetooth SIG company ID of SHENZHEN POWEROAK NEWENER CO., LTD — Bluetti's
// parent company. Some units advertise no local name at all, only
// manufacturer data under this ID, so the name pattern above never matches
// them.
const POWEROAK_COMPANY_ID = 3846;

// `manufacturerIds` — company IDs from the advertisement's manufacturer data,
// when the transport exposes them. SignalK's BLE Manager getDevices() also
// substitutes the vendor name for a missing local name, so "POWEROAK" in the
// name is accepted too.
function isBluettiDevice(name, manufacturerIds = []) {
  if (manufacturerIds.some((id) => Number(id) === POWEROAK_COMPANY_ID)) return true;
  if (!name) return false;
  return /POWEROAK/i.test(name) || BLUETTI_NAME_PATTERN.test(name);
}

class Scanner extends EventEmitter {
  constructor(log, { includeAll = false } = {}) {
    super();
    this._log = log;
    this._includeAll = includeAll; // when true, emit non-Bluetti BLE devices too
    this._bluetooth = null;
    this._destroy = null;
    this._adapter = null;
    this._scanning = false;
    this._scanTimer = null;
    this._pollTimer = null;
    this._found = new Map(); // normalised address → { address, name, device, isBluetti }
    this._stopped = false;
    this._retryTimer = null;
    this._retryResolve = null;
  }

  async _init() {
    if (this._adapter) return;
    const { createBluetooth } = require("@naugehyde/node-ble");
    const bt = createBluetooth();

    // node-ble's underlying dbus-next MessageBus reports a failed or later-dropped
    // system-bus connection (no D-Bus daemon at all — e.g. a CI sandbox with no
    // /var/run/dbus/system_bus_socket — or bluetoothd restarting) as an 'error'
    // event, not a promise rejection: defaultAdapter() below would otherwise hang
    // forever awaiting a reply that never arrives. SignalK doesn't sandbox plugins,
    // so an unlistened EventEmitter 'error' here throws and kills the whole server
    // process (and restart-loops it under systemd). Keep a listener attached for
    // the life of this bus connection: while _init() is pending it rejects that
    // call instead; afterwards it just logs and forces a fresh bus/adapter on the
    // next scan attempt.
    let onInitError = null;
    const onBusError = (err) => {
      if (onInitError) {
        onInitError(err);
        return;
      }
      this._log(`BLE D-Bus connection error: ${err.message}`);
      this._adapter = null;
      this._bluetooth = null;
      this._destroy = null;
      try {
        bt.destroy();
      } catch {}
    };
    bt.bluetooth.dbus.on("error", onBusError);

    try {
      this._adapter = await new Promise((resolve, reject) => {
        onInitError = reject;
        // dbus-next's getProxyObject() fires the Introspect call and only attaches
        // a handler to it after awaiting _initHighLevelClient() (an AddMatch round
        // trip). If org.bluez isn't on the bus (e.g. CI), the Introspect error lands
        // during that wait and is briefly an *unhandled* rejection — fatal under
        // --unhandled-rejections=strict / the SignalK plugin-CI lifecycle check.
        // Doing the high-level-client init up front makes that await a no-op, so
        // the handler is attached before any reply can arrive.
        const dbus = bt.bluetooth.dbus;
        const warmUp =
          typeof dbus._initHighLevelClient === "function" ? dbus._initHighLevelClient() : Promise.resolve();
        warmUp.then(() => bt.bluetooth.defaultAdapter()).then(resolve, reject);
      });
    } catch (err) {
      // Don't leak the D-Bus connection on a failed attempt — a retry will
      // create a fresh one.
      bt.bluetooth.dbus.removeListener("error", onBusError);
      try {
        bt.destroy();
      } catch {}
      throw err;
    } finally {
      onInitError = null;
    }
    this._bluetooth = bt.bluetooth;
    // Call through `bt` rather than destructuring — destroy() is a method on the
    // returned object and must keep its receiver.
    this._destroy = () => {
      bt.bluetooth.dbus.removeListener("error", onBusError);
      bt.destroy();
    };
  }

  // Retries _init() with capped exponential backoff until it succeeds or
  // stopAll()/stopScan() cancels the wait (this._stopped).
  async _initWithRetry() {
    let delay = ADAPTER_INIT_RETRY_INITIAL_MS;
    for (;;) {
      try {
        await this._init();
        return;
      } catch (err) {
        if (this._stopped) throw err;
        this._log(`BLE adapter not ready (${err.message}) — retrying in ${Math.round(delay / 1000)}s …`);
        await this._delay(delay);
        if (this._stopped) throw new Error("scanner stopped while waiting for BLE adapter");
        delay = Math.min(delay * 2, ADAPTER_INIT_RETRY_MAX_MS);
      }
    }
  }

  _delay(ms) {
    return new Promise((resolve) => {
      this._retryResolve = resolve;
      this._retryTimer = setTimeout(() => {
        this._retryTimer = null;
        this._retryResolve = null;
        resolve();
      }, ms);
    });
  }

  // Cancels a pending _delay() wait immediately, if one is in flight.
  _cancelRetryWait() {
    if (this._retryTimer) {
      clearTimeout(this._retryTimer);
      this._retryTimer = null;
    }
    if (this._retryResolve) {
      const resolve = this._retryResolve;
      this._retryResolve = null;
      resolve();
    }
  }

  // `durationMs` — auto-stop (and release BlueZ discovery) after this long.
  // Pass `null` for an open-ended scan that runs until stopScan() is called
  // explicitly; used for long-lived "keep looking" scans so we don't churn
  // the adapter's shared discovery session (see stopScan()).
  async startScan(durationMs = 15000) {
    if (this._scanning) return;
    this._stopped = false;

    try {
      await this._initWithRetry();
    } catch {
      // Cancelled via stopAll()/stopScan() while waiting for the adapter.
      return;
    }
    if (this._stopped) return;

    this._found.clear();
    this._scanning = true;
    this._log(
      durationMs ? `Scanning for Bluetti devices for ${durationMs / 1000}s …` : "Scanning for Bluetti devices …",
    );

    try {
      if (!(await this._adapter.isDiscovering())) {
        await this._adapter.startDiscovery();
      }
    } catch (err) {
      this._log(`Failed to start BLE discovery: ${err.message}`);
      this._scanning = false;
      return;
    }

    if (durationMs) {
      this._scanTimer = setTimeout(() => this.stopScan(), durationMs);
    }
    this._pollTimer = setInterval(() => this._poll(), 1000);
    void this._poll(); // check immediately for already-known devices
  }

  async _poll() {
    if (!this._adapter || !this._scanning) return;
    let addresses;
    try {
      addresses = await this._adapter.devices();
    } catch {
      return;
    }
    for (const addr of addresses) {
      if (!this._scanning) break; // scanner stopped while we were iterating
      const normAddr = addr.toLowerCase().replace(/:/g, "");
      if (this._found.has(normAddr)) continue;
      // Reserve the slot immediately to prevent concurrent _poll() calls from
      // both processing the same address before either stores the device.
      this._found.set(normAddr, null);
      try {
        const device = await this._adapter.getDevice(addr);
        const name = (await Promise.resolve(device.getName()).catch(() => "")) || "";
        const manufacturerIds = name
          ? []
          : Object.keys((await Promise.resolve(device.getManufacturerData()).catch(() => null)) || {});
        if (!this._scanning) break;
        const isBluetti = isBluettiDevice(name, manufacturerIds);
        if (!isBluetti && !this._includeAll) {
          this._found.delete(normAddr);
          continue;
        }
        this._found.set(normAddr, { address: addr, name, device, isBluetti });
        this._log(`Discovered ${isBluetti ? "Bluetti" : "BLE"} device: ${name || "(unnamed)"} [${addr}]`);
        this.emit("discovered", { address: addr, name, device, isBluetti });
      } catch {
        this._found.delete(normAddr); // allow retry on transient D-Bus error
      }
    }
  }

  stopScan() {
    if (!this._scanning) return;
    clearTimeout(this._scanTimer);
    clearInterval(this._pollTimer);
    this._scanning = false;
    // Decrement BlueZ discovery reference count — other plugins' sessions keep scanning.
    if (this._adapter) this._adapter.stopDiscovery().catch(() => {});
    const found = [...this._found.values()].filter((v) => v !== null);
    this._log(`Scan complete. Found ${found.length} device(s).`);
    this.emit(
      "scanComplete",
      found.map(({ address, name, isBluetti }) => ({ address, name, isBluetti })),
    );
  }

  stopAll() {
    this._stopped = true;
    this._cancelRetryWait();
    this.stopScan();
    if (this._destroy) {
      try {
        this._destroy();
      } catch {}
      this._destroy = null;
      this._adapter = null;
      this._bluetooth = null;
    }
  }
}

module.exports = Scanner;
module.exports.isBluettiDevice = isBluettiDevice;
