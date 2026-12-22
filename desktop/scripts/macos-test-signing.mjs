import { spawnSync } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { MACOS_TEST_IDENTITY } from "./macos-package-policy.mjs";

function codesign(...args) {
  const result = spawnSync("/usr/bin/codesign", args, {
    encoding: "utf8", timeout: 120_000, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
  });
  if (result.error || result.status !== 0) throw new Error("macOS test bundle signing or verification failed");
  return result.stderr;
}

export function assertTestSeal(details) {
  const lines = details.split(/\r?\n/);
  if (!lines.includes("Identifier=" + MACOS_TEST_IDENTITY.appId) ||
      !lines.includes("Signature=adhoc") || !lines.includes("TeamIdentifier=not set") ||
      !lines.some(line => /^Info\.plist entries=[1-9]\d*$/.test(line)))
    throw new Error("Invalid macOS test application seal");
}

export function verifyTestApp(app) {
  codesign("--verify", "--deep", "--strict", app);
  assertTestSeal(codesign("-dv", app));
}

// Rebranding leaves Electron's original seal invalid. Seal nested code first.
// The local '-' identity never selects a certificate from the user's keychain.
export async function signTestApp(app, provenance) {
  if (provenance.releaseMode !== "test" || provenance.appId !== MACOS_TEST_IDENTITY.appId)
    throw new Error("Local signing requires the macOS test identity");
  const frameworks = path.join(app, "Contents/Frameworks");
  const nested = (await readdir(frameworks)).filter(name => /\.(framework|app)$/.test(name)).sort();
  const binaries = [
    "Electron Framework.framework/Versions/A/Libraries/libvk_swiftshader.dylib",
    "Electron Framework.framework/Versions/A/Libraries/libffmpeg.dylib",
    "Electron Framework.framework/Versions/A/Helpers/app_shim_loader",
    "Electron Framework.framework/Versions/A/Helpers/chrome_crashpad_handler",
    "Squirrel.framework/Versions/A/Resources/ShipIt",
  ];
  const targets = [...binaries, ...nested].map(name => path.join(frameworks, name)).concat(app);
  for (const [i, target] of targets.entries()) {
    const stat = await lstat(target);
    if (await realpath(target) !== target || stat.uid !== process.getuid() ||
        !(i < binaries.length ? stat.isFile() : stat.isDirectory()))
      throw new Error("Unsafe macOS test signing target");
  }
  for (const target of targets) codesign("--force", "--sign", "-", "--timestamp=none", target);
}
