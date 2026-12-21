"use strict";

const { decodeValue } = require("./register-loader");

// SignalK requires specific SI units. These conversions handle the most common
// cases found in Bluetti register maps. The YAML field's `unit` key drives the choice.
const UNIT_CONVERSIONS = {
  // temperature: Bluetti reports in °C or 0.1°C (handled by scale), SignalK wants K
  c: (v) => v + 273.15,
  "°c": (v) => v + 273.15,
  degc: (v) => v + 273.15,

  // energy: Bluetti reports Wh, SignalK wants J
  wh: (v) => v * 3600,
  kwh: (v) => v * 3600000,

  // state of charge: Bluetti is 0–100, SignalK wants 0.0–1.0
  "%": (v) => v / 100,
  pct: (v) => v / 100,
  soc: (v) => v / 100,

  // time: Bluetti reports minutes (e.g. time_remaining_minutes), SignalK wants s
  min: (v) => v * 60,
  h: (v) => v * 3600,

  // everything else (V, A, W, Hz, s) is already SI — pass through
};

function convertUnits(value, unit) {
  if (unit === null || unit === undefined || typeof value !== "number") return value;
  const key = unit.toLowerCase().trim();
  const fn = UNIT_CONVERSIONS[key];
  return fn ? fn(value) : value;
}

// Rounds a converted value back to the precision implied by its register's
// declared `scale` (e.g. scale: 0.1 -> 1 decimal place), to clean up
// floating-point noise from the raw*scale multiplication (e.g. 229.79999999999998).
function roundToScale(value, decimals) {
  if (!decimals || typeof value !== "number") return value;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// Canonical field_name → SignalK path for the register names Bluetti's own
// documentation and the bundled register maps use. A field's `path` key is an
// override on top of this — only needed for a register the code doesn't know
// about — so bundled/well-known register maps can leave it out and just list
// field_name + register info.
//
// ac_input_power, ac_input_voltage, and dc_output_power are intentionally
// absent here — they don't have a direct standard path of their own, they're
// only ever consumed as inputs to the derived charger/battery current in
// buildDelta() below.
const STANDARD_FIELD_PATHS = {
  // Battery
  battery_soc: "electrical.batteries.{name}.capacity.stateOfCharge",
  battery_percent: "electrical.batteries.{name}.capacity.stateOfCharge",
  battery_voltage: "electrical.batteries.{name}.voltage",
  battery_current: "electrical.batteries.{name}.current",
  battery_power: "electrical.batteries.{name}.power",
  battery_temperature: "electrical.batteries.{name}.temperature",
  battery_chemistry: "electrical.batteries.{name}.chemistry",
  battery_manufacturer_name: "electrical.batteries.{name}.manufacturer.name",
  battery_manufacturer_model: "electrical.batteries.{name}.manufacturer.model",
  // Energy, in J. SignalK's capacity.nominal/remaining are a charge in C
  // (signalk-server#3324, server 2.38.0), so those are derived in buildDelta()
  // from this and a nominal_voltage constant, where the register map has one.
  total_capacity: "electrical.batteries.{name}.capacity.nominalEnergy",
  time_remaining_minutes: "electrical.batteries.{name}.capacity.timeRemaining",
  internal_temperature: "electrical.batteries.{name}.controllerTemperature",

  // Solar / DC input
  dc_input_power: "electrical.solar.{name}.panelPower",
  dc_input_voltage: "electrical.solar.{name}.panelVoltage",
  dc_input_current: "electrical.solar.{name}.panelCurrent",

  // AC output (inverter)
  ac_output_power: "electrical.inverters.{name}.ac.realPower",
  // lineNeutralVoltage, not the non-existent "ac.voltage" — SignalK's own
  // electrical schema only defines lineNeutralVoltage/lineLineVoltage under
  // inverters/ac (both with units: V); a made-up path has no unit metadata,
  // so clients display the raw number with nothing after it.
  ac_output_voltage: "electrical.inverters.{name}.ac.lineNeutralVoltage",
  ac_output_current: "electrical.inverters.{name}.ac.current",
  ac_output_frequency: "electrical.inverters.{name}.ac.frequency",

  // AC input (charger) — current/frequency map directly when a device has real
  // registers for them; if not, current is derived (see buildDelta below).
  ac_input_current: "electrical.chargers.{name}.current",
  ac_input_frequency: "electrical.chargers.{name}.frequency",
  grid_frequency: "electrical.chargers.{name}.frequency", // alias used by 3-phase/home-backup models

  // Lifetime energy generation counter (some models only)
  power_generation: "electrical.solar.{name}.energyGeneratedTotal",

  // Second PV string (dual-MPPT models) — the primary string uses dc_input_* above
  pv_s2_power: "electrical.solar.{name}.pv2.panelPower",
  pv_s2_voltage: "electrical.solar.{name}.pv2.panelVoltage",
  pv_s2_current: "electrical.solar.{name}.pv2.panelCurrent",

  // Per-phase grid (mains) input — split-phase/3-phase home-backup models
  grid_p1_power: "electrical.chargers.{name}.L1.power",
  grid_p1_voltage: "electrical.chargers.{name}.L1.voltage",
  grid_p1_current: "electrical.chargers.{name}.L1.current",
  grid_p2_power: "electrical.chargers.{name}.L2.power",
  grid_p2_voltage: "electrical.chargers.{name}.L2.voltage",
  grid_p2_current: "electrical.chargers.{name}.L2.current",
  grid_p3_power: "electrical.chargers.{name}.L3.power",
  grid_p3_voltage: "electrical.chargers.{name}.L3.voltage",
  grid_p3_current: "electrical.chargers.{name}.L3.current",

  // Per-phase AC output — split-phase/3-phase home-backup models
  ac_p1_power: "electrical.inverters.{name}.ac.L1.realPower",
  ac_p1_voltage: "electrical.inverters.{name}.ac.L1.voltage",
  ac_p1_current: "electrical.inverters.{name}.ac.L1.current",
  ac_p2_power: "electrical.inverters.{name}.ac.L2.realPower",
  ac_p2_voltage: "electrical.inverters.{name}.ac.L2.voltage",
  ac_p2_current: "electrical.inverters.{name}.ac.L2.current",
  ac_p3_power: "electrical.inverters.{name}.ac.L3.realPower",
  ac_p3_voltage: "electrical.inverters.{name}.ac.L3.voltage",
  ac_p3_current: "electrical.inverters.{name}.ac.L3.current",

  // Smart meter (external CT clamp on the home panel) — home-backup models only
  sm_p1_power: "electrical.inverters.{name}.smartMeter.L1.power",
  sm_p1_voltage: "electrical.inverters.{name}.smartMeter.L1.voltage",
  sm_p1_current: "electrical.inverters.{name}.smartMeter.L1.current",
  sm_p2_power: "electrical.inverters.{name}.smartMeter.L2.power",
  sm_p2_voltage: "electrical.inverters.{name}.smartMeter.L2.voltage",
  sm_p2_current: "electrical.inverters.{name}.smartMeter.L2.current",
  sm_p3_power: "electrical.inverters.{name}.smartMeter.L3.power",
  sm_p3_voltage: "electrical.inverters.{name}.smartMeter.L3.voltage",
  sm_p3_current: "electrical.inverters.{name}.smartMeter.L3.current",
};

// Unit metadata for the paths above that aren't in SignalK's electrical
// schema — without it they reach clients unitless, so displays and unit
// conversion don't work. Spec paths already carry metadata from the server.
// Sent once per device at connect as a `meta` delta (see buildMetaDelta),
// which every server version supports, rather than app.setDefaultMetadata
// (v2.30+ only).
const PHASES = ["L1", "L2", "L3"];
const NON_SPEC_PATH_METADATA = {
  "electrical.batteries.{name}.capacity.nominalEnergy": { units: "J", description: "Nominal battery energy capacity" },
  "electrical.batteries.{name}.capacity.remainingEnergy": {
    units: "J",
    description: "Remaining battery energy (nominal energy x state of charge)",
  },
  "electrical.solar.{name}.energyGeneratedTotal": { units: "J", description: "Lifetime energy generated" },
  "electrical.batteries.{name}.controllerTemperature": { units: "K", description: "Internal controller temperature" },
  "electrical.solar.{name}.pv2.panelPower": { units: "W", description: "Second PV string power" },
  "electrical.solar.{name}.pv2.panelVoltage": { units: "V", description: "Second PV string voltage" },
  "electrical.solar.{name}.pv2.panelCurrent": { units: "A", description: "Second PV string current" },
  ...Object.fromEntries(
    PHASES.flatMap((p) => [
      [`electrical.chargers.{name}.${p}.power`, { units: "W", description: `Grid input ${p} power` }],
      [`electrical.chargers.{name}.${p}.voltage`, { units: "V", description: `Grid input ${p} voltage` }],
      [`electrical.chargers.{name}.${p}.current`, { units: "A", description: `Grid input ${p} current` }],
      [`electrical.inverters.{name}.ac.${p}.realPower`, { units: "W", description: `AC output ${p} real power` }],
      [`electrical.inverters.{name}.ac.${p}.voltage`, { units: "V", description: `AC output ${p} voltage` }],
      [`electrical.inverters.{name}.ac.${p}.current`, { units: "A", description: `AC output ${p} current` }],
      [`electrical.inverters.{name}.smartMeter.${p}.power`, { units: "W", description: `Smart meter ${p} power` }],
      [`electrical.inverters.{name}.smartMeter.${p}.voltage`, { units: "V", description: `Smart meter ${p} voltage` }],
      [`electrical.inverters.{name}.smartMeter.${p}.current`, { units: "A", description: `Smart meter ${p} current` }],
    ]),
  ),
};

// Fields that feed a derived computation in buildDelta() rather than being
// published under their own path directly.
const DERIVED_SOURCE_FIELDS = new Set([
  "ac_input_power",
  "ac_input_voltage",
  "dc_output_power",
  "dc_output_voltage",
  "nominal_voltage",
]);

const SOC_FIELDS = ["battery_soc", "battery_percent"];

// Build a SignalK path for a field: explicit `path` override first, then the
// standard field_name registry above, then a best-effort keyword guess.
function resolvePath(field, deviceName) {
  if (field.signalkPath) {
    return field.signalkPath.replace(/\{name\}/gi, deviceName);
  }
  const standard = STANDARD_FIELD_PATHS[field.fieldName.toLowerCase()];
  if (standard) return standard.replace(/\{name\}/g, deviceName);
  return autoPath(field.fieldName, deviceName);
}

// Best-effort automatic path generation for common Bluetti field names.
// Only reached for fields not in STANDARD_FIELD_PATHS above — i.e. a custom
// register map using field names the code doesn't recognise and no explicit override.
function autoPath(fieldName, name) {
  const f = fieldName.toLowerCase();
  if (f.includes("battery") || f.includes("batt") || f.includes("soc")) {
    if (f.includes("voltage") || f.includes("volt")) return `electrical.batteries.${name}.voltage`;
    if (f.includes("current") || f.includes("curr")) return `electrical.batteries.${name}.current`;
    if (f.includes("percent") || f.includes("soc") || f.includes("capacity"))
      return `electrical.batteries.${name}.capacity.stateOfCharge`;
    if (f.includes("temp")) return `electrical.batteries.${name}.temperature`;
    if (f.includes("power")) return `electrical.batteries.${name}.power`;
    if (f.includes("remain")) return `electrical.batteries.${name}.capacity.remaining`;
    return `electrical.batteries.${name}.${fieldName}`;
  }
  if (f.includes("dc_input") || f.includes("solar") || f.includes("pv")) {
    if (f.includes("power")) return `electrical.solar.${name}.panelPower`;
    if (f.includes("voltage")) return `electrical.solar.${name}.panelVoltage`;
    if (f.includes("current")) return `electrical.solar.${name}.panelCurrent`;
    return `electrical.solar.${name}.${fieldName}`;
  }
  if (f.includes("ac_output") || f.includes("inverter") || f.includes("ac_out")) {
    if (f.includes("power")) return `electrical.inverters.${name}.ac.realPower`;
    if (f.includes("voltage")) return `electrical.inverters.${name}.ac.lineNeutralVoltage`;
    if (f.includes("current")) return `electrical.inverters.${name}.ac.current`;
    if (f.includes("freq")) return `electrical.inverters.${name}.ac.frequency`;
    return `electrical.inverters.${name}.ac.${fieldName}`;
  }
  if (f.includes("ac_input") || f.includes("mains") || f.includes("grid") || f.includes("charger")) {
    if (f.includes("power")) return `electrical.chargers.${name}.power`;
    if (f.includes("voltage")) return `electrical.chargers.${name}.voltage`;
    if (f.includes("current")) return `electrical.chargers.${name}.current`;
    return `electrical.chargers.${name}.${fieldName}`;
  }
  // Catch-all
  return `electrical.${name}.${fieldName}`;
}

// Given a Map of register→uint16 values and the full field list,
// produce a SignalK delta values array ready for app.handleMessage().
//
// opts.cache: a Map the caller keeps alive for the lifetime of the device,
// used to remember the last-known value of every field across polls. This is
// needed because a single call here only ever sees one batch's worth of
// registers (see groupRegisters in protocol.js) — e.g. ac_input_power and
// ac_input_voltage typically land in different batches, so deriving current
// from their ratio requires remembering whichever arrived most recently.
function buildDelta(registers, fields, deviceName, source, opts = {}) {
  const { cache = new Map() } = opts;
  const values = [];
  const hasRawAcInputCurrent = fields.some((f) => f.fieldName.toLowerCase() === "ac_input_current");

  for (const field of fields) {
    const raw = decodeValue(field, registers);
    if (raw === null) continue;

    const converted = roundToScale(convertUnits(raw, field.unit), field.decimals);
    const key = field.fieldName.toLowerCase();
    cache.set(key, converted);

    if (!field.signalkPath && DERIVED_SOURCE_FIELDS.has(key)) continue; // published below instead

    values.push({ path: resolvePath(field, deviceName), value: converted });
  }

  // AC mains charger: Bluetti reports power+voltage on this input, not
  // current — SignalK's electrical.chargers.<id> wants voltage/current, so
  // derive it (unless the device has a real current register — see above).
  if (cache.has("ac_input_voltage")) {
    values.push({ path: `electrical.chargers.${deviceName}.voltage`, value: cache.get("ac_input_voltage") });
  }
  if (!hasRawAcInputCurrent && cache.has("ac_input_power") && cache.has("ac_input_voltage")) {
    const voltage = cache.get("ac_input_voltage");
    const power = cache.get("ac_input_power");
    values.push({ path: `electrical.chargers.${deviceName}.current`, value: voltage ? power / voltage : 0 });
  }

  // DC output port (e.g. a 12V accessory socket): Bluetti reports power only,
  // at a fixed nominal voltage that isn't itself a register — the register map
  // supplies it as a constant (dc_output_voltage), and current is derived from that.
  if (cache.has("dc_output_power") && cache.has("dc_output_voltage")) {
    const power = cache.get("dc_output_power");
    const voltage = cache.get("dc_output_voltage");
    values.push({ path: `electrical.batteries.${deviceName}.voltage`, value: voltage });
    values.push({ path: `electrical.batteries.${deviceName}.current`, value: voltage ? power / voltage : 0 });
  }

  // Remaining capacity = nominal capacity × state of charge. Bluetti's own
  // "remaining capacity" register drifts with cell aging and isn't available
  // on every model; deriving it from a fixed nominal spec (see devices/*.yaml)
  // plus the reported SoC is simpler and consistent across models.
  //
  // total_capacity is energy (J, published as capacity.nominalEnergy). SignalK
  // defines capacity.nominal/remaining as a charge in coulombs, so those are
  // only published where the register map gives the battery's nominal_voltage
  // (C = J / V); without one, energy is all that's published.
  const socField = SOC_FIELDS.find((f) => cache.has(f));
  const soc = socField ? cache.get(socField) : null;
  if (cache.has("total_capacity")) {
    const energy = cache.get("total_capacity");
    const voltage = cache.has("nominal_voltage") ? cache.get("nominal_voltage") : null;
    const charge = voltage ? energy / voltage : null;
    if (charge !== null) {
      values.push({ path: `electrical.batteries.${deviceName}.capacity.nominal`, value: charge });
    }
    if (soc !== null) {
      values.push({ path: `electrical.batteries.${deviceName}.capacity.remainingEnergy`, value: energy * soc });
      if (charge !== null) {
        values.push({ path: `electrical.batteries.${deviceName}.capacity.remaining`, value: charge * soc });
      }
    }
  }

  if (values.length === 0) return null;

  return {
    updates: [
      {
        source: { label: source },
        timestamp: new Date().toISOString(),
        values,
      },
    ],
  };
}

// A `meta` delta giving units for every non-spec path this device's fields
// publish (see NON_SPEC_PATH_METADATA), or null if it publishes none.
// Matched on the resolved path, so a YAML `path` override that lands on one
// of these paths gets its metadata too.
function buildMetaDelta(fields, deviceName, source) {
  const metaByPath = new Map(
    Object.entries(NON_SPEC_PATH_METADATA).map(([tpl, meta]) => [tpl.replace(/\{name\}/g, deviceName), meta]),
  );
  const published = fields
    .filter((field) => field.signalkPath || !DERIVED_SOURCE_FIELDS.has(field.fieldName.toLowerCase())) // not published directly
    .map((field) => resolvePath(field, deviceName));
  const names = new Set(fields.map((field) => field.fieldName.toLowerCase()));
  if (names.has("total_capacity") && SOC_FIELDS.some((f) => names.has(f))) {
    published.push(`electrical.batteries.${deviceName}.capacity.remainingEnergy`); // derived in buildDelta()
  }
  const meta = [];
  const seen = new Set();
  for (const path of published) {
    if (seen.has(path) || !metaByPath.has(path)) continue;
    seen.add(path);
    meta.push({ path, value: { ...metaByPath.get(path) } });
  }
  if (meta.length === 0) return null;
  return {
    updates: [
      {
        source: { label: source },
        timestamp: new Date().toISOString(),
        meta,
      },
    ],
  };
}

module.exports = { buildDelta, buildMetaDelta, resolvePath, convertUnits, roundToScale };
