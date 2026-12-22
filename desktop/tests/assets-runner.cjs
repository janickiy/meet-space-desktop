// The Electron process and Chromium helpers own the profile until exit.
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { once } = require("node:events");

(async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "meetspace-assets-electron-"));
  try {
    const profile = path.join(directory, "user-data");
    await fs.mkdir(profile);
    const child = spawn(require("electron"), [
      path.join(__dirname, "assets-electron.cjs"), "--user-data-dir=" + profile,
    ], { stdio: "inherit", timeout: 100000 });
    const [code, signal] = await once(child, "close");
    if (code !== 0) throw new Error("assets_electron_failed_" + (signal || code));
  } finally {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
