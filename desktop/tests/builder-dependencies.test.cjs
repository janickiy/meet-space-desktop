"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { createReadStream } = require("node:fs");
const { createServer } = require("node:http");
const { createHash } = require("node:crypto");
const { createRequire } = require("node:module");
const { once } = require("node:events");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { packages } = require("../package-lock.json");

const builder = createRequire(require.resolve("app-builder-lib"));
const semver = builder("semver");

test("MS08-D04: the lock has no affected archive, matching or version parsers", () => {
  // Include nested copies. The live npm audit is a separate check.
  const ranges = {
    tar: "<8.0.2",
    glob: "<14.0.6",
    minimatch: ">=7 <11.0.8",
    semver: ">=5 <5.7.3 || >=6 <6.3.2 || >=7 <7.8.6",
  };
  for (const [location, { version }] of Object.entries(packages)) {
    const name = location.split("/").at(-1);
    if (Object.hasOwn(ranges, name)) {
      assert.equal(
        semver.satisfies(version, ranges[name]),
        false,
        location + "@" + version,
      );
    }
  }
});

test("builder and node-gyp support tar creation and filtered stream extraction", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "meetspace-tar-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "bundle.tar.gz");
  const cwd = path.join(dir, "dest");
  await fs.mkdir(cwd);
  await fs.writeFile(path.join(dir, "node.h"), "header");
  await fs.writeFile(path.join(dir, "ignore.txt"), "ignore");
  const tar = builder("tar");
  await tar.create(
    { cwd: dir, file, portable: true, gzip: true, prefix: "bundle" },
    ["node.h", "ignore.txt"],
  );
  const rebuild = createRequire(builder.resolve("@electron/rebuild"));
  // node-gyp 12 passed tar.extract() as a writable stream. tar 8 needs input.
  // Exercise the real download and checksum path entirely on loopback.
  const gyp = rebuild("node-gyp")();
  const version = "24.15.0";
  const payloads = new Map([
    ["node-v" + version + "-headers.tar.gz", await fs.readFile(file)],
    ["win-" + process.arch + "/node.lib", Buffer.from("fixture")],
  ]);
  const sums = Array.from(
    payloads,
    ([name, data]) =>
      createHash("sha256").update(data).digest("hex") + "  " + name,
  ).join("\n");
  payloads.set("SHASUMS256.txt", Buffer.from(sums));
  const server = createServer((request, response) => {
    const data = payloads.get(request.url.slice(("/v" + version + "/").length));
    response.writeHead(data ? 200 : 404).end(data);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  gyp.parseArgv([
    "node",
    "node-gyp",
    "install",
    version,
    "--dist-url=http://127.0.0.1:" + server.address().port,
    "--noproxy=127.0.0.1",
  ]);
  gyp.devDir = cwd;
  await gyp.commands.install([version]);
  assert.equal(
    await fs.readFile(path.join(cwd, version, "node.h"), "utf8"),
    "header",
  );
  assert.ok(
    !(await fs.readdir(path.join(cwd, version))).includes("ignore.txt"),
  );
  await tar.extract({ file, cwd, strip: 1 });
  assert.equal(
    await fs.readFile(path.join(cwd, "ignore.txt"), "utf8"),
    "ignore",
  );
});

test("builder ASAR stream creation and installer inspection agree on file contents", async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "meetspace-asar-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const archive = path.join(dir, "test.asar");
  const file = path.join(dir, "entry.js");
  await fs.writeFile(file, "entry");
  const asar = builder("@electron/asar");
  t.after(() => asar.uncache(archive));
  await asar.createPackageFromStreams(archive, [
    {
      type: "file",
      path: "entry.js",
      stat: await fs.stat(file),
      unpacked: false,
      streamGenerator: () => createReadStream(file),
    },
  ]);
  const reader = require("@electron/asar");
  assert.equal(reader.statFile(archive, "entry.js").size, 5);
  assert.equal(reader.extractFile(archive, "entry.js").toString(), "entry");
  assert.equal(reader.listPackage(archive).length, 1);
  const { Minimatch } = builder("minimatch");
  assert.ok(new Minimatch("**/*.js", { dot: true }).match(".data/entry.js"));
});
