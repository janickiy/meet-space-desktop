"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs/promises");
const vm = require("node:vm");
const { createRequire } = require("node:module");

test("a secondary Windows instance exits before Chromium opens the primary GPU cache", async () => {
  const filename = path.resolve(__dirname, "../dist/main.js");
  const source = await fs.readFile(filename, "utf8");
  const local = createRequire(filename);
  for (const [platform, arch] of [["win32", "arm64"], ["win32", "x64"], ["linux", "x64"], ["darwin", "arm64"]]) {
    const calls = [];
    const app = {
      isPackaged: false, setName() {}, getVersion: () => "0.5.8",
      requestSingleInstanceLock() { calls.push("lock"); return false; },
      exit(code) { calls.push(["exit", code]); },
      quit() { calls.push("quit"); },
    };
    const api = {};
    vm.runInNewContext(source, {
      __dirname: path.dirname(filename), exports: api,
      process: { platform, arch, argv: [], env: {}, getSystemVersion: () => "27.2" },
      require(name) {
        if (name === "electron") return { app, protocol: { registerSchemesAsPrivileged() {} } };
        if (name === "node:os") return { release: () => "10.0.26300" };
        if (name === "./acceptance") return { prepareWindowsAcceptance: () => null };
        // A rejected instance must not initialise NativeShell or need its
        // real Electron binary in a Node-only test environment.
        if (name === "./native-shell") return { NativeShell: class {
          constructor() { assert.fail("secondary instance created a native shell"); }
        } };
        return local(name);
      },
    }, { filename });
    assert.equal(await api.startApp(), null);
    assert.deepEqual(calls, ["lock", platform === "win32" ? ["exit", 0] : "quit"]);
  }
});
