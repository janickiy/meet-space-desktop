import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { sha256 } from "./source-inputs.mjs";

// Native host and clean checkout checks remain in the platform collectors.
export async function collectSboms(repository, output, platform = process.platform, run = spawnSync) {
  const windows = platform === "win32", mac = platform === "darwin";
  const sboms = [];
  for (const workspace of ["frontend", "desktop"]) {
    for (const scope of ["production", "all"]) {
      const result = run(windows ? "npm.cmd" : "npm", [
        "sbom", "--sbom-format", "cyclonedx", ...(scope === "production" ? ["--omit", "dev"] : []),
      ], {
        cwd: path.join(repository, workspace), encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
        ...(windows ? { shell: true } : {}),
      });
      if (result.error || result.status !== 0 || (mac && result.signal)) {
        if (windows) throw new Error(`Cannot generate ${workspace} SBOM`);
        if (mac) throw new Error("Cannot collect macOS CI toolchain evidence");
        throw new Error("Cannot generate Linux dependency SBOM");
      }
      const bom = JSON.parse(mac ? result.stdout.trim() : result.stdout);
      if (bom.bomFormat !== "CycloneDX") {
        throw new Error(windows ? "Invalid SBOM output" : mac ? "Invalid macOS CI SBOM" : "Invalid SBOM");
      }
      const file = `${workspace}-${scope}.cdx.json`;
      const bytes = JSON.stringify(bom, null, 2) + "\n";
      await writeFile(path.join(output, file), bytes, windows ? undefined : { flag: "wx" });
      sboms.push({ file, sha256: sha256(bytes) });
    }
  }
  return sboms;
}
