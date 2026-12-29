"use strict";

// Runs the plugin inside a real SignalK server, which SignalK's shared plugin CI has already started with the packed
// plugin installed (enable-signalk-integration in .github/workflows/signalk-ci.yml). Not in test/, so `npm test`
// doesn't pick it up. To run it by hand: SIGNALK_URL=http://localhost:3000 npm run test:integration, against a
// development server with security off, as it changes the plugin's settings.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: sleep } = require("node:timers/promises");

const SERVER = process.env.SIGNALK_URL || "http://localhost:3000";
const PLUGIN_ID = "signalk-bluetti-plugin";
const BLE_CONSUMERS = `${SERVER}/signalk/v2/api/vessels/self/ble/consumers`;
const BLE_GATEWAY = `${SERVER}/signalk/v2/api/ble/gateway/advertisements`;

// Not a real unit: a locally administered address
const DEVICE = { mac: "02:00:00:00:00:01", name: "AC200M0000000001", rssi: -60, connectable: true };

async function post(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.ok(res.ok, `POST ${url} gave ${res.status}: ${await res.text()}`);
}

// The shared CI enables a plugin under an ID made from its package name, which isn't this plugin's ID, so it's loaded
// but never started until this does it
const configure = (enabled) => post(`${SERVER}/skServer/plugins/${PLUGIN_ID}/config`, { enabled, configuration: {} });

// From the event stream the admin UI uses, since servers of 2.28.0's age leave it blank in the list of plugins
let events;
let status = "";

function watchStatus() {
  const { promise, resolve, reject } = Promise.withResolvers();
  events = new WebSocket(`${SERVER.replace(/^http/, "ws")}/signalk/v1/stream?serverevents=all&subscribe=none`);
  events.addEventListener("open", resolve);
  events.addEventListener("error", () => reject(new Error("Can't open the server's event stream")));
  events.addEventListener("message", ({ data }) => {
    const { type, data: statuses } = JSON.parse(data);
    if (type !== "PROVIDERSTATUS") return;
    const ours = statuses.find((s) => s.id === PLUGIN_ID);
    if (ours) status = `${ours.type}: ${ours.message}`;
  });
  return promise;
}

async function waitForStatus(pattern, { seconds = 20, each = async () => {} } = {}) {
  for (let i = 0; i < seconds; i++) {
    await each();
    if (pattern.test(status)) return;
    await sleep(1000);
  }
  assert.fail(`Status never matched ${pattern}, last was "${status}"`);
}

let bleManager;

before(async () => {
  // Servers before 2.31.0 have no BLE Manager
  bleManager = (await fetch(BLE_CONSUMERS)).ok;
  const { server } = await (await fetch(`${SERVER}/signalk`)).json();
  console.log(`Server ${server.version}, BLE Manager: ${bleManager ? "yes" : "no, so direct BlueZ"}`);
  await watchStatus();
  await configure(true);
});

after(async () => {
  await configure(false);
  events.close();
});

test("starts, with no Bluetooth adapter, and keeps the server up", async () => {
  await waitForStatus(/No devices configured — scanning/);
  await sleep(3000);
  assert.doesNotMatch(status, /^error/);
  assert.ok((await fetch(`${SERVER}/signalk`)).ok, "server has gone");
});

test("finds a Bluetti through BLE Manager", async (t) => {
  if (!bleManager) return t.skip("this server has no BLE Manager");
  const consumers = JSON.stringify(await (await fetch(BLE_CONSUMERS)).json());
  assert.match(consumers, new RegExp(PLUGIN_ID), "plugin isn't listening to BLE Manager");
  // As a remote BLE gateway would report it
  await waitForStatus(new RegExp(`Discovered: ${DEVICE.name} \\[${DEVICE.mac}\\]`), {
    each: () => post(BLE_GATEWAY, { gateway_id: "integration-test", devices: [DEVICE] }),
  });
});
