"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { NativeAssets } = require("../dist/downloads.js");
const { asset } = require("./fixtures/assets-fixture.cjs");

async function setup(t, overrides = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "meetspace-asset-races-"));
  const destination = path.join(dir, "download.mp4");
  const input = { id: randomUUID(), token: "fixture-marker", asset };
  const events = [];
  const broker = {
    nativeIdentity() {}, cancel() {},
    async authorizeAsset() {
      const controller = new AbortController();
      return {
        signal: controller.signal, filename: "fixture.mp4", mimeType: "video/mp4", playable: true, size: 2,
        check() { controller.signal.throwIfAborted(); },
        release() { controller.abort(); },
        async request(sinks) {
          this.check();
          sinks.onHeaders(200, { "content-length": "2" });
          await sinks.onChunk(Uint8Array.of(42, 43));
        },
      };
    },
    ...overrides,
  };
  const assets = new NativeAssets({ broker, cacheDir: dir, emit: event => events.push(event),
    chooseSavePath: async () => destination });
  t.after(async () => { await assets.dispose(); await fs.rm(dir, { force: true, recursive: true }); });
  return { assets, input, dir, destination, events };
}

test("committing a save does not follow a symlink at the chosen destination", async t => {
  const { assets, input, destination, dir } = await setup(t);
  const unrelated = path.join(dir, "unrelated");
  await fs.writeFile(unrelated, "keep");
  try { await fs.symlink(unrelated, destination, "file"); }
  catch (error) {
    if (process.platform === "win32" && error.code === "EPERM")
      return t.skip("creating a file symlink requires a Windows privilege");
    throw error;
  }
  await assets.save(input);
  assert.equal(await fs.readFile(unrelated, "utf8"), "keep");
  assert.equal((await fs.lstat(destination)).isFile(), true);
  assert.deepEqual(await fs.readFile(destination), Buffer.from([42, 43]));
});

test("failed exclusive create never removes an existing partial file", async t => {
  const { assets, input, dir } = await setup(t);
  const open = fs.open;
  let collision;
  t.mock.method(fs, "open", async (file, flags, mode) => {
    assert.equal(path.dirname(file), dir);
    assert.equal(flags, "wx");
    collision = file;
    await fs.writeFile(file, "other job", { flag: "wx" });
    return open(file, flags, mode);
  });
  await assert.rejects(assets.save(input));
  assert.equal(await fs.readFile(collision, "utf8"), "other job");
});

test("reset followed by dispose waits for a delayed exclusive create and removal", async t => {
  const { assets, input, dir, destination, events } = await setup(t);
  await fs.writeFile(destination, "keep");
  const open = fs.open, started = Promise.withResolvers(), resume = Promise.withResolvers();
  t.mock.method(fs, "open", async (...args) => {
    const handle = await open(...args);
    started.resolve();
    await resume.promise;
    return handle;
  });
  const result = assert.rejects(assets.save(input), /request_cancelled/);
  await started.promise;
  assets.reset();
  const stopped = assets.dispose().then(() => "disposed");
  const stateDuringCreate = await Promise.race([stopped, nextTurn("pending")]);
  resume.resolve();
  await Promise.all([stopped, result]);
  assert.equal(stateDuringCreate, "pending");
  assert.deepEqual(await fs.readdir(dir), ["download.mp4"]);
  assert.equal(await fs.readFile(destination, "utf8"), "keep");
  assert.deepEqual(events, []);
});

test("a failed asset authorization cannot cancel another operation with the caller's ID", async t => {
  const cancelled = [];
  const { assets, input } = await setup(t, {
    async authorizeAsset() { throw new Error("request_limit"); },
    cancel(id) { cancelled.push(id); },
  });
  await assert.rejects(assets.save(input));
  assert.ok(!cancelled.includes(input.id), "broker must not cancel an unrelated request");
});

test("cancellation during authorization cancels exactly the current internal operation", async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers(), cancelled = [];
  const { assets, input } = await setup(t, {
    async authorizeAsset({ id }) { started.resolve(id); return pending.promise; },
    cancel(id) { cancelled.push(id); pending.reject(new Error("request_cancelled")); },
  });
  const result = assert.rejects(assets.save(input), /request_cancelled/);
  const authId = await started.promise;
  assets.cancel(input.id);
  await result;
  assert.notEqual(authId, input.id);
  assert.deepEqual(cancelled, [authId]);
  assert.equal(assets.jobs.size, 0);
});

test("a completed atomic rename cannot report success to a replacement session", async t => {
  const { assets, input, destination } = await setup(t);
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (...args) => {
    await rename(...args);
    assets.reset(); // the OS committed the write before notifying the caller
  });
  await assert.rejects(assets.save(input), /request_cancelled/);
  assert.deepEqual(await fs.readFile(destination), Buffer.from([42, 43]));
});

test("a declared size inconsistent with metadata is rejected before receiving file data", async t => {
  let chunks = 0;
  const { assets, input, dir } = await setup(t, {
    async authorizeAsset() {
      return { size: 1, check() {}, release() {}, async request(sinks) {
        sinks.onHeaders(200, { "content-length": "1000" });
        chunks++;
        await sinks.onChunk(new Uint8Array(1000));
      } };
    },
  });
  await assert.rejects(assets.save(input), /asset_unavailable/);
  assert.equal(chunks, 0);
  assert.deepEqual(await fs.readdir(dir), []);
});
