"use strict";

const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { buildDelta, buildMetaDelta, resolvePath, convertUnits, roundToScale } = require("../lib/path-mapper");

describe("convertUnits", () => {
  test("converts Celsius to Kelvin", () => {
    assert.equal(convertUnits(0, "C"), 273.15);
    assert.equal(convertUnits(0, "°C"), 273.15);
    assert.equal(convertUnits(0, "degC"), 273.15);
  });

  test("converts Wh to Joules", () => {
    assert.equal(convertUnits(1, "Wh"), 3600);
    assert.equal(convertUnits(1, "kWh"), 3600000);
  });

  test("converts percent-family units to a 0-1 ratio", () => {
    assert.equal(convertUnits(50, "%"), 0.5);
    assert.equal(convertUnits(50, "pct"), 0.5);
    assert.equal(convertUnits(50, "soc"), 0.5);
  });

  test("converts minutes and hours to seconds", () => {
    assert.equal(convertUnits(90, "min"), 5400);
    assert.equal(convertUnits(2, "h"), 7200);
  });

  test("passes through units with no registered conversion", () => {
    assert.equal(convertUnits(42, "V"), 42);
    assert.equal(convertUnits(42, "A"), 42);
    assert.equal(convertUnits(42, ""), 42);
  });

  test("passes through when unit is null or undefined", () => {
    assert.equal(convertUnits(42, null), 42);
    assert.equal(convertUnits(42, undefined), 42);
  });

  test("passes through non-numeric values unchanged, even with a convertible unit", () => {
    assert.equal(convertUnits("LiFePO4", "%"), "LiFePO4");
  });

  test("cleans up floating-point noise from a register's scale multiplication", () => {
    // 2298 * 0.1 === 229.79999999999998 in IEEE 754 double math.
    assert.equal(roundToScale(2298 * 0.1, 1), 229.8);
  });

  test("is case-insensitive and trims whitespace on the unit", () => {
    assert.equal(convertUnits(0, " c "), 273.15);
  });
});

describe("resolvePath", () => {
  test("uses an explicit path override, substituting {name}", () => {
    const field = { fieldName: "whatever", signalkPath: "electrical.custom.{name}.thing" };
    assert.equal(resolvePath(field, "house"), "electrical.custom.house.thing");
  });

  test("override substitution is case-insensitive on the placeholder", () => {
    const field = { fieldName: "whatever", signalkPath: "electrical.custom.{NAME}.thing" };
    assert.equal(resolvePath(field, "house"), "electrical.custom.house.thing");
  });

  test("falls back to the standard field registry when no override is set", () => {
    const field = { fieldName: "battery_soc", signalkPath: "" };
    assert.equal(resolvePath(field, "house"), "electrical.batteries.house.capacity.stateOfCharge");
  });

  test("standard registry lookup is case-insensitive on field_name", () => {
    const field = { fieldName: "BATTERY_SOC", signalkPath: "" };
    assert.equal(resolvePath(field, "house"), "electrical.batteries.house.capacity.stateOfCharge");
  });

  test("falls back to autoPath's keyword guess for an unrecognised field_name", () => {
    assert.equal(
      resolvePath({ fieldName: "battery_weird_temp", signalkPath: "" }, "house"),
      "electrical.batteries.house.temperature",
    );
    assert.equal(
      resolvePath({ fieldName: "solar_extra_voltage", signalkPath: "" }, "house"),
      "electrical.solar.house.panelVoltage",
    );
    assert.equal(
      resolvePath({ fieldName: "ac_output_extra_current", signalkPath: "" }, "house"),
      "electrical.inverters.house.ac.current",
    );
    assert.equal(
      resolvePath({ fieldName: "charger_extra_voltage", signalkPath: "" }, "house"),
      "electrical.chargers.house.voltage",
    );
    assert.equal(
      resolvePath({ fieldName: "totally_unknown_thing", signalkPath: "" }, "house"),
      "electrical.house.totally_unknown_thing",
    );
  });
});

describe("buildDelta", () => {
  function field(fieldName, register, opts = {}) {
    return {
      fieldName,
      register,
      count: 1,
      dataType: "uint16",
      scale: 1,
      offset: 0,
      unit: "",
      signalkPath: "",
      ...opts,
    };
  }

  test("returns null when nothing decodes", () => {
    const fields = [field("battery_soc", 100)];
    assert.equal(buildDelta(new Map(), fields, "house", "src"), null);
  });

  test("publishes a directly-mapped field with unit conversion", () => {
    const fields = [field("battery_soc", 100, { unit: "%" })];
    const delta = buildDelta(new Map([[100, 80]]), fields, "house", "src");
    assert.equal(delta.updates.length, 1);
    assert.equal(delta.updates[0].source.label, "src");
    assert.deepEqual(delta.updates[0].values, [
      { path: "electrical.batteries.house.capacity.stateOfCharge", value: 0.8 },
    ]);
    assert.ok(delta.updates[0].timestamp);
  });

  test("respects an explicit signalk_path override", () => {
    const fields = [field("battery_soc", 100, { unit: "%", signalkPath: "electrical.custom.{name}.soc" })];
    const delta = buildDelta(new Map([[100, 80]]), fields, "house", "src");
    assert.deepEqual(delta.updates[0].values, [{ path: "electrical.custom.house.soc", value: 0.8 }]);
  });

  describe("derived AC charger current/voltage", () => {
    test("derives voltage and current from power+voltage across separate batch calls", () => {
      const fields = [
        field("ac_input_power", 114, { unit: "W" }),
        field("ac_input_voltage", 115, { unit: "V", scale: 0.1 }),
      ];
      const cache = new Map();

      // Batch 1: only power arrives
      let delta = buildDelta(new Map([[114, 300]]), fields, "house", "src", { cache });
      assert.equal(delta, null); // nothing publishable yet — voltage unknown

      // Batch 2: voltage arrives
      delta = buildDelta(new Map([[115, 2300]]), fields, "house", "src", { cache });
      const values = Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
      assert.equal(values["electrical.chargers.house.voltage"], 230);
      assert.equal(values["electrical.chargers.house.current"], 300 / 230);
      // power itself is not published under its own path
      assert.equal(Object.keys(values).length, 2);
    });

    test("does not derive current when a real ac_input_current register exists (avoids duplicate)", () => {
      const fields = [
        field("ac_input_power", 114, { unit: "W" }),
        field("ac_input_voltage", 115, { unit: "V" }),
        field("ac_input_current", 116, { unit: "A" }),
      ];
      const regs = new Map([
        [114, 300],
        [115, 230],
        [116, 13],
      ]);
      const delta = buildDelta(regs, fields, "house", "src", { cache: new Map() });
      const values = Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
      assert.equal(values["electrical.chargers.house.current"], 13); // from the real register, not 300/230
      assert.equal(values["electrical.chargers.house.voltage"], 230);
    });

    test("an explicit override on a derived-source field publishes it directly instead of suppressing it", () => {
      const fields = [field("ac_input_power", 114, { unit: "W", signalkPath: "electrical.custom.{name}.rawPower" })];
      const delta = buildDelta(new Map([[114, 300]]), fields, "house", "src", { cache: new Map() });
      assert.deepEqual(delta.updates[0].values, [{ path: "electrical.custom.house.rawPower", value: 300 }]);
    });
  });

  describe("derived DC output battery current/voltage", () => {
    test("requires both dc_output_power and dc_output_voltage before publishing", () => {
      const fields = [field("dc_output_power", 140, { unit: "W" }), field("dc_output_voltage", 141, { unit: "V" })];
      const cache = new Map();

      let delta = buildDelta(new Map([[140, 120]]), fields, "house", "src", { cache });
      assert.equal(delta, null);

      delta = buildDelta(new Map([[141, 12]]), fields, "house", "src", { cache });
      const values = Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
      assert.equal(values["electrical.batteries.house.voltage"], 12);
      assert.equal(values["electrical.batteries.house.current"], 10);
    });
  });

  describe("derived capacity", () => {
    const capacity = (wh) =>
      field("total_capacity", null, { unit: "Wh", dataType: "const", count: 0, constantValue: wh });
    const voltage = (v) => field("nominal_voltage", null, { unit: "V", dataType: "const", count: 0, constantValue: v });

    test("publishes energy on nominalEnergy/remainingEnergy and charge on nominal/remaining with a nominal_voltage", () => {
      const fields = [capacity(2000), voltage(50), field("battery_soc", 100, { unit: "%" })];
      const delta = buildDelta(new Map([[100, 80]]), fields, "house", "src", { cache: new Map() });
      const values = Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
      assert.equal(values["electrical.batteries.house.capacity.nominalEnergy"], 2000 * 3600);
      assert.equal(values["electrical.batteries.house.capacity.remainingEnergy"], 2000 * 3600 * 0.8);
      assert.equal(values["electrical.batteries.house.capacity.nominal"], (2000 * 3600) / 50); // 40 Ah in C
      assert.equal(values["electrical.batteries.house.capacity.remaining"], ((2000 * 3600) / 50) * 0.8);
    });

    test("does not publish nominal_voltage under a path of its own", () => {
      const fields = [capacity(2000), voltage(50)];
      const delta = buildDelta(new Map(), fields, "house", "src", { cache: new Map() });
      const values = delta.updates[0].values;
      assert.ok(!values.some((v) => v.value === 50), JSON.stringify(values));
    });

    test("publishes energy only, never joules on the coulomb paths, without a nominal_voltage", () => {
      const fields = [capacity(1024), field("battery_percent", 100, { unit: "%" })];
      const delta = buildDelta(new Map([[100, 90]]), fields, "house", "src", { cache: new Map() });
      const values = Object.fromEntries(delta.updates[0].values.map((v) => [v.path, v.value]));
      assert.equal(values["electrical.batteries.house.capacity.nominalEnergy"], 1024 * 3600);
      assert.equal(values["electrical.batteries.house.capacity.remainingEnergy"], 1024 * 3600 * 0.9);
      assert.ok(!("electrical.batteries.house.capacity.nominal" in values));
      assert.ok(!("electrical.batteries.house.capacity.remaining" in values));
    });

    test("publishes no remaining capacity until state of charge is known", () => {
      const delta = buildDelta(new Map(), [capacity(2000), voltage(50)], "house", "src", { cache: new Map() });
      const paths = delta.updates[0].values.map((v) => v.path);
      assert.ok(paths.includes("electrical.batteries.house.capacity.nominal"));
      assert.ok(!paths.includes("electrical.batteries.house.capacity.remaining"));
      assert.ok(!paths.includes("electrical.batteries.house.capacity.remainingEnergy"));
    });
  });
});

describe("buildMetaDelta", () => {
  function field(fieldName, opts = {}) {
    return {
      fieldName,
      register: 1,
      count: 1,
      dataType: "uint16",
      scale: 1,
      offset: 0,
      unit: "",
      signalkPath: "",
      ...opts,
    };
  }

  test("returns null when every published path is in the SignalK spec", () => {
    const fields = [field("battery_soc"), field("battery_voltage"), field("dc_input_power")];
    assert.equal(buildMetaDelta(fields, "house", "src"), null);
  });

  test("gives units for non-spec paths, substituting the device name", () => {
    const fields = [
      field("battery_voltage"),
      field("internal_temperature"),
      field("power_generation"),
      field("pv_s2_voltage"),
      field("grid_p2_current"),
      field("ac_p3_power"),
      field("sm_p1_power"),
      field("total_capacity"),
      field("battery_soc"),
    ];
    const delta = buildMetaDelta(fields, "house", "src");
    assert.equal(delta.updates[0].source.label, "src");
    assert.ok(delta.updates[0].timestamp);
    assert.equal(delta.updates[0].values, undefined);
    const units = Object.fromEntries(delta.updates[0].meta.map((m) => [m.path, m.value.units]));
    assert.deepEqual(units, {
      "electrical.batteries.house.controllerTemperature": "K",
      "electrical.solar.house.energyGeneratedTotal": "J",
      "electrical.solar.house.pv2.panelVoltage": "V",
      "electrical.chargers.house.L2.current": "A",
      "electrical.inverters.house.ac.L3.realPower": "W",
      "electrical.inverters.house.smartMeter.L1.power": "W",
      "electrical.batteries.house.capacity.nominalEnergy": "J",
      "electrical.batteries.house.capacity.remainingEnergy": "J",
    });
    for (const m of delta.updates[0].meta) assert.ok(m.value.description);
  });

  test("matches a YAML path override that resolves to a non-spec path, once per path", () => {
    const fields = [
      field("my_pv2_watts", { signalkPath: "electrical.solar.{name}.pv2.panelPower" }),
      field("pv_s2_power"),
    ];
    const delta = buildMetaDelta(fields, "house", "src");
    assert.deepEqual(delta.updates[0].meta, [
      { path: "electrical.solar.house.pv2.panelPower", value: { units: "W", description: "Second PV string power" } },
    ]);
  });

  test("covers every non-spec path a bundled device configuration publishes", () => {
    const fs = require("fs");
    const path = require("path");
    const { loadRegisters } = require("../lib/register-loader");
    const dir = path.join(__dirname, "..", "devices");
    const nonSpec = /\.(pv2|L[123]|smartMeter)\.|energyGeneratedTotal|controllerTemperature|Energy$/;
    for (const file of fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f))) {
      const fields = loadRegisters(path.join(dir, file));
      const published = fields.map((f) => resolvePath(f, "x")).filter((p) => nonSpec.test(p));
      const delta = buildMetaDelta(fields, "x", "src");
      const withMeta = new Set(delta ? delta.updates[0].meta.map((m) => m.path) : []);
      for (const p of published) assert.ok(withMeta.has(p), `${file}: ${p} has no unit metadata`);
    }
  });
});
