const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");

function loadPreload() {
  const ipc = new EventEmitter();
  const invokeCalls = [];
  ipc.invoke = async (channel, ...args) => {
    invokeCalls.push({ channel, args, routeListeners: ipc.listenerCount("meetspace:route") });
    if (channel === "meetspace:route-ready") throw new Error("Main is closing");
    return { ok: false, error: { code: "OFFLINE", message: "Unavailable" } };
  };
  let bridge;
  const filename = process.env.MEETSPACE_TEST_PRELOAD || path.join(__dirname, "../dist/preload.js");
  runInNewContext(fs.readFileSync(filename, "utf8"), {
    exports: {},
    require(name) {
      assert.equal(name, "electron");
      return {
        ipcRenderer: ipc,
        contextBridge: {
          exposeInMainWorld(key, value) {
            assert.equal(key, "meetspaceDesktop");
            bridge = value;
          },
        },
      };
    },
  }, { filename });
  return { bridge, ipc, invokeCalls };
}

test("sandboxed preload keeps event payloads, unsubscription and invoke errors compatible", async () => {
  const { bridge, ipc, invokeCalls } = loadPreload();
  assert.equal(bridge.bridgeVersion, 6);
  assert.ok(Object.isFrozen(bridge));
  assert.equal("ipcRenderer" in bridge, false);

  const nativeEvent = { sender: ipc };
  for (const [channel, register] of [
    ["meetspace:display-capture", bridge.onDisplayCaptureEvent],
    ["meetspace:transport", bridge.onTransportEvent],
    ["meetspace:route", bridge.onRoute],
  ]) {
    assert.throws(() => register(undefined), { name: "TypeError" });
    const calls = [];
    const record = (...args) => calls.push(args);
    const disposeFirst = register(record);
    const disposeSecond = register(record);

    if (channel === "meetspace:route") {
      assert.deepEqual(invokeCalls.map(call => call.routeListeners), [1, 2]);
      assert.ok(invokeCalls.every(call => call.channel === "meetspace:route-ready"));
      ipc.emit(channel, nativeEvent, { route: "/meetings" });
      ipc.emit(channel, nativeEvent, "x".repeat(513));
      assert.deepEqual(calls, []);
    }

    const payload = channel === "meetspace:route" ? "/meetings" : { type: "suspend" };
    ipc.emit(channel, nativeEvent, payload);
    assert.deepEqual(calls, [[payload], [payload]]);
    disposeFirst();
    disposeFirst();
    ipc.emit(channel, nativeEvent, payload);
    assert.deepEqual(calls, [[payload], [payload], [payload]]);
    disposeSecond();
    assert.equal(ipc.listenerCount(channel), 0);
  }

  await assert.rejects(bridge.getUpdateState(), { code: "OFFLINE", message: "Unavailable" });
  assert.equal(invokeCalls.at(-1).channel, "meetspace:update:state");
});
