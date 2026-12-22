const test = require('node:test');
const assert = require('node:assert/strict');
const { sign } = require('node:crypto');
const { updateFixture } = require('./fixtures/updates-fixture.cjs');
const windows = require('../dist/updates-policy.js');
const mac = require('../dist/platform/macos-updates-policy.js');

const now = Date.parse('2026-03-01T10:00:00Z');
const iso = offset => new Date(now + offset).toISOString();
const encode = value => Buffer.from(JSON.stringify(value));
const { trust, publicKey, privateKey, payload } = updateFixture();
const keyId = windows.updateKeyId(publicKey.export({ type: 'spki', format: 'pem' }));
const common = {
  schemaVersion: 1, appId: trust.appId, channel: trust.channel, version: payload.version, arch: 'x64',
  publishedAt: iso(0), expiresAt: iso(7 * 86400000),
};
const teamId = 'AB12CD34EF';
const macTrust = mac.parseMacOSUpdateTrust({
  schemaVersion: 1, appId: trust.appId, channel: trust.channel, teamId, enabled: true,
  feedBaseUrl: trust.feedBaseUrl, manifestPublicKeys: trust.manifestPublicKeys,
});
const policies = [
  {
    name: 'Windows', value: { ...common, installer: payload.installer },
    canonical: windows.canonicalizeUpdatePayload,
    verify: bytes => windows.verifyUpdateManifest(bytes, trust, 'x64', '0.6.0', now),
  },
  {
    name: 'macOS',
    value: { ...common, platform: 'darwin', teamId,
      archive: { file: 'MeetSpace-0.7.0-mac-x64.zip', size: 12, sha256: 'a'.repeat(64) } },
    canonical: mac.canonicalizeMacOSUpdatePayload,
    verify: bytes => mac.verifyMacOSUpdateManifest(bytes, macTrust, 'x64', '0.6.0', '0.7.0', now),
  },
];

function envelope(bytes) {
  return { schemaVersion: 1, keyId, payload: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64') };
}

for (const { name, value, canonical, verify } of policies) {
  const signed = changes => encode(envelope(canonical({ ...value, ...changes })));
  test(name + ' accepts exact validity limits and rejects malformed or stale signed timestamps', () => {
    assert.deepEqual(verify(signed({})), value);
    assert.equal(verify(signed({ publishedAt: iso(300000) })).publishedAt, iso(300000));
    for (const change of [{ publishedAt: iso(300001) }, { expiresAt: iso(0) }, { expiresAt: iso(7 * 86400000 + 1) }]) {
      assert.throws(() => verify(signed(change)), { message: 'update_manifest_expired' });
    }
    for (const publishedAt of ['2026-02-29T10:00:00Z', '2026-03-01T10:00:00+00:00', '2026-03-01T10:00:00.1Z']) {
      assert.throws(() => verify(signed({ publishedAt })), { message: 'update_manifest_invalid' });
    }
  });

  test(name + ' validates signed bytes before parsing, and declines the other platform under the same key', () => {
    const other = policies.find(p => p.name !== name);
    const valid = envelope(canonical(value));
    assert.throws(() => verify(encode(envelope(other.canonical(other.value)))), { message: 'update_manifest_invalid' });
    assert.throws(() => verify(encode(envelope(Buffer.from([0xff])))), { message: 'update_manifest_invalid' });
    assert.throws(() => verify(encode({ ...valid, payload: '/w==' })), { message: 'update_manifest_signature_invalid' });
    assert.throws(() => verify(encode({ ...valid, payload: valid.payload + '\n' })), { message: 'update_manifest_signature_invalid' });
    assert.throws(() => verify(encode({ ...valid, extra: true })), { message: 'update_manifest_invalid' });
    assert.throws(() => verify(encode({ ...valid, payload: 'A'.repeat(32769) })), { message: 'update_manifest_invalid' });
    assert.throws(() => verify(Buffer.alloc(65537)), { message: 'update_manifest_invalid' });
  });
}
