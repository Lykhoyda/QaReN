// GH #397 Phase 1 — engine pin manifest and detection.
import '../helpers/private-tmp.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MAESTRO_RUNNER_PIN,
  compareVersions,
  buildReplayEngineStatus,
  doctorPinnedRunner,
  getEngineStatus,
  meetsMaestroRunnerFloor,
  parseActionEnginePinVersion,
} from '../../dist/domain/engine-pin.js';
import { actionEnginePinRefusal } from '../../dist/domain/action-engine-compat.js';

const KEY = 'darwin-arm64';
const PIN_HASH = MAESTRO_RUNNER_PIN.sha256[KEY] as string;

test('gh-397: pin constant matches the tested engine', () => {
  assert.equal(MAESTRO_RUNNER_PIN.version, '1.1.28');
  assert.match(PIN_HASH, /^[0-9a-f]{64}$/);
  const ids = MAESTRO_RUNNER_PIN.knownQuirks.map((q) => q.id);
  assert.deepEqual(ids, ['android-pre-o-unsupported']);
});

test('gh-397: exported pin identity is deeply immutable', () => {
  const checksum = MAESTRO_RUNNER_PIN.sha256[KEY];
  assert.throws(() => {
    (MAESTRO_RUNNER_PIN.sha256 as Record<string, string>)[KEY] = 'f'.repeat(64);
  });
  assert.throws(() => {
    (MAESTRO_RUNNER_PIN as { version: string }).version = '9.9.9';
  });
  assert.equal(MAESTRO_RUNNER_PIN.version, '1.1.28');
  assert.equal(MAESTRO_RUNNER_PIN.sha256[KEY], checksum);
});

test('gh-397: compareVersions is numeric per segment', () => {
  assert.equal(compareVersions('1.0.9', '1.0.9'), 0);
  assert.equal(compareVersions('1.0.10', '1.0.9'), 1);
  assert.equal(compareVersions('1.0.8', '1.0.9'), -1);
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
});

test('gh-397: runner floor accepts 1.1.28 and newer semver', () => {
  assert.equal(parseActionEnginePinVersion('maestro-runner@1.1.28'), '1.1.28');
  assert.equal(parseActionEnginePinVersion('maestro-runner@1.1.29'), '1.1.29');
  assert.equal(parseActionEnginePinVersion('maestro-cli@1.1.28'), null);
  assert.equal(meetsMaestroRunnerFloor('1.1.28'), true);
  assert.equal(meetsMaestroRunnerFloor('1.1.29'), true);
  assert.equal(meetsMaestroRunnerFloor('1.0.9'), false);
});

test('gh-397: a 1.1.27-pinned action is refused below the floor and migrate-actions re-pins it', () => {
  for (const older of ['1.1.24', '1.1.27']) {
    assert.equal(meetsMaestroRunnerFloor(older), false);
    assert.match(
      String(actionEnginePinRefusal(`maestro-runner@${older}`)),
      /below the required floor maestro-runner@1\.1\.28/,
    );
  }

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gh-397-below-floor-')));
  const dir = join(root, '.qaren', 'actions');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'login.yaml');
  writeFileSync(
    path,
    'appId: com.x\n---\n# id: login\n# intent: sign in\n# status: active\n# enginePin: maestro-runner@1.1.27\n- tapOn:\n    id: "email"\n',
    'utf8',
  );
  const cli = join(dirname(fileURLToPath(import.meta.url)), '../../dist/maestro-runner-pin.js');
  const run = spawnSync(process.execPath, [cli, 'migrate-actions', '--root', root], {
    encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^migrated\tlogin/m);
  const text = readFileSync(path, 'utf8');
  assert.match(text, /# enginePin: maestro-runner@1\.1\.28/);
  assert.doesNotMatch(text, /1\.1\.27/);
});

test('gh-397: buildReplayEngineStatus picks engine + carries quirk ids', () => {
  const ok = buildReplayEngineStatus('pinned-ok', '1.1.28', true);
  assert.equal(ok.engine, 'maestro-runner');
  assert.deepEqual(ok.pin, { pinned: '1.1.28', status: 'pinned-ok' });
  assert.ok(ok.quirks.includes('android-pre-o-unsupported'));
  assert.equal(buildReplayEngineStatus('not-installed', null, true).engine, 'none');
  assert.equal(buildReplayEngineStatus('not-installed', null, false).engine, 'none');
  assert.equal(buildReplayEngineStatus('unverified', '1.2.0', false).engine, 'none');
});

test('gh-397: detection names the pinned version from the checksum alone', async () => {
  const status = await getEngineStatus({
    binPath: () => '/fake/maestro-runner',
    hashFile: () => PIN_HASH,
    platformKey: KEY,
  });
  assert.equal(status.pin.status, 'pinned-ok');
  assert.equal(status.version, '1.1.28');
});

test('gh-397: a binary with another checksum is a mismatch without a version', async () => {
  const s = await getEngineStatus({
    binPath: () => '/fake/maestro-runner',
    hashFile: () => 'f'.repeat(64),
    platformKey: KEY,
  });
  assert.equal(s.pin.status, 'checksum-mismatch');
  assert.equal(s.version, null);
});

test('gh-397: newer cache drift is reported without executing its binary', async () => {
  const previousCache = process.env.QAREN_RUNNER_CACHE;
  try {
    for (const [version, expected, expectedVersion] of [
      ['1.0.9', 'checksum-mismatch', null],
      ['1.2.0', 'unverified', '1.2.0'],
    ] as const) {
      const cache = mkdtempSync(join(tmpdir(), 'rn-versioned-runner-cache-'));
      const binDir = join(cache, 'maestro-runner', version, 'bin');
      const marker = join(cache, 'executed');
      mkdirSync(binDir, { recursive: true });
      writeFileSync(
        join(binDir, 'maestro-runner'),
        `#!/bin/sh\necho executed > "${marker}"\necho maestro-runner ${version}\n`,
      );
      chmodSync(join(binDir, 'maestro-runner'), 0o755);
      process.env.QAREN_RUNNER_CACHE = cache;

      const status = await getEngineStatus();
      const doctor = doctorPinnedRunner(status);

      assert.equal(status.pin.status, expected);
      assert.equal(doctor.status, expected);
      assert.equal(status.version, expectedVersion);
      assert.equal(doctor.installedVersion, expectedVersion);
      assert.equal(status.selectedPath, join(binDir, 'maestro-runner'));
      assert.equal(status.engine, 'none');
      if (version === '1.2.0') {
        assert.match(String(doctor.correction), /UNVERIFIED_NEWER_DRIFT/);
        assert.match(String(doctor.correction), /unverified newer/);
        assert.match(String(doctor.correction), /will not be executed/);
      }
      assert.throws(() => readFileSync(marker));
    }
  } finally {
    if (previousCache === undefined) delete process.env.QAREN_RUNNER_CACHE;
    else process.env.QAREN_RUNNER_CACHE = previousCache;
  }
});

test('gh-397: a missing engine is refused without naming an install command', () => {
  const text = String(
    doctorPinnedRunner(buildReplayEngineStatus('not-installed', null, false), KEY).correction,
  );
  assert.match(text, /not installed/);
  assert.match(text, /No qaren command installs maestro-runner/);
  assert.doesNotMatch(text, /qaren doctor|--install-runner/);
});

test('gh-397: trusted historical checksum proves older drift', async () => {
  const previousCache = process.env.QAREN_RUNNER_CACHE;
  const cache = mkdtempSync(join(tmpdir(), 'rn-trusted-runner-cache-'));
  const bin = join(cache, 'maestro-runner', '1.0.9', 'bin', 'maestro-runner');
  mkdirSync(join(bin, '..'), { recursive: true });
  writeFileSync(bin, '#!/bin/sh\nexit 99\n');
  chmodSync(bin, 0o755);
  process.env.QAREN_RUNNER_CACHE = cache;
  try {
    const status = await getEngineStatus({
      binPath: () => bin,
      hashFile: () => '7d3777a67f8cc3d5e3927f498ddda8a56c424a10158f7cd4fa494ecc3ed97923',
      platformKey: KEY,
    });
    assert.equal(status.pin.status, 'drift-older');
    assert.equal(status.version, '1.0.9');
  } finally {
    if (previousCache === undefined) delete process.env.QAREN_RUNNER_CACHE;
    else process.env.QAREN_RUNNER_CACHE = previousCache;
  }
});

test('gh-397: getEngineStatus reports an unreadable binary as unverified', async () => {
  const s = await getEngineStatus({
    binPath: () => '/fake/maestro-runner',
    hashFile: () => {
      throw new Error('EACCES');
    },
    platformKey: KEY,
  });
  assert.equal(s.pin.status, 'unverified');
  assert.equal(s.engine, 'none');
});
