import {
  assertUpdateFields, isUpdateRecord, updateKeyId, validateUpdateInterval, validUpdateFeed, validUpdateVersion, verifySignedUpdate,
} from "../updates-policy";

/** Future macOS feed policy. Passing it does not enable a native updater. */
export interface MacOSUpdateTrust {
  schemaVersion: 1;
  enabled: true;
  appId: "com.janickiy.meetspace.desktop";
  channel: "stable";
  teamId: string;
  feedBaseUrl: string;
  manifestPublicKeys: string[];
}
export interface MacOSUpdatePayload {
  schemaVersion: 1;
  appId: MacOSUpdateTrust["appId"];
  channel: "stable";
  platform: "darwin";
  arch: "x64" | "arm64";
  teamId: string;
  version: string;
  publishedAt: string;
  expiresAt: string;
  archive: { file: string; size: number; sha256: string };
}
const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
export function parseMacOSUpdateTrust(value: unknown): MacOSUpdateTrust | null {
  if (isUpdateRecord(value) && value.enabled === false &&
      ((Object.keys(value).length === 1) || (Object.keys(value).length === 2 && value.schemaVersion === 1))) return null;
  try {
    assertUpdateFields(value, ["schemaVersion", "enabled", "appId", "channel", "teamId", "feedBaseUrl", "manifestPublicKeys"]);
    if (value.schemaVersion !== 1 || value.enabled !== true || value.appId !== "com.janickiy.meetspace.desktop" || value.channel !== "stable" ||
        typeof value.teamId !== "string" || !/^[A-Z0-9]{10}$/.test(value.teamId) || !validUpdateFeed(value.feedBaseUrl) ||
        !Array.isArray(value.manifestPublicKeys) || value.manifestPublicKeys.length < 1 || value.manifestPublicKeys.length > 4 ||
        value.manifestPublicKeys.some(key => typeof key !== "string" || key.length > 4096 || !key.startsWith("-----BEGIN PUBLIC KEY-----") || key.includes("PRIVATE KEY")))
      throw new Error();
    const keys = value.manifestPublicKeys as string[];
    if (new Set(keys.map(updateKeyId)).size !== keys.length) throw new Error();
    return { schemaVersion: 1, enabled: true, appId: value.appId, channel: "stable", teamId: value.teamId,
      feedBaseUrl: value.feedBaseUrl, manifestPublicKeys: [...keys] };
  } catch { throw new Error("update_configuration_invalid"); }
}
export function macOSUpdateFeedUrl(trust: MacOSUpdateTrust, arch: string): string {
  if (!["x64", "arm64"].includes(arch)) throw new Error("update_architecture_invalid");
  return new URL(`stable/darwin-${arch}/latest.json`, trust.feedBaseUrl).href;
}
export function macOSUpdateArchiveUrl(trust: MacOSUpdateTrust, payload: MacOSUpdatePayload, now = Date.now()): string {
  // Only already-validated payloads may resolve an artifact in the fixed feed namespace.
  const valid = validateMacOSUpdatePayload(payload, trust, payload.arch, now);
  return new URL(valid.archive.file, macOSUpdateFeedUrl(trust, valid.arch)).href;
}
export function validateMacOSUpdatePayload(value: unknown, trust: MacOSUpdateTrust, arch: string, now = Date.now()): MacOSUpdatePayload {
  assertUpdateFields(value, ["schemaVersion", "appId", "channel", "platform", "arch", "teamId", "version", "publishedAt", "expiresAt", "archive"]);
  assertUpdateFields(value.archive, ["file", "size", "sha256"]);
  if (!["x64", "arm64"].includes(arch) || value.arch !== arch) throw new Error("update_architecture_invalid");
  if (value.schemaVersion !== 1 || value.appId !== trust.appId || value.channel !== "stable" || value.platform !== "darwin" || value.teamId !== trust.teamId)
    throw new Error("update_manifest_invalid");
  if (!validUpdateVersion(value.version)) throw new Error("update_version_invalid");
  validateUpdateInterval(value, now);
  if (value.archive.file !== `MeetSpace-${value.version}-mac-${arch}.zip` ||
      !Number.isSafeInteger(value.archive.size) || Number(value.archive.size) < 1 || Number(value.archive.size) > MAX_ZIP_BYTES ||
      typeof value.archive.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(value.archive.sha256)) throw new Error("update_manifest_invalid");
  return value as unknown as MacOSUpdatePayload;
}
export function canonicalizeMacOSUpdatePayload(value: MacOSUpdatePayload): Buffer {
  return Buffer.from(JSON.stringify({ schemaVersion: value.schemaVersion, appId: value.appId, channel: value.channel, platform: value.platform,
    arch: value.arch, teamId: value.teamId, version: value.version, publishedAt: value.publishedAt, expiresAt: value.expiresAt,
    archive: { file: value.archive.file, size: value.archive.size, sha256: value.archive.sha256 } }), "utf8");
}
/** Manifest authority and native bundle signature are separate requirements. This
 * verifies only the former; no archive is fetched or installed by this module. */
export function verifyMacOSUpdateManifest(bytes: Uint8Array, trust: MacOSUpdateTrust, arch: string,
  currentVersion: string, highestSeenVersion = currentVersion, now = Date.now()): MacOSUpdatePayload {
  return verifySignedUpdate(bytes, trust, value => validateMacOSUpdatePayload(value, trust, arch, now),
    canonicalizeMacOSUpdatePayload, currentVersion, highestSeenVersion);
}
