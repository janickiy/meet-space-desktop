"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { statusNotifierRegistered, LinuxStatusNotifierMonitor } = require("../dist/platform/status-notifier");
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function bus(overrides = {}) {
  const calls = [];
  const query = async args => {
    calls.push(args);
    if (overrides.error) throw new Error("not on the session bus");
    if (args[0] === "get-property") {
      if (args.at(-1) === "IsStatusNotifierHostRegistered") return overrides.host ?? { type: "b", data: true };
      return overrides.items ?? { type: "as", data: [":1.88/StatusNotifierItem"] };
    }
    if (args[4] === "GetNameOwner") {
      const name = args.at(-1);
      if (name === "org.gnome.Shell") {
        if (overrides.gnomeOwner === null) throw new Error("no GNOME Shell on KDE");
        return { type: "s", data: [overrides.gnomeOwner ?? ":1.20"] };
      }
      if (name.startsWith("org.kde.StatusNotifierHost-")) {
        if (overrides.hostOwner === null) throw new Error("host vanished");
        return { type: "s", data: [overrides.hostOwner?.() ?? ":1.50"] };
      }
      return { type: "s", data: [overrides.owner?.() ?? ":1.20"] };
    }
    if (args[4] === "ListNames") return overrides.names ?? { type: "as", data: [overrides.hostNames ?? []] };
    if (args[4] === "GetConnectionUnixProcessID") return { type: "u", data: [overrides.pid ?? 321] };
    throw new Error("unexpected D-Bus request");
  };
  return { query, calls };
}
test("tray needs both host and own PID item, not only an existing watcher", async () => {
  for (const [options, expected] of [[{}, true], [{ host: { type: "b", data: false } }, false],
    [{ pid: 987 }, false], [{ items: { type: "as", data: [] } }, false], [{ error: true }, false]]) {
    const value = bus(options);
    assert.equal(await statusNotifierRegistered(value.query, 321, new AbortController().signal), expected);
  }
});
test("busctl method scalars and flat property arrays are decoded without shell parsing", async () => {
  const value = bus({ items: { type: "as", data: ["invalid/path-with-dash", ":1.88/org/ayatana/NotificationItem/MeetSpace"] } });
  assert.equal(await statusNotifierRegistered(value.query, 321, new AbortController().signal), true);
  assert.equal(value.calls.filter(args => args[4] === "GetConnectionUnixProcessID").length, 1);
  assert.equal(value.calls.find(args => args[4] === "GetConnectionUnixProcessID").at(-1), ":1.88");
});
function disappearingItem(options, checkOwner) {
  const { query } = bus({ items: { type: "as", data: [
    ":1.77/First", ":1.77/Second", ":1.88/StatusNotifierItem",
  ] }, ...options });
  const lookups = [];
  return { lookups, query: async (args, signal) => {
    if (args[4] === "GetConnectionUnixProcessID") {
      lookups.push(args.at(-1));
      if (args.at(-1) === ":1.77") throw new Error("tray_unavailable");
    }
    if (args[4] === "NameHasOwner") {
      lookups.push("owner:" + args.at(-1));
      return checkOwner(signal);
    }
    return query(args);
  } };
}
test("GNOME and KDE ignore a vanished foreign item only after D-Bus confirms its owner is gone", async () => {
  for (const host of [{}, { gnomeOwner: null, hostNames: ["org.kde.StatusNotifierHost-456"] }]) {
    for (const pid of [321, 987]) {
      const { query, lookups } = disappearingItem({ ...host, pid }, () => ({ type: "b", data: [false] }));
      assert.equal(await statusNotifierRegistered(query, 321, new AbortController().signal), pid === 321);
      assert.deepEqual(lookups, [":1.77", "owner::1.77", ":1.88"]);
    }
  }
});
test("PID lookup failure remains fatal for a live item, invalid reply, transport loss or cancellation", async () => {
  for (const reply of [{ type: "b", data: [true] }, { type: "s", data: [false] }, null, "abort"]) {
    const controller = new AbortController();
    const { query, lookups } = disappearingItem({}, signal => {
      if (reply === null) throw new Error("tray_unavailable");
      if (reply !== "abort") return reply;
      assert.equal(signal, controller.signal);
      controller.abort();
      return { type: "b", data: [false] };
    });
    assert.equal(await statusNotifierRegistered(query, 321, controller.signal), false);
    assert.deepEqual(lookups, [":1.77", "owner::1.77"]);
    assert.equal(controller.signal.aborted, reply === "abort");
  }
});
test("malformed, oversized and foreign property replies fail closed", async () => {
  for (const options of [{ host: { type: "s", data: "true" } }, { items: { type: "as", data: [[":1.88/StatusNotifierItem"]] } },
    { items: { type: "as", data: Array(65).fill(":1.88/StatusNotifierItem") } }, { items: { type: "as", data: ["$(touch /tmp/nope)"] } },
    { items: { type: "as", data: [":1.88/../../private"] } }, { items: { type: "s", data: ":1.88/StatusNotifierItem" } }])
    assert.equal(await statusNotifierRegistered(bus(options).query, 321, new AbortController().signal), false);
});
test("watcher replacement invalidates a mixed snapshot and aborted probes cannot grant", async () => {
  let ownerCount = 0;
  const value = bus({ owner: () => ++ownerCount === 1 ? ":1.20" : ":1.21" });
  assert.equal(await statusNotifierRegistered(value.query, 321, new AbortController().signal), false);
  const abort = new AbortController(); abort.abort();
  assert.equal(await statusNotifierRegistered(bus().query, 321, abort.signal), false);
  const lateAbort = new AbortController();
  let watcherReads = 0;
  const normal = bus().query;
  const delayed = async args => {
    const value = await normal(args);
    if (args[4] === "GetNameOwner" && args.at(-1) === "org.kde.StatusNotifierWatcher" && ++watcherReads === 2) lateAbort.abort();
    return value;
  };
  assert.equal(await statusNotifierRegistered(delayed, 321, lateAbort.signal), false);
});

test("KDE watcher true property is insufficient after the real panel host disappears", async () => {
  const hostNames = ["org.kde.StatusNotifierHost-456"];
  for (const [options, expected] of [[{ gnomeOwner: null }, false], [{ gnomeOwner: ":1.99" }, false],
    [{ gnomeOwner: null, hostNames }, true], [{ gnomeOwner: null, hostNames, hostOwner: null }, false],
    [{ gnomeOwner: null, names: { type: "as", data: hostNames } }, false]])
    assert.equal(await statusNotifierRegistered(bus(options).query, 321, new AbortController().signal), expected);
  let hostReads = 0;
  assert.equal(await statusNotifierRegistered(bus({ gnomeOwner: null, hostNames,
    hostOwner: () => ++hostReads === 1 ? ":1.50" : ":1.51" }).query, 321, new AbortController().signal), false);
});
// The monitor unrefs its timers. Keep a bounded, referenced deadline for each
// expected transition instead of relying on the test and polling timers' order.
function transitions() {
  const changes = [];
  let next = Promise.withResolvers();
  return {
    changes,
    publish(value) {
      changes.push(value);
      next.resolve(value);
      next = Promise.withResolvers();
    },
    async expect(value) {
      const event = next;
      const timer = setTimeout(() => event.reject(new Error("Missing tray transition to " + value)), 3000);
      try { assert.equal(await event.promise, value); }
      finally { clearTimeout(timer); }
    },
  };
}
test("monitor publishes registration/loss and stops its own polling and late replies", async t => {
  let owned = true, queries = 0;
  const events = transitions();
  const monitor = new LinuxStatusNotifierMonitor({ pid: 321, intervalMs: 5, query: async args => {
    queries++; return bus(owned ? {} : { error: true }).query(args);
  } });
  assert.equal(monitor.available(), false);
  t.after(() => monitor.dispose());
  monitor.start(events.publish);
  await events.expect(true);
  assert.equal(monitor.available(), true);
  owned = false;
  await events.expect(false);
  assert.equal(monitor.available(), false);
  assert.deepEqual(events.changes, [true, false]);
  monitor.dispose();
  const stopped = queries;
  await pause(15);
  assert.equal(queries, stopped);
  let resolve;
  const delayed = new LinuxStatusNotifierMonitor({ pid: 321, query: () => new Promise(value => { resolve = value; }) });
  delayed.start(() => { throw new Error("late availability after disposal"); });
  delayed.dispose(); resolve({ type: "s", data: [":1.20"] });
  await pause(1);
  assert.equal(delayed.available(), false);
});

test("a hanging probe cannot strand availability, a late grant is ignored, and callback errors do not stop recovery", async t => {
  let hang = false, late;
  const events = transitions();
  const monitor = new LinuxStatusNotifierMonitor({ pid: 321, intervalMs: 5, deadlineMs: 8,
    query: args => hang ? new Promise(resolve => { late = resolve; }) : bus().query(args) });
  t.after(() => monitor.dispose());
  monitor.start(value => { events.publish(value); if (value) throw new Error("menu was closing"); });
  await events.expect(true);
  assert.equal(monitor.available(), true);
  hang = true;
  await events.expect(false);
  assert.equal(monitor.available(), false, "hard monitor deadline publishes loss even for a query ignoring abort");
  assert.deepEqual(events.changes, [true, false]);
  const pending = late;
  hang = false;
  pending({ type: "s", data: [":1.20"] });
  await events.expect(true);
  assert.equal(monitor.available(), true, "a fresh independent probe recovers after callback failure");
  assert.deepEqual(events.changes, [true, false, true]);
  monitor.dispose();
  assert.equal(monitor.available(), false);
});
