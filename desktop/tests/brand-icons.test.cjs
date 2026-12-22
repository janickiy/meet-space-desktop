"use strict";
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const manifest = require("../resources/icon-source.json");
const root = path.resolve(__dirname, "../..");
const read = (file) => readFileSync(path.join(root, file));
const digest = (file) => createHash("sha256").update(read(file)).digest("hex");

test("UI, favicon and native icons use the approved MeetSpace artwork", () => {
  const branding = "frontend/public/branding/";
  for (const variant of ["blue", "dark", "outline", "violet", "white"]) {
    const name = `meetspace-app-${variant}.svg`;
    assert.equal(digest(branding + name), manifest.originals[name], name);
  }
  for (const file of [manifest.source, "frontend/public/favicon.svg", "desktop/resources/icon.svg"]) {
    assert.equal(digest(file), manifest.sourceSHA256, file);
  }
  const mark = read(manifest.source).toString().match(/<g id="mark-color">[\s\S]*?<\/g>/)?.[0];
  assert.ok(mark);
  for (const name of ["desktop-brand-mark", "meetspace-symbol-color",
    "meetspace-horizontal-light-no-tagline", "meetspace-horizontal-dark-no-tagline"]) {
    const svg = read(branding + name + ".svg").toString();
    assert.ok(svg.includes(mark) && svg.includes('href="#mark-color"'), name);
  }
  for (const [file, hash] of Object.entries(manifest.outputs)) {
    assert.equal(digest("desktop/resources/" + file), hash, file);
  }
});

function assertPng(data, pixels) {
  assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(data.readUInt32BE(16), pixels);
  assert.equal(data.readUInt32BE(20), pixels);
  assert.equal(data[25], 6, "PNG with RGBA transparency");
}

test("Linux icon and each Windows ICO entry contain correctly sized PNGs", () => {
  assertPng(read("desktop/resources/icon.png"), 512);
  const ico = read("desktop/resources/icon.ico");
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), sizes.length);
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16;
    assert.equal(ico[entry] || 256, size);
    assert.equal(ico[entry + 1] || 256, size);
    const length = ico.readUInt32LE(entry + 8);
    const start = ico.readUInt32LE(entry + 12);
    assert.ok(start + length <= ico.length);
    assertPng(ico.subarray(start, start + length), size);
  }
});
