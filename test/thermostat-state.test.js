"use strict";
const assert = require("assert").strict;
const { ThermostatState } = require("../.homeybuild/lib/thermostat-state");
const tests = [];
const test = (name, fn) => tests.push({ name, fn });
const snapshot = (changes = {}) => ({ temperatureSet: 24, powerOn: true, selectedProgram: "Manual", ...changes });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(send) {
  let now = 0;
  const requests = [], values = {}, publications = [];
  const state = new ThermostatState(7, async request => {
    requests.push(request);
    return send ? send(request) : true;
  }, async (key, value) => { values[key] = value; publications.push([key, value]); }, () => now);
  return { state, requests, values, publications, advance: ms => { now += ms; }, poll: data => state.poll(async () => data, async () => {}) };
}
test("temperature change sends no power or program, even after stale off status", async () => {
  const f = fixture();
  await f.poll(snapshot({ powerOn: false, selectedProgram: "Week" }));
  await f.state.setTemperature(16);
  assert.deepEqual(f.requests, [{ id: 7, temperatureSet: 16 }]);
  assert.equal(f.values.onoff, false);
});
test("power false and program writes are isolated", async () => {
  const f = fixture();
  await f.state.setPower(false);
  await f.state.setProgram("Timer");
  assert.deepEqual(f.requests, [{ id: 7, powerOn: false }, { id: 7, selectedProgram: "Timer" }]);
  await assert.rejects(f.state.setProgram("Remote"));
  assert.equal(f.requests.length, 2);
});
test("no optimistic publication; rejected API response rejects command and queue recovers", async () => {
  const gate = deferred(); let calls = 0;
  const f = fixture(() => ++calls === 1 ? gate.promise : true);
  const command = f.state.setTemperature(16);
  await Promise.resolve();
  assert.deepEqual(f.publications, []);
  gate.resolve(false);
  await assert.rejects(command, /rejected/);
  assert.deepEqual(f.publications, []);
  await f.state.setTemperature(24);
  assert.equal(f.values.target_temperature, 24);
});
test("network errors reach caller without publishing", async () => {
  const f = fixture(async () => { throw new Error("network error"); });
  await assert.rejects(f.state.setPower(true), /network error/);
  assert.deepEqual(f.publications, []);
});
test("stale cloud reads cannot immediately undo a successful power or temperature write", async () => {
  const f = fixture();
  await f.state.setPower(true);
  await f.state.setTemperature(16);
  await f.poll(snapshot({ powerOn: false, temperatureSet: 24, selectedProgram: "Week" }));
  assert.equal(f.values.onoff, true);
  assert.equal(f.values.target_temperature, 16);
  assert.equal(f.values.thermostat_program, "Week");
  await f.poll(snapshot({ temperatureSet: 16 }));
  await f.poll(snapshot({ powerOn: false, temperatureSet: 20 }));
  assert.equal(f.values.onoff, false);
  assert.equal(f.values.target_temperature, 20);
});
test("unacknowledged values expire and cloud state wins", async () => {
  const f = fixture();
  await f.state.setProgram("Timer");
  await f.poll(snapshot());
  assert.equal(f.values.thermostat_program, "Timer");
  f.advance(120000);
  await f.poll(snapshot());
  assert.equal(f.values.thermostat_program, "Manual");
});
test("overlapping polls coalesce and cannot race a queued write", async () => {
  const f = fixture(); const gate = deferred(); let reads = 0;
  const read = () => { reads++; return gate.promise; };
  const poll = f.state.poll(read, async () => {});
  const second = f.state.poll(read, async () => {});
  const write = f.state.setTemperature(16);
  await Promise.resolve();
  assert.equal(reads, 1);
  assert.deepEqual(f.requests, []);
  gate.resolve(snapshot());
  await Promise.all([poll, second, write]);
  assert.equal(f.values.target_temperature, 16);
});
test("concurrent commands execute in order and newest expected value wins", async () => {
  const f = fixture();
  await Promise.all([f.state.setTemperature(16), f.state.setTemperature(24)]);
  await f.poll(snapshot({ temperatureSet: 16 }));
  assert.equal(f.values.target_temperature, 24);
  assert.deepEqual(f.requests, [{ id: 7, temperatureSet: 16 }, { id: 7, temperatureSet: 24 }]);
});
(async () => {
  for (const { name, fn } of tests) { await fn(); console.log(`PASS ${name}`); }
  console.log(`${tests.length} tests passed`);
})().catch(error => { console.error(error); process.exitCode = 1; });
