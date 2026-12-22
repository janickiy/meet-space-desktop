const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");

const names = ["frontend-production", "frontend-all", "desktop-production", "desktop-all"];
const bom = { bomFormat: "CycloneDX", components: [] };
const bytes = JSON.stringify(bom, null, 2) + "\n";
const success = { status: 0, stdout: JSON.stringify(bom) };
const failures = {
  win32: ["Cannot generate frontend SBOM", "Invalid SBOM output"],
  linux: ["Cannot generate Linux dependency SBOM", "Invalid SBOM"],
  darwin: ["Cannot collect macOS CI toolchain evidence", "Invalid macOS CI SBOM"],
};

for (const [platform, [npmError, formatError]] of Object.entries(failures)) {
  test(`CI dependency inventories preserve ${platform} commands, bytes and overwrite policy`, async (t) => {
    const { collectSboms } = await import("../scripts/ci/collect-sboms.mjs");
    const dir = await mkdtemp(path.join(tmpdir(), "meetspace-sbom-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const win = platform === "win32";
    const calls = [];
    const generate = () => collectSboms(__dirname, dir, platform, (...args) => {
      calls.push(args);
      return success;
    });
    const files = await generate();
    assert.deepEqual(calls, names.map((name) => [
      win ? "npm.cmd" : "npm",
      ["sbom", "--sbom-format", "cyclonedx", ...(name.endsWith("production") ? ["--omit", "dev"] : [])],
      { cwd: path.join(__dirname, name.split("-")[0]), encoding: "utf8", maxBuffer: 33554432, ...(win ? { shell: true } : {}) },
    ]));
    assert.deepEqual(files, names.map((name) => ({
      file: `${name}.cdx.json`, sha256: createHash("sha256").update(bytes).digest("hex"),
    })));
    for (const { file } of files) assert.equal(await readFile(path.join(dir, file), "utf8"), bytes);
    const first = path.join(dir, files[0].file);
    await writeFile(first, "old");
    if (win) await generate();
    else await assert.rejects(generate(), { code: "EEXIST" });
    assert.equal(await readFile(first, "utf8"), win ? bytes : "old");
  });

  test(`CI dependency inventories reject ${platform} npm and output errors`, async () => {
    const { collectSboms } = await import("../scripts/ci/collect-sboms.mjs");
    const run = (result) => collectSboms(__dirname, __filename, platform, () => result);
    await assert.rejects(run({ ...success, status: 1 }), { message: npmError });
    await assert.rejects(run({ ...success, error: new Error("ENOENT") }), { message: npmError });
    await assert.rejects(run({ ...success, signal: "SIGTERM", status: null }), { message: npmError });
    await assert.rejects(run({ status: 0, stdout: "oops" }), SyntaxError);
    await assert.rejects(run({ status: 0, stdout: "{}" }), { message: formatError });
  });
}
