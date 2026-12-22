"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, getEventListeners } = require("node:events");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createElectronTransport, firstHeader } = require("../dist/network/transport.js");

test("single-value headers preserve the first value and leave multi-value fields intact", () => {
  const values = Object.freeze(["", "second"]);
  const headers = Object.freeze({ "content-type": "application/json", "content-length": ["42", "18"], empty: [], values });
  assert.equal(firstHeader(headers, "content-type"), "application/json");
  assert.equal(firstHeader(headers, "content-length"), "42");
  for (const key of ["missing", "empty", "values"]) assert.equal(firstHeader(headers, key), "");
  assert.deepEqual(headers.values, ["", "second"]);
});

function fixture() {
  let filter;
  const request = Object.assign(new EventEmitter(), { end() {}, abort() {} });
  const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, pause() {}, resume() {} });
  const transport = createElectronTransport({ request: () => request },
    { webRequest: { onBeforeSendHeaders(callback) { filter = callback; } } });
  const controller = new AbortController(), sink = Promise.withResolvers();
  const options = { url: "https://fixture.invalid/data", method: "GET", headers: {},
    signal: controller.signal, maxResponseBytes: 64, onChunk: () => sink.promise };
  const outcome = transport.request(options).then(result => result.status, error => error.message);
  const allowed = () => {
    let accepted;
    filter({ method: options.method, url: options.url, requestHeaders: {} }, result => { accepted = !result.cancel; });
    return accepted;
  };
  return { request, response, controller, sink, outcome, allowed };
}

for (const phase of ["abort before headers", "close during backpressure", "close after end"]) {
  test("native transport " + phase, async () => {
    const { request, response, controller, sink, outcome, allowed } = fixture();
    try {
      // Electron 44 may close the writable side before a normal response.
      request.emit("close");
      if (phase === "abort before headers") {
        request.emit("abort");
      } else {
        request.emit("response", response);
        response.emit("data", Buffer.from("ok"));
        await nextTurn();
        if (phase === "close after end") response.emit("end");
        response.emit("close");
      }
      await nextTurn();
      if (phase === "close after end") {
        // A complete response can still have a final write in progress.
        assert.equal(allowed(), true);
        sink.resolve();
      }
      assert.deepEqual({
        outcome: await Promise.race([outcome, nextTurn("pending")]),
        abortListeners: getEventListeners(controller.signal, "abort").length,
        urlAllowed: allowed(),
      }, {
        outcome: phase === "close after end" ? 200 : "network_unavailable",
        abortListeners: 0,
        urlAllowed: false,
      });
    } finally { controller.abort(); sink.resolve(); await outcome; }
  });
}

function receive(maxResponseBytes, onChunk) {
  const request = Object.assign(new EventEmitter(), { end() {}, abort() {} });
  const response = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, pause() {}, resume() {} });
  const transport = createElectronTransport({ request: () => request },
    { webRequest: { onBeforeSendHeaders() {} } });
  const pending = transport.request({ url: "https://fixture.invalid/data", method: "GET", headers: {},
    signal: new AbortController().signal, maxResponseBytes, onChunk });
  request.emit("response", response);
  return { response, pending };
}

test("buffered IPC response owns its exact bytes without a second full-size concatenation", async (t) => {
  const input = Buffer.alloc(65536, 0x11);
  const bytes = input.length * 2 + 1;
  const { response, pending } = receive(bytes);
  response.emit("data", input);
  input.fill(0x22);
  response.emit("data", input);
  response.emit("data", input.subarray(0, 1));
  input.fill(0x33);
  const concat = t.mock.method(Buffer, "concat");
  response.emit("end");
  const { body } = await pending;
  assert.equal(body.byteLength, bytes);
  assert.equal(body.buffer.byteLength, bytes, "never expose unrelated pooled bytes to IPC");
  assert.deepEqual(body.subarray(0, input.length), new Uint8Array(input.length).fill(0x11));
  assert.deepEqual(body.subarray(input.length), new Uint8Array(input.length + 1).fill(0x22));
  assert.equal(concat.mock.calls.some(call => call.result.byteLength >= bytes), false,
    "avoid creating an extra complete buffer before returning the IPC body");
});

test("streamed downloads deliver their bytes only to the sink", async () => {
  const chunks = [];
  const { response, pending } = receive(64, bytes => chunks.push(bytes.length));
  response.emit("data", Buffer.alloc(65537));
  response.emit("end");
  const { body } = await pending;
  assert.deepEqual(chunks, [32768, 32768, 1]);
  assert.equal(body.buffer.byteLength, 0);
});

test("network idle budget restarts when valid headers arrive, then expires on a stalled body", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { request, response, controller, outcome, allowed } = fixture();
  try {
    t.mock.timers.tick(34000);
    request.emit("response", response);
    t.mock.timers.tick(34999);
    assert.equal(await Promise.race([outcome, nextTurn("pending")]), "pending");
    t.mock.timers.tick(1);
    assert.equal(await outcome, "network_timeout");
    assert.equal(allowed(), false);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally { controller.abort(); await outcome; }
});

test("upload adapts a native-owned byte range without a second full copy", async () => {
  const full = Buffer.alloc(10 * 1024 * 1024 + 8, 0x11);
  const body = new Uint8Array(full.buffer, full.byteOffset + 4, full.byteLength - 8);
  const writes = [], progress = [];
  const request = Object.assign(new EventEmitter(), { end() {}, abort() {}, write(data) { writes.push(data); } });
  const transport = createElectronTransport({ request: () => request },
    { webRequest: { onBeforeSendHeaders() {} } });
  const pending = transport.request({ url: "https://fixture.invalid/data", method: "PUT", headers: {},
    body, signal: new AbortController().signal, maxResponseBytes: 32, onUploadProgress: (...value) => progress.push(value) });
  const response = Object.assign(new EventEmitter(), { statusCode: 204, headers: {} });
  request.emit("response", response);
  response.emit("end");
  assert.equal((await pending).status, 204);
  assert.equal(writes.length, 1);
  assert.ok(writes[0].buffer === full.buffer, "transport copied the entire upload");
  assert.equal(writes[0].byteOffset, body.byteOffset);
  assert.equal(writes[0].byteLength, body.byteLength);
  assert.deepEqual(progress, [[body.byteLength, body.byteLength]]);
});
