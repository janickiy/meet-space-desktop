// Isolated API fixture lives in the parent, outside the measured Electron heap.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { createCertificates, createFixture, PASSWORD } = require('./fixtures/https-fixture.cjs');
const { createProductFixture } = require('./fixtures/product-fixture.cjs');

// Inspect only this run's disposable profile after Electron exits. Never
// include file contents, relative names or fixture credentials in evidence.
async function checkPrivateProfile(directory, fixture) {
  const credentials = [PASSWORD, ...fixture.tokens.keys(), ...fixture.sessions.keys()];
  if (!fixture.sessions.size || !fixture.tokens.size) throw new Error('Missing fixture credentials');
  const markers = credentials.flatMap(value => [Buffer.from(value), Buffer.from(value, 'utf16le')]);
  const counts = { files: 0, dumps: 0, bytes: 0, credentials: credentials.length, matches: 0 };
  for (const entry of await fs.readdir(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const bytes = await fs.readFile(path.join(entry.parentPath, entry.name));
    counts.files++;
    if (/\.(dmp|mdmp|core)$/i.test(entry.name)) counts.dumps++;
    counts.bytes += bytes.length;
    if (markers.some(marker => bytes.includes(marker))) counts.matches++;
  }
  if (!counts.files || counts.matches) throw new Error('Profile credential privacy check failed');
  return counts;
}

(async () => {
  const phase = process.argv[2];
  if (!['baseline', 'after'].includes(phase)) throw new Error('Expected baseline or after');
  let evidenceDir, visible = false, executable = require('electron');
  for (const argument of process.argv.slice(3)) {
    if (argument === '--visible') visible = true;
    else if (argument.startsWith('--evidence=')) evidenceDir = argument.slice('--evidence='.length);
    else if (argument.startsWith('--electron=')) executable = argument.slice('--electron='.length);
    else throw new Error(`Unknown profile argument: ${argument}`);
  }
  if (!path.isAbsolute(executable)) throw new Error('Electron executable must be an absolute path');
  let sourceInputs, sourceBefore;
  if (evidenceDir) {
    if (!path.isAbsolute(evidenceDir)) throw new Error('Evidence directory must be an absolute path');
    ({ sourceInputs } = await import(pathToFileURL(path.resolve(__dirname, '../scripts/ci/source-inputs.mjs')).href));
    sourceBefore = await sourceInputs(path.resolve(__dirname, '../..'));
    await fs.mkdir(path.dirname(evidenceDir), { recursive: true });
    await fs.mkdir(evidenceDir); // Explicit outputs are exclusive: preserve earlier measurements.
    await fs.writeFile(path.join(evidenceDir, 'source-inputs.json'), JSON.stringify(sourceBefore, null, 2) + '\n', { flag: 'wx' });
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'meetspace-stage07-profile-'));
  let certificates, fixture, beta, preserveProfile = false;
  try {
    certificates = await createCertificates();
    fixture = await createProductFixture(certificates, { notificationHeartbeatMs: 250 });
    beta = await createFixture({ name: 'profile-beta', certificates, notificationHeartbeatMs: 250 });
    const caPath = path.join(directory, 'ca.pem');
    await fs.writeFile(caPath, certificates.ca);
    const configPath = path.join(directory, 'config.json');
    await fs.writeFile(configPath, JSON.stringify({ phase, caPath, evidenceDir, visible, sourceTreeSha256: sourceBefore?.sourceTreeSha256, userDataDir: path.join(directory, 'profile'),
      alpha: { origin: fixture.origin, email: fixture.users[0].email }, beta: { origin: beta.origin } }));
    const env = { ...process.env };
    delete env.MEETSPACE_DESKTOP_DEV; delete env.MEETSPACE_DEV_CSP_NONCE; delete env.ELECTRON_RUN_AS_NODE;
    await new Promise((resolve, reject) => {
      const child = spawn(executable, [path.join(__dirname, 'stage07-profile-electron.cjs'), configPath], { env, stdio: 'inherit' });
      let expired = false, hardKill, reapDeadline, childError;
      const clearTimers = () => { clearTimeout(timer); clearTimeout(hardKill); clearTimeout(reapDeadline); };
      const timer = setTimeout(() => {
        expired = true;
        child.kill('SIGTERM');
        hardKill = setTimeout(() => child.kill('SIGKILL'), 5_000);
        reapDeadline = setTimeout(() => {
          preserveProfile = true;
          clearTimers();
          child.unref();
          reject(new Error('Stage07 profile child did not exit after timeout; private temporary profile preserved'));
        }, 10_000);
      }, 240_000);
      child.on('error', error => {
        if (child.pid) { childError = error; return; }
        clearTimers(); reject(error);
      });
      child.once('exit', (code, signal) => {
        clearTimers();
        if (expired) reject(new Error(`Stage07 profile deadline exceeded; child exited ${code ?? signal}`));
        else if (childError) reject(childError);
        else code === 0 ? resolve() : reject(new Error(`Stage07 profile exited ${code ?? signal}`));
      });
    });
    if (fixture.sockets.size || fixture.streams.size || beta.sockets.size || beta.streams.size)
      throw new Error('Native transports retained after app quit');
    const profilePrivacy = await checkPrivateProfile(path.join(directory, 'profile'), fixture);
    console.log(JSON.stringify({ profilePrivacy }));
    if (sourceBefore) {
      await fs.writeFile(path.join(evidenceDir, 'profile-privacy.json'), JSON.stringify(profilePrivacy, null, 2) + '\n');
      const sourceAfter = await sourceInputs(path.resolve(__dirname, '../..'));
      if (sourceAfter.sourceTreeSha256 !== sourceBefore.sourceTreeSha256) throw new Error('Profile sources changed during measurement');
    }
  } catch (error) {
    if (evidenceDir) await fs.writeFile(path.join(evidenceDir, 'runner-failure.json'), JSON.stringify({ result: 'FAIL',
      error: error.message, temporaryProfilePreserved: preserveProfile, ...(preserveProfile ? { temporaryDirectory: directory } : {}) }, null, 2) + '\n', { flag: 'wx' });
    throw error;
  } finally {
    await fixture?.close(); await beta?.close(); await certificates?.close();
    if (!preserveProfile) await fs.rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
