import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const built = await build({
  configFile: false,
  root,
  logLevel: "silent",
  define: { __DESKTOP_BUILD__: "true" },
  build: {
    write: false,
    minify: false,
    lib: { entry: "src/platform/transport.ts", formats: ["es"] },
  },
});
const entry = (Array.isArray(built) ? built[0] : built).output.find(
  (item) => item.type === "chunk" && item.isEntry,
);
const { desktopRequest } = await import(
  "data:text/javascript;base64," + Buffer.from(entry.code).toString("base64")
);

const get = {
  path: "/api/v1/users/fixture/avatar/content",
  method: "GET",
  responseType: "binary",
};
const put = (file) => ({
  path: "/api/v1/auth/me/avatar",
  method: "PUT",
  file,
  responseType: "json",
});

function setup(t, reply) {
  const calls = [];
  const original = globalThis.window;
  globalThis.window = {
    meetspaceDesktop: new Proxy(
      { bridgeVersion: 6 },
      {
        get(target, key) {
          if (key in target) return target[key];
          return (...args) => {
            calls.push({ key, args });
            if (key === "onTransportEvent") return () => {};
            return Promise.resolve(reply);
          };
        },
      },
    ),
  };
  t.after(() => {
    globalThis.window = original;
  });
  return calls;
}

test("binary response keeps the exact subview until Response takes its immutable snapshot", async (t) => {
  const backing = new Uint8Array([0, 4, 5, 6, 0]);
  const body = backing.subarray(1, 4);
  setup(t, { status: 206, headers: { "content-type": "image/png" }, body });
  const Original = globalThis.Response;
  let received;
  globalThis.Response = class extends Original {
    constructor(value, options) {
      received = value;
      super(value, options);
    }
  };
  t.after(() => {
    globalThis.Response = Original;
  });
  const result = await desktopRequest(get);
  assert.equal(result.status, 206);
  assert.equal(result.headers.get("content-type"), "image/png");
  backing.fill(9);
  assert.deepEqual(
    new Uint8Array(await result.arrayBuffer()),
    Uint8Array.of(4, 5, 6),
  );
  assert.ok(
    received.buffer === backing.buffer,
    "redundant allocation before Response",
  );
  assert.equal(received.byteOffset, 1);
  assert.equal(received.byteLength, 3);
});

test("oversized binary response is rejected before making a full copy", async (t) => {
  const body = new Uint8Array(16 * 1024 * 1024 + 1);
  setup(t, { status: 200, headers: {}, body });
  const Original = globalThis.Uint8Array;
  let copies = 0;
  globalThis.Uint8Array = new Proxy(Original, {
    construct(target, args) {
      if (args[0] === body) copies++;
      return Reflect.construct(target, args);
    },
  });
  t.after(() => {
    globalThis.Uint8Array = Original;
  });
  await assert.rejects(desktopRequest(get), /response_too_large/);
  assert.equal(copies, 0);
});

for (const stage of ["before", "during", "during fallback"]) {
  test("cancel " + stage + " Blob read never starts IPC", async (t) => {
    const calls = setup(t);
    const original = globalThis.FileReader;
    const source = Promise.withResolvers();
    const file = new Blob(["test"]);
    let reads = 0;
    let stops = 0;
    file.arrayBuffer = () => {
      reads++;
      return source.promise;
    };
    globalThis.FileReader =
      stage === "during fallback"
        ? undefined
        : class {
            readAsArrayBuffer(value) {
              assert.equal(value, file);
              reads++;
            }
            abort() {
              stops++;
              this.onabort?.();
            }
          };
    t.after(() => {
      globalThis.FileReader = original;
      source.resolve(new ArrayBuffer(4));
    });
    const abort = new AbortController();
    if (stage === "before") abort.abort();
    const result = desktopRequest(put(file), abort.signal, () => {}).then(
      () => "sent",
      (error) => error.name,
    );
    abort.abort();
    const outcome = await Promise.race([result, nextTurn("pending")]);
    source.resolve(new ArrayBuffer(4));
    assert.equal(outcome, "AbortError");
    assert.equal(await result, "AbortError");
    assert.equal(reads, stage === "before" ? 0 : 1);
    assert.equal(stops, stage === "during" ? 1 : 0);
    assert.equal(getEventListeners(abort.signal, "abort").length, 0);
    assert.deepEqual(calls, []);
  });
}

test("FileReader forwards only extracted bytes and cleans up the signal after a 204", async (t) => {
  const calls = setup(t, { status: 204, headers: {}, body: null });
  const original = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsArrayBuffer(file) {
      file.arrayBuffer().then((value) => {
        this.result = value;
        this.onload();
      });
    }
  };
  t.after(() => {
    globalThis.FileReader = original;
  });
  const controller = new AbortController();
  const response = await desktopRequest(
    put(new Blob(["ok"])),
    controller.signal,
  );
  assert.equal(response.body, null);
  assert.deepEqual(
    calls.map((call) => call.key),
    ["http"],
  );
  assert.deepEqual(calls[0].args[0].bytes, new TextEncoder().encode("ok"));
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});
